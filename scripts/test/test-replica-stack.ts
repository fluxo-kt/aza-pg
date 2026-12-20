#!/usr/bin/env bun
/**
 * Replica stack (stacks/replica) attached to a primary stack, then failover — both from staged copies.
 *
 * The replica must attach with the slot the PRIMARY's initdb created (02-replication.sh): the test never creates
 * or recreates it, because doing so hides a primary that ships without the slot the replica's setup requires.
 * Streaming is proven by rows written on the primary arriving on the replica (polled, never slept on), and the
 * replica's walreceiver must be using that slot. Failover runs last because promotion is destructive: the
 * primary is stopped, the replica promoted by scripts/tools/promote-replica.ts, and it must keep every streamed row
 * and accept writes.
 *
 * Usage: bun scripts/test/test-replica-stack.ts [image]
 */

import { $ } from "bun";
import { join } from "node:path";
import { TIMEOUTS } from "../config/test-timeouts";
import { generateUniqueContainerName, waitForPostgres } from "../utils/docker";
import { resolveImageTag } from "./image-resolver";
import { stageStack, type StagedStack } from "./staged-stack";
import { sqlOk } from "../utils/psql";

const image = resolveImageTag();
const suffix = crypto.randomUUID().slice(0, 8);
const POSTGRES_PASSWORD = `pg_${suffix}`;
const PG_REPLICATION_PASSWORD = `repl_${suffix}`;
const PROMOTE_TOOL = join(import.meta.dir, "../tools/promote-replica.ts");
const SLOT = "replica_slot_1"; // both stacks' compose default; neither stage overrides it
const ROWS = 100;
// The replica runs at 512m (an override, reason at the replica stage) and its shipped 0.5 CPU: auto-tuning gives it
// lower limits than the primary's, which the image must raise or the standby never starts.
const LIMIT_SETTINGS = [
  "max_connections",
  "max_locks_per_transaction",
  "max_prepared_transactions",
  "max_wal_senders",
  "max_worker_processes",
];
const limits = async (container: string) =>
  new Map(
    (
      await sqlOk(
        container,
        `SELECT string_agg(name || '=' || setting, ',') FROM pg_settings WHERE name IN ('${LIMIT_SETTINGS.join("','")}')`
      )
    )
      .split(",")
      .map((pair) => pair.split("=") as [string, string])
  );

