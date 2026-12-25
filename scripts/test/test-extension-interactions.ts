#!/usr/bin/env bun
/**
 * Extension interaction test: executor-hook preloads must all see the same statement.
 *
 * pgaudit, pg_stat_statements and pg_stat_monitor each hook the executor and must call the
 * previous hook; one that breaks the chain silently starves the others while every extension still
 * loads. One tagged SELECT must therefore produce a pgaudit log line AND a pg_stat_statements row
 * AND a pg_stat_monitor row, in one server. By default that server runs the image's own preload list; with
 * --all-preloads it also loads every optional library the manifest ships (supautils, plan_filter, …), a combination no
 * single-extension suite boots.
 *
 * Usage: bun scripts/test/test-extension-interactions.ts [image] [--all-preloads]
 */
import { $ } from "bun";
import { TIMEOUTS } from "../config/test-timeouts";
import { TEST_SERVER, generateUniqueContainerName, waitForPostgres } from "../utils/docker";
import { resolveImageTag } from "./image-resolver";
import { preloadLibraryName } from "../config-generator/manifest-loader";
import { MANIFEST_ENTRIES } from "../extensions/manifest-data";
import { defaultPreloads } from "./lib/default-preloads";
import { sqlOk } from "../utils/psql";

const allPreloads = Bun.argv.includes("--all-preloads");
const mode = allPreloads ? "all preloads" : "image defaults";
const container = generateUniqueContainerName("aza-pg-interactions");
const marker = `hook_chain_${Date.now()}`;

const psql = (...commands: string[]) => sqlOk(container, commands);

let failure: string | null = null;
try {
  const optional = MANIFEST_ENTRIES.filter(
    (e) => e.enabled !== false && e.runtime?.sharedPreload && !e.runtime.defaultEnable
  ).map(preloadLibraryName);
  // Passing the computed default would mask an image whose own default is broken.
  const preloadEnv = allPreloads
    ? ["-e", `POSTGRES_SHARED_PRELOAD_LIBRARIES=${[defaultPreloads, ...optional].join(",")}`]
    : [];
  await $`docker run -d --name ${container} ${TEST_SERVER} -e POSTGRES_PASSWORD=postgres ${preloadEnv} ${resolveImageTag()}`.quiet();
  await waitForPostgres({ container, timeout: TIMEOUTS.startup });

  await psql(`CREATE TABLE ${marker} (id int)`);
  await psql("SET pgaudit.log = 'read'", `SELECT count(*) FROM ${marker}`);

  const missing: string[] = [];
  // Docker copies the container's output into its log asynchronously, so one read right after the query can miss
  // a line the server already wrote; poll until it appears.
  const audited = (text: string) =>
    text.split("\n").some((l) => l.includes("AUDIT: SESSION") && l.includes(marker));
  const deadline = Date.now() + TIMEOUTS.health * 1000;
  let seen = false;
  while (!seen && Date.now() < deadline) {
    const logs = await $`docker logs ${container}`.quiet().nothrow();
    seen = audited(logs.stdout.toString() + logs.stderr.toString());
    if (!seen) await Bun.sleep(200);
  }
  if (!seen) missing.push("pgaudit log line");
  const pgss = await psql(
    `SELECT count(*) FROM pg_stat_statements WHERE query LIKE 'SELECT count(*) FROM ${marker}%'`
  );
  if (pgss === "0") missing.push("pg_stat_statements row");
  const pgsm = await psql(
    `SELECT count(*) FROM pg_stat_monitor WHERE query LIKE 'SELECT count(*) FROM ${marker}%'`
  );
  if (pgsm === "0") missing.push("pg_stat_monitor row");
  if (missing.length > 0) failure = `one SELECT was not seen by: ${missing.join(", ")}`;
} catch (err) {
  failure = `setup: ${err instanceof Error ? err.message : String(err)}`;
} finally {
  await $`docker rm -f -v ${container}`.quiet().nothrow();
}
if (failure) {
  console.error(`FAIL: executor hook chain (${mode}): ${failure}`);
  process.exit(1);
}
console.log(`PASS: executor hook chain (${mode}): pgaudit, pg_stat_statements, pg_stat_monitor`);
