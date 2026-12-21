#!/usr/bin/env bun
/**
 * pg_net owner: the background worker (preloaded by default) must complete real HTTP requests.
 * pgflow and realtime depend on it, and a worker that never starts, or a build without working
 * libcurl, still lets CREATE EXTENSION and net.http_* calls succeed — only a collected response
 * proves the request went out.
 *
 * The endpoint is a tiny Bun echo server in the Bun image the manifest already pins (bunImage), on a
 * run-scoped Docker network: no internet, and nothing assumed about what the image under test contains.
 *
 * Usage: bun scripts/test/test-pg-net-functional.ts [image] [--image=TAG]
 */
import { $ } from "bun";
import { TIMEOUTS } from "../config/test-timeouts";
import {
  TEST_SERVER,
  generateUniqueContainerName,
  generateUniqueProjectName,
  waitForPostgres,
} from "../utils/docker";
import { MANIFEST_METADATA } from "../extensions/manifest-data";
import { resolveImageTag } from "./image-resolver";
import { sqlOk } from "../utils/psql";

const image = resolveImageTag();
const network = generateUniqueProjectName("aza-pg-net");
const db = generateUniqueContainerName("aza-pg-net-db");
const echo = generateUniqueContainerName("aza-pg-net-echo");
const BUN_IMAGE = MANIFEST_METADATA.bunImage;

/**
 * Answers every request with plain-text lines: method, request target, the x-aza-test header and
 * the body, so each test can see exactly what pg_net sent.
 */
const ECHO_SERVER = String.raw`
if (Bun.version !== Bun.argv[1]) throw Error("Expected Bun " + Bun.argv[1] + ", running " + Bun.version);
const server = Bun.serve({
  port: 8080,
  async fetch(req) {
    const url = new URL(req.url);
    const body = await req.text();
    const out = "method=" + req.method + "\ntarget=" + url.pathname + url.search + "\nx-aza-test=" +
      (req.headers.get("x-aza-test") ?? "") + "\nbody=" + body + "\n";
    return new Response(out, { headers: { "content-type": "text/plain" } });
  },
});
console.log("listening", server.port);`;

const sql = (query: string) => sqlOk(db, query);

/** Wait for the worker to store the response for request `id`; returns `status|content`. */
async function collect(id: string): Promise<string> {
  const deadline = Date.now() + TIMEOUTS.health * 1000;
  while (Date.now() < deadline) {
    const row = await sql(
      `SELECT coalesce(status_code::text, 'ERR ' || error_msg) || '|' || coalesce(content, '') FROM net._http_response WHERE id = ${id}`
    );
    if (row !== "") return row;
    await Bun.sleep(200);
  }
  throw new Error(`no response stored for request ${id} after 20s (is the pg_net worker running?)`);
}

const failures: string[] = [];
async function check(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`PASS: ${name}`);
  } catch (err) {
    failures.push(name);
    console.error(`FAIL: ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

try {
  await $`docker network create ${network}`.quiet();
  await Promise.all([
    // The test only listens on an unprivileged port. Disallow privilege changes in the echo container.
    $`docker run -d --name ${echo} --network ${network} --user 65532:65532 --cap-drop ALL --security-opt no-new-privileges --entrypoint bun ${BUN_IMAGE} -e ${ECHO_SERVER} ${BUN_IMAGE.split(":")[1]!.split("-")[0]!}`.quiet(),
    $`docker run -d --name ${db} ${TEST_SERVER} --network ${network} -e POSTGRES_PASSWORD=postgres ${image}`.quiet(),
  ]);
  const echoDeadline = Date.now() + TIMEOUTS.health * 1000;
  while (true) {
    const logs = await $`docker logs ${echo}`.quiet();
    if (logs.text().includes("listening")) break;
    if (
      (await $`docker inspect --format "{{.State.Running}}" ${echo}`.quiet()).text().trim() !==
      "true"
    )
      throw new Error(`echo server exited: ${logs.stderr.toString()}`);
    if (Date.now() > echoDeadline) throw new Error("echo server did not start");
    await Bun.sleep(100);
  }
  await waitForPostgres({ container: db, timeout: TIMEOUTS.startup });
  await sql("CREATE EXTENSION IF NOT EXISTS pg_net");

  await check("GET with query parameters and a custom header reaches the endpoint", async () => {
    const id = await sql(
      `SELECT net.http_get(url := 'http://${echo}:8080/get', params := '{"q": "aza"}'::jsonb, headers := '{"x-aza-test": "hdr-ok"}'::jsonb)`
    );
    const response = await collect(id);
    for (const expected of ["200|", "method=GET", "target=/get?q=aza", "x-aza-test=hdr-ok"]) {
      if (!response.includes(expected)) throw new Error(`missing "${expected}" in: ${response}`);
    }
  });

  await check("POST delivers its JSON body", async () => {
    const id = await sql(
      `SELECT net.http_post(url := 'http://${echo}:8080/post', body := '{"job": 42}'::jsonb)`
    );
    const response = await collect(id);
    for (const expected of ["200|", "method=POST", 'body={"job": 42}']) {
      if (!response.includes(expected)) throw new Error(`missing "${expected}" in: ${response}`);
    }
  });
} catch (err) {
  failures.push("setup");
  console.error(`FAIL: setup: ${err instanceof Error ? err.message : String(err)}`);
} finally {
  await $`docker rm -f -v ${db} ${echo}`.quiet().nothrow();
  await $`docker network rm ${network}`.quiet().nothrow();
}
process.exit(failures.length === 0 ? 0 : 1);