const failures: string[] = [];
async function step(name: string, body: () => Promise<void>): Promise<void> {
  const started = Date.now();
  try {
    await body();
    console.log(`✅ ${name} (${Date.now() - started} ms)`);
  } catch (err) {
    failures.push(name);
    console.error(`❌ ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Poll `sql` until it returns `expected`; readiness is observed, the sleep only paces polling. */
async function until(
  container: string,
  sql: string,
  expected: string,
  seconds: number
): Promise<void> {
  const deadline = Date.now() + seconds * 1000;
  let last = "";
  while (Date.now() < deadline) {
    last = await sqlOk(container, sql).catch((e: Error) => e.message);
    if (last === expected) return;
    await Bun.sleep(250);
  }
  throw new Error(`"${sql}" returned "${last}", expected "${expected}" within ${seconds}s`);
}

async function composeUp(stage: StagedStack, ...services: string[]): Promise<void> {
  const up = await stage
    .compose("up", "-d", ...services)
    .nothrow()
    .quiet();
  if (up.exitCode !== 0) {
    const logs = await stage.compose("logs", "--tail", "40").nothrow().quiet().text();
    throw new Error(`${stage.project}: compose up failed: ${up.stderr.toString().trim()}\n${logs}`);
  }
}

// Observe the first bootstrap action. A successful clone alone cannot show whether two containers raced.
async function expectBootstrap(container: string, expected: string): Promise<void> {
  const deadline = Date.now() + TIMEOUTS.health * 1000;
  while (Date.now() < deadline) {
    const result = await $`docker logs ${container}`.quiet();
    const logs = result.stdout.toString() + result.stderr.toString();
    const first = logs
      .split("\n")
      .find((line) => /\[REPLICA\]|another container runs|ERROR:/.test(line));
    if (first?.includes(expected)) return;
    if (first) throw new Error(`${container} expected ${expected}, got ${logs}`);
    await Bun.sleep(200);
  }
  throw new Error(`${container} did not report ${expected}`);
}

const stages: StagedStack[] = [];
const started = Date.now();
try {
  const primary = await stageStack("primary", {
    POSTGRES_IMAGE: image,
    POSTGRES_PASSWORD,
    PG_REPLICATION_PASSWORD,
    PGBOUNCER_AUTH_PASS: `pgb_${suffix}`,
  });
  stages.push(primary);
  const primaryDb = `${primary.project}-postgres-primary`;
  // The replica reaches the primary by this name, as the stack's .env.example does; Docker's DNS cannot resolve a
  // name longer than one DNS label, and the replica would wait for the primary until the suite's timeout.
  if (primaryDb.length > 63)
    throw new Error(`primary container name ${primaryDb} is ${primaryDb.length} > 63 characters`);
  console.log(`Primary ${primary.project}, replica follows (${image})`);
  // PgBouncer and the primary's exporters are the primary-stack suite's subject; the replica needs PostgreSQL only.
  await composeUp(primary, "postgres");
  await waitForPostgres({ container: primaryDb, timeout: TIMEOUTS.startup });

  const replica = await stageStack("replica", {
    POSTGRES_IMAGE: image,
    POSTGRES_PASSWORD,
    PG_REPLICATION_PASSWORD,
    PRIMARY_HOST: primaryDb,
    POSTGRES_NETWORK_NAME: primary.env.POSTGRES_NETWORK_NAME ?? "",
    // Smaller than the primary on purpose, the subject under test: the stack's default equals the primary's, which
    // would leave the image's raise to the primary's limits unexercised.
    POSTGRES_MEMORY_LIMIT: "512m",
  });
  stages.push(replica);
  const replicaDb = `${replica.project}-postgres-replica`;
  // Replay interruption after PG_VERSION was copied but before the backup finished.
  const pending = "/var/lib/postgresql/.aza-replica-pending";
  const volumeShell = (cmd: string) =>
    replica
      .compose(
        "run",
        "--rm",
        "--no-deps",
        "--entrypoint",
        "sh",
        "postgres-replica",
        "-ec",
        cmd,
        "sh",
        pending
      )
      .quiet();
  await volumeShell('mkdir -p "$PGDATA" && mkdir "$1" && echo "$PG_MAJOR" > "$PGDATA/PG_VERSION"');
  const partial = await replica
    .compose("run", "--rm", "--no-deps", "postgres-replica")
    .quiet()
    .nothrow();
  if (partial.exitCode !== 1 || !partial.stderr.toString().includes("incomplete clone"))
    throw new Error(`Interrupted backup was not fenced: ${partial.stderr.toString()}`);
  // Keep the marker to exercise retry with an empty target. Verify the planted file survived the refusal.
  await volumeShell(
    'test "$(cat "$PGDATA/PG_VERSION")" = "$PG_MAJOR" && test -d "$1" && rm "$PGDATA/PG_VERSION"'
  );
  // Hold the empty volume at primary discovery. Killing that owner must let the waiter do the only clone.
  const holder = generateUniqueContainerName("aza-pg-replica-holder");
  try {
    await replica
      .compose(
        "run",
        "-d",
        "--no-deps",
        "--name",
        holder,
        "-e",
        "PRIMARY_HOST=127.0.0.1",
        "postgres-replica"
      )
      .quiet();
    await expectBootstrap(holder, "[REPLICA] Waiting for the primary at 127.0.0.1");
    await composeUp(replica, "postgres-replica");
    await expectBootstrap(replicaDb, "another container runs a server on");
  } finally {
    await $`docker rm -f -v ${holder}`.nothrow().quiet();
  }
  // Returns once the replica is healthy: its exporter's depends_on waits for the replica's healthcheck.
  await composeUp(replica);
  await $`docker exec ${replicaDb} test ! -e ${pending}`.quiet();

  await step(
    "replica starts first time on its smaller defaults, raised to the primary's limits",
    async () => {
      const restarts = (await $`docker inspect -f {{.RestartCount}} ${replicaDb}`.quiet())
        .text()
        .trim();
      if (restarts !== "0") throw new Error(`replica restarted ${restarts} time(s)`);
      const [onPrimary, onReplica] = await Promise.all([limits(primaryDb), limits(replicaDb)]);
      for (const name of LIMIT_SETTINGS) {
        if (!(Number(onReplica.get(name)) >= Number(onPrimary.get(name)))) {
          throw new Error(
            `${name}: replica ${onReplica.get(name)}, primary ${onPrimary.get(name)}`
          );
        }
      }
      // Without a raise this step proves nothing: the shipped defaults must keep the replica smaller than the primary.
      const logs = await $`docker logs ${replicaDb}`.quiet().nothrow();
      if (
        !`${logs.stdout.toString()}${logs.stderr.toString()}`.includes(
          "max_connections: raised from"
        )
      ) {
        throw new Error(
          "no max_connections raise logged; the replica's defaults no longer exercise it"
        );
      }
      // work_mem is sized for the summary's max_connections: a raise after the fit leaves it sized for fewer.
      const fitted = logs.stdout.toString().match(/→ .*\bmax_connections=(\d+)/)?.[1];
      if (fitted !== onPrimary.get("max_connections")) {
        throw new Error(
          `auto-config fitted work_mem to max_connections=${fitted}, the primary runs ${onPrimary.get("max_connections")}`
        );
      }
    }
  );

  await step("replica runs the stack's own config and the primary's pgsodium key", async () => {
    const feedback = await sqlOk(
      replicaDb,
      "SELECT setting || '@' || sourcefile FROM pg_settings WHERE name = 'hot_standby_feedback'"
    );
    if (feedback !== "on@/etc/postgresql/postgresql.conf") {
      throw new Error(
        `hot_standby_feedback = ${feedback}, want on from the replica stack's config`
      );
    }
    const derive = "SELECT encode(pgsodium.derive_key(1), 'hex')";
    const [keyPrimary, keyReplica] = await Promise.all([
      sqlOk(primaryDb, derive),
      sqlOk(replicaDb, derive),
    ]);
    if (keyPrimary !== keyReplica) throw new Error("replica derives a different pgsodium key");
  });

  await step(`replica streams through the initdb-created slot ${SLOT}`, async () => {
    await until(
      replicaDb,
      "SELECT status || '|' || coalesce(slot_name, '') FROM pg_stat_wal_receiver",
      `streaming|${SLOT}`,
      TIMEOUTS.health
    );
    await until(
      primaryDb,
      `SELECT active FROM pg_replication_slots WHERE slot_name = '${SLOT}'`,
      "t",
      TIMEOUTS.health
    );
  });

  await step(`${ROWS} rows written on the primary arrive on the replica`, async () => {
    await sqlOk(
      primaryDb,
      `CREATE TABLE streamed AS SELECT g AS id FROM generate_series(1, ${ROWS}) g`
    );
    await until(replicaDb, "SELECT count(*) FROM streamed", String(ROWS), TIMEOUTS.health);
  });

  await step("replica postgres_exporter reports pg_up 1", async () => {
    const port = await replica.hostPort("postgres_exporter", 9187);
    const deadline = Date.now() + TIMEOUTS.health * 1000;
    let last = "";
    while (Date.now() < deadline) {
      last = await fetch(`http://127.0.0.1:${port}/metrics`).then((r) => r.text(), String);
      if (/^pg_up 1$/m.test(last)) return;
      await Bun.sleep(500);
    }
    throw new Error(
      `pg_up never 1; last: ${last.split("\n").find((l) => l.startsWith("pg_up ")) ?? "(absent)"}`
    );
  });

  // Destructive: stays last.
  await step(
    "failover: primary stopped, replica promoted keeps the rows and accepts writes",
    async () => {
      // The tool must refuse while the replica still streams from a live primary (split-brain guard), and leave it a standby.
      const refused = await $`bun ${PROMOTE_TOOL} -c ${replicaDb} -y`.nothrow().quiet();
      if (
        refused.exitCode === 0 ||
        (await sqlOk(replicaDb, "SELECT pg_is_in_recovery()")) !== "t"
      ) {
        throw new Error(
          `promote-replica.ts promoted a standby streaming from a live primary: ${refused.stdout.toString().trim()}`
        );
      }
      await $`docker stop ${primaryDb}`.quiet();
      // The walreceiver notices the closed connection a moment after the stop returns; wait for that, never sleep.
      await until(
        replicaDb,
        "SELECT count(*) FROM pg_stat_wal_receiver WHERE status = 'streaming'",
        "0",
        TIMEOUTS.health
      );
      // The shipped failover tool, as the operations runbook runs it: this step is its regression test.
      const promote = await $`bun ${PROMOTE_TOOL} -c ${replicaDb} -y`.nothrow().quiet();
      if (promote.exitCode !== 0) {
        throw new Error(
          `promote-replica.ts exited ${promote.exitCode}: ${(promote.stdout.toString() + promote.stderr.toString()).trim()}`
        );
      }
      await until(replicaDb, "SELECT pg_is_in_recovery()", "f", TIMEOUTS.health);
      await sqlOk(replicaDb, `INSERT INTO streamed VALUES (${ROWS + 1})`);
      const count = await sqlOk(replicaDb, "SELECT count(*) FROM streamed");
      if (count !== String(ROWS + 1))
        throw new Error(`row count after promotion and insert: ${count}`);
    }
  );
} catch (err) {
  failures.push("stack start");
  console.error(`❌ ${err instanceof Error ? err.message : String(err)}`);
} finally {
  // Replica first: it joins the primary's network, which the primary's removal deletes.
  for (const stage of stages.reverse()) await stage.remove();
}

console.log(
  `\n${failures.length ? `FAILED: ${failures.join(", ")}` : "PASSED"} in ${Date.now() - started} ms`
);
process.exit(failures.length ? 1 : 0);
