#!/usr/bin/env bun
/**
 * pgflow-upgrade on a database a previous release created: the image under test starts on that release's data volume,
 * and `pgflow-upgrade` (no --from) must leave pgflow exactly as a fresh install of the image under test.
 *
 * "Exactly" is a fingerprint of schemas pgflow and pgflow_telemetry: columns with defaults, constraints, indexes,
 * function signatures + bodies + proconfig + SECURITY DEFINER + grants, triggers, enums, table/sequence/schema grants,
 * RLS policies, telemetry table row counts, and pgflow's cron.job rows. Grants are normalised through acldefault()
 * because NULL and the default ACL mean the same.
 *
 * Cases: the release's volume keeps its pgsodium key (the published one) and warns; the first start updates every
 * extension the release created (recreating one without an update path), drops one the image no longer ships, creates none, and rebuilds only the indexes
 * PostgreSQL 18.7 fixed; a migration that fails rolls the whole database back (fingerprint byte-identical, files restored); the real
 * upgrade matches the fresh install; a run the release left in flight is backfilled and completes; a second run says
 * "up to date"; a database name that reads as a connection string stays a name; a schema without
 * pgflow.worker_functions (the 0.13.x defect) is refused even with --from.
 *
 * --write-legacy-hashes: for every release that shipped pgflow before the "pgflow X.Y.Z" schema comment, measure the
 * structure hash pgflow-upgrade detects it by, assert the upgrade outcome (0.14.1 upgrades to the fresh fingerprint,
 * 0.13.x is refused unchanged), and rewrite docker/postgres/pgflow/legacy-structure.tsv. Run it after changing
 * structure-hash.sql, then rebuild the image.
 *
 * Usage: bun scripts/test/test-pgflow-upgrade.ts [image] [--write-legacy-hashes]
 *        (image also via --image=TAG or POSTGRES_IMAGE; default: the local build)
 */

import { join } from "node:path";
import {
  TEST_SERVER,
  TEST_SERVER_MEMORY,
  generateUniqueProjectName,
  waitForPostgres,
} from "../utils/docker";
import { sqlScript } from "../utils/psql";
import { resolveImageTag } from "./image-resolver";

const IMAGE = resolveImageTag();
const RUN_ID = generateUniqueProjectName("aza-pg-pgflow-upgrade");
const WRITE_LEGACY = Bun.argv.includes("--write-legacy-hashes");
const LEGACY_TABLE = join(import.meta.dir, "../../docker/postgres/pgflow/legacy-structure.tsv");
const UPGRADE_DIR = "/opt/pgflow/upgrade";

interface Release {
  ref: string;
  pgflow: string;
  /** Refused unchanged: 0.13.x images installed an incomplete schema that no migration replay repairs. */
  refused: boolean;
}
// Releases that shipped pgflow before the schema comment existed; digest-pinned and frozen, so this list never grows.
// The last one is the routine case: the newest such release, the one most databases in the field came from.
const LEGACY: Release[] = [
  {
    ref: "ghcr.io/fluxo-kt/aza-pg:18.1-202601171501-single-node@sha256:44a41a4e19c018d5994c9f323a519511a158de55d7a10358195f9d334ba0a9d1",
    pgflow: "0.13.1",
    refused: true,
  },
  {
    ref: "ghcr.io/fluxo-kt/aza-pg:18.1-202601221905-single-node@sha256:89ebabe86f5b510daeb57fa1d16c8bae9c0ca12a1bd51b2be2221c150da494a6",
    pgflow: "0.13.2",
    refused: true,
  },
  {
    ref: "ghcr.io/fluxo-kt/aza-pg:18.1-202602082259-single-node@sha256:477939265883b6e41c455278d3aa1ea5ef5fa534c21da0b764b47a99ae090c3f",
    pgflow: "0.13.3",
    refused: true,
  },
  {
    ref: "ghcr.io/fluxo-kt/aza-pg:18.4-202605172147-single-node@sha256:8c9ca4811e8acd988ec5492b42f287715462dd5364678845c4c2e0a46432af7c",
    pgflow: "0.14.1",
    refused: false,
  },
  {
    ref: "ghcr.io/fluxo-kt/aza-pg:18.4-202606031012-single-node@sha256:0f0ed854fcb290d35e08d51a7f4eb23a8d5b5501f7e4e843d3127afa4d4d8446",
    pgflow: "0.14.1",
    refused: false,
  },
];

const FINGERPRINT_SQL = `
WITH s AS (SELECT oid FROM pg_namespace WHERE nspname IN ('pgflow','pgflow_telemetry'))
SELECT 'column ' || c.relname || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod) || CASE WHEN a.attnotnull THEN ' not null' ELSE '' END || coalesce(' default ' || pg_get_expr(d.adbin, d.adrelid), '')
FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
WHERE c.relnamespace IN (SELECT oid FROM s) AND c.relkind IN ('r','p','v','m') AND a.attnum > 0 AND NOT a.attisdropped
UNION ALL SELECT 'constraint ' || conrelid::regclass || ' ' || pg_get_constraintdef(oid) FROM pg_constraint WHERE connamespace IN (SELECT oid FROM s)
UNION ALL SELECT 'index ' || regexp_replace(pg_get_indexdef(indexrelid), 'INDEX \\S+ ON', 'INDEX ON') FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relnamespace IN (SELECT oid FROM s)
UNION ALL SELECT 'function ' || p.oid::regprocedure || ' secdef=' || p.prosecdef || ' vol=' || p.provolatile::text || ' cfg=' || coalesce(array_to_string(p.proconfig, ','), '') || ' acl=' || coalesce(p.proacl, acldefault('f', p.proowner))::text || ' body=' || md5(regexp_replace(lower(p.prosrc), '\\s+', '', 'g')) FROM pg_proc p WHERE p.pronamespace IN (SELECT oid FROM s)
UNION ALL SELECT 'trigger ' || tgrelid::regclass || ' ' || pg_get_triggerdef(t.oid) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relnamespace IN (SELECT oid FROM s) AND NOT t.tgisinternal
UNION ALL SELECT 'enum ' || t.typname || ' ' || string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder) FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid WHERE t.typnamespace IN (SELECT oid FROM s) GROUP BY t.typname
UNION ALL SELECT 'relacl ' || c.relname || ' ' || c.relkind::text || ' ' || coalesce(c.relacl, acldefault((CASE c.relkind WHEN 'S' THEN 's' ELSE 'r' END)::"char", c.relowner))::text FROM pg_class c WHERE c.relnamespace IN (SELECT oid FROM s) AND c.relkind IN ('r','p','v','m','S')
UNION ALL SELECT 'nspacl ' || nspname || ' ' || coalesce(nspacl, acldefault('n', nspowner))::text FROM pg_namespace WHERE oid IN (SELECT oid FROM s)
UNION ALL SELECT 'policy ' || schemaname || '.' || tablename || ' ' || policyname || ' ' || coalesce(qual, '') || ' ' || coalesce(with_check, '') FROM pg_policies WHERE schemaname IN ('pgflow','pgflow_telemetry')
UNION ALL SELECT 'rls ' || c.relname || ' ' || c.relrowsecurity FROM pg_class c WHERE c.relnamespace IN (SELECT oid FROM s) AND c.relkind = 'r'
UNION ALL SELECT 'cron ' || jobname || ' ' || schedule || ' ' || active || ' ' || md5(command) FROM cron.job WHERE jobname LIKE 'pgflow%'
UNION ALL SELECT 'telemetry-rows ' || c.relname || ' ' || (xpath('/row/n/text()', query_to_xml(format('SELECT count(*) AS n FROM %I.%I', n.nspname, c.relname), false, true, '')))[1]::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'pgflow_telemetry' AND c.relkind = 'r'
ORDER BY 1
`;

const containers = new Set<string>();
const volumes = new Set<string>();

interface CaseResult {
  name: string;
  passed: boolean;
  ms: number;
}
const results: CaseResult[] = [];

async function test(name: string, fn: () => Promise<void>): Promise<void> {
  const start = performance.now();
  try {
    await fn();
    const ms = Math.round(performance.now() - start);
    results.push({ name, passed: true, ms });
    console.log(`✅ ${name} (${ms}ms)`);
  } catch (err) {
    const ms = Math.round(performance.now() - start);
    const message = err instanceof Error ? err.message : String(err);
    results.push({ name, passed: false, ms });
    console.log(`❌ ${name} (${ms}ms)\n   ${message.replaceAll("\n", "\n   ")}`);
  }
}

async function docker(args: string[]): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn(["docker", ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out, err };
}

async function must(args: string[]): Promise<string> {
  const r = await docker(args);
  if (r.code !== 0) throw new Error(`docker ${args.join(" ")} exited ${r.code}: ${r.err || r.out}`);
  return r.out;
}

/** Starts `image` (on `volume` when given) and returns once its final server answers. */
async function start(name: string, image: string, volume?: string): Promise<void> {
  containers.add(name);
  const mount = volume
    ? [...TEST_SERVER_MEMORY, "-v", `${volume}:/var/lib/postgresql`]
    : TEST_SERVER;
  await must([
    "run",
    "-d",
    "--name",
    name,
    "-e",
    `POSTGRES_PASSWORD=upgrade-${process.pid}`,
    ...mount,
    image,
  ]);
  await waitForPostgres({ container: name, timeout: 180 });
}

async function remove(name: string): Promise<void> {
  // -v: the image declares a PGDATA volume; without it every run would leave an anonymous volume behind.
  await docker(["rm", "-f", "-v", name]);
  containers.delete(name);
}

async function fingerprint(container: string): Promise<string> {
  const fp = await sqlScript(container, FINGERPRINT_SQL);
  // An empty fingerprint compares equal to another empty one: the instrument would be blind, so it is an error.
  if (!fp.includes("\nfunction "))
    throw new Error(`fingerprint of ${container} has no pgflow functions`);
  return fp;
}

function expectSame(actual: string, expected: string, what: string): void {
  if (actual === expected) return;
  const a = new Set(actual.split("\n"));
  const e = new Set(expected.split("\n"));
  const lines = [
    ...[...e].filter((l) => !a.has(l)).map((l) => `- ${l}`),
    ...[...a].filter((l) => !e.has(l)).map((l) => `+ ${l}`),
  ];
  throw new Error(`${what} (- fresh install, + upgraded):\n${lines.slice(0, 30).join("\n")}`);
}

/**
 * Lets `release` create a database on a new volume (running `seed` there, when given), then starts the image under
 * test on that volume. Returns the container name, the structure hash pgflow-upgrade detects the database by, the
 * release's pgsodium key as derive_key(1) (a function of the root key alone), and the seed's output.
 */
async function onReleaseVolume(
  release: Release,
  index: number,
  hashSql: string,
  seed?: string
): Promise<{ container: string; hash: string; sodiumKey: string; seeded: string }> {
  const volume = `${RUN_ID}-vol-${index}`;
  volumes.add(volume);
  await must(["volume", "create", volume]);
  const old = `${RUN_ID}-old-${index}`;
  await start(old, release.ref, volume);
  // The structure query restricts search_path to pg_catalog and pg_temp. Restore it before seeding user objects.
  const script = [hashSql, "RESET search_path;", DERIVE_KEY_SQL + ";", seed].join("\n");
  const [hash, sodiumKey, ...rows] = (await sqlScript(old, script)).trimEnd().split("\n");
  if (!hash || !sodiumKey)
    throw new Error("Missing structure hash or derived key on the release volume");
  const seeded = rows.join("\n");
  await remove(old);
  const container = `${RUN_ID}-new-${index}`;
  await start(container, IMAGE, volume);
  return { container, hash, sodiumKey, seeded };
}

// A run in flight, written through the release's own API: the migrations backfill queue names into existing steps
// and tasks and repair task rows, and on a database without pgflow rows every such data step is a no-op that a
// dropped or broken one would pass. The mixed-case slug makes the backfilled queue name, lower(flow_slug), differ
// from the slug itself.
const SEED_FLOW = "Seed_Flow";
const SEED_WORKER = "00000000-0000-4000-8000-000000000001";
// The first start's own migrations also need state only a release creates (they run on its volumes alone):
// plpgsql_check at an older version (2.11 ships no update path, so it must be recreated), a function for it to check,
// two indexes for the PostgreSQL 18.7 rebuild: unconstrained bpchar (must be rebuilt) and CHAR(n) (must not be), and
// wrappers, which releases shipped and an image without a chosen FDW does not (its empty tables let the start drop it).
// Each prints one "key value" line before the pgflow lines, whose last line the run-id parse anchors on.
const MIGRATION_SEED_SQL = `
CREATE EXTENSION IF NOT EXISTS plpgsql_check;
DO $$BEGIN -- only where that release shipped it: later releases without an FDW lack it
  IF EXISTS (SELECT FROM pg_available_extensions WHERE name = 'wrappers') THEN CREATE EXTENSION IF NOT EXISTS wrappers; END IF;
END$$;
CREATE FUNCTION aza_checked() RETURNS int LANGUAGE plpgsql AS $$ BEGIN RETURN 1; END $$;
CREATE TABLE aza_chars (loose bpchar COLLATE "C", fixed char(4) COLLATE "C"); -- "C": no glibc rebuild touches them
CREATE INDEX aza_loose_idx ON aza_chars (loose);
CREATE INDEX aza_fixed_idx ON aza_chars (fixed);
SELECT 'extensions ' || string_agg(extname, ',' ORDER BY extname) FROM pg_extension;
SELECT 'filenodes ' || pg_relation_filenode('aza_loose_idx') || ',' || pg_relation_filenode('aza_fixed_idx');
`;
const stalledJobs = `FROM cron.job WHERE jobname LIKE 'pgflow\\_%stalled%'`;
const alterRecovery = (schedule: string, active: boolean) =>
  `SELECT count(cron.alter_job(jobid, schedule => '${schedule}', active => ${active})) ${stalledJobs};`;
// Pause before claiming work. Recovery can requeue the first task while the image changes,
// and its stale completion still returns a row. Keep the pause until both steps finish.
const SEED_SQL = `${MIGRATION_SEED_SQL}
${alterRecovery("30 seconds", false)}
SELECT pgflow.create_flow('${SEED_FLOW}') IS NOT NULL;
SELECT pgflow.add_step('${SEED_FLOW}', 'first') IS NOT NULL;
SELECT pgflow.add_step('${SEED_FLOW}', 'second', ARRAY['first']) IS NOT NULL;
SELECT pgflow.start_flow('${SEED_FLOW}', '{}'::jsonb) IS NOT NULL;
INSERT INTO pgflow.workers (worker_id, queue_name, function_name) VALUES ('${SEED_WORKER}', '${SEED_FLOW}', 'seed');
SELECT count(*) FROM pgflow.start_tasks('${SEED_FLOW}', ARRAY(SELECT msg_id FROM pgmq.read('${SEED_FLOW}', 60, 1)), '${SEED_WORKER}');
SELECT run_id || ' ' || step_slug || ' ' || status FROM pgflow.step_tasks WHERE flow_slug = '${SEED_FLOW}';
`;

const DERIVE_KEY_SQL = "SELECT encode(pgsodium.derive_key(1), 'hex')";

async function upgrade(
  container: string,
  ...args: string[]
): Promise<{ code: number; output: string }> {
  const r = await docker(["exec", container, "pgflow-upgrade", ...args]);
  return { code: r.code, output: (r.out + r.err).trim() };
}

async function routine(fresh: Promise<string>, hashSql: string): Promise<void> {
  const release = LEGACY.at(-1)!;
  const { container, sodiumKey, seeded } = await onReleaseVolume(
    release,
    LEGACY.length - 1,
    hashSql,
    SEED_SQL
  );
  const seededTask = /([0-9a-f-]{36}) first started$/.exec(seeded);
  if (!seededTask) throw new Error(`seeding a run on ${release.ref} printed:\n${seeded}`);
  const runId = seededTask[1]!;
  const before = await fingerprint(container);

  await test("the release's data volume keeps its pgsodium key and warns about it", async () => {
    // Releases shipped one published key; a new key would make data they encrypted unreadable.
    const now = (await sqlScript(container, DERIVE_KEY_SQL)).trim();
    if (now !== sodiumKey) throw new Error("the pgsodium key changed across the image upgrade");
    const logs = await docker(["logs", container]);
    if (!logs.err.includes("older aza-pg images published")) {
      throw new Error("no published-key warning on a release's data volume");
    }
  });

  await test("the first start brings the release's data directory up to the image, before clients connect", async () => {
    // The image ships only its own timescaledb-<version>.so, so a database left on the release's version fails every
    // statement; a stale glibc collation version makes every connection warn and CREATE DATABASE refuse template1
    // (which the release made unconnectable, so only a refresh from another database reaches it).
    const state = (
      await sqlScript(
        container,
        `SELECT (SELECT extversion = default_version FROM pg_available_extensions JOIN pg_extension ON extname = name WHERE name = 'timescaledb')
           || '|' || coalesce((SELECT string_agg(datname, ',' ORDER BY datname) FROM pg_database WHERE datcollversion <> pg_database_collation_actual_version(oid)), '');
         CREATE DATABASE aza_after_upgrade; DROP DATABASE aza_after_upgrade;`
      )
    ).trim();
    if (state !== "true|") throw new Error(`timescaledb current, then stale databases: "${state}"`);
  });

  await test("the first start updates every created extension, drops unshipped ones, creates none, and rebuilds only 18.7's indexes", async () => {
    const seededLine = (key: string) => new RegExp(`^${key} (.*)$`, "m").exec(seeded)?.[1] ?? "";
    const now = (
      await sqlScript(
        container,
        `SELECT coalesce((SELECT string_agg(extname || ' ' || extversion || '->' || default_version, ', ')
            FROM pg_extension JOIN pg_available_extensions ON name = extname WHERE extversion <> default_version), '');
         SELECT string_agg(extname, ',' ORDER BY extname) FROM pg_extension;
         SELECT pg_relation_filenode('aza_loose_idx') || ',' || pg_relation_filenode('aza_fixed_idx');
         SELECT count(*) FROM plpgsql_check_function_tb('aza_checked()');
         SELECT string_agg(name, ',') FROM pg_available_extensions;`
      )
    ).split("\n");
    const [stale, extensions, filenodes, , available] = now;
    // Every seeded extension survives, except one this image no longer ships, which the start must drop.
    const shipped = new Set((available ?? "").split(","));
    const expected = seededLine("extensions")
      .split(",")
      .filter((name) => shipped.has(name))
      .join(",");
    if (stale) throw new Error(`extensions left behind the image: ${stale}`);
    if (extensions !== expected) {
      throw new Error(
        `extension set wrong:\n seeded   ${seededLine("extensions")}\n expected ${expected}\n after    ${extensions}`
      );
    }
    const [looseBefore, fixedBefore] = seededLine("filenodes").split(",");
    const [looseAfter, fixedAfter] = (filenodes ?? "").split(",");
    if (looseAfter === looseBefore)
      throw new Error("the unconstrained bpchar btree index was not rebuilt");
    if (fixedAfter !== fixedBefore)
      throw new Error("the CHAR(n) index was rebuilt; 18.7's rebuild must skip it");
  });

  await checkPgflowUpgrade(container, release, before, runId, fresh);
}

async function checkCollation(name: string): Promise<void> {
  await test("a glibc change rebuilds the text indexes, and stops at a text range partition", async () => {
    // An index built under another glibc's order can silently miss rows: the ones ordering or filtering by the
    // collation must be rebuilt (new relfilenode), the integer one left alone. A range partition cannot be rebuilt, so
    // it must stop the start. A volume, not tmpfs: the data directory must survive the restarts. The faked
    // datcollversion stands in for another glibc, the marker removal for a new image.
    const db = (sql: string) => sqlScript(name, sql, { database: "aza_glibc" });
    const restartAsNewImage = async (sql: string) => {
      await db(
        `${sql}; UPDATE pg_database SET datcollversion = '2.40' WHERE datname = current_database();`
      );
      await must(["exec", name, "sh", "-c", "rm -f /var/lib/postgresql/*/docker/aza-pg-image"]);
      await must(["restart", name]);
    };
    const files = `SELECT string_agg(relname || '=' || relfilenode, ' ' ORDER BY relname) FROM pg_class WHERE relname LIKE 'g\\_%'`;
    await sqlScript(
      name,
      "CREATE DATABASE aza_glibc TEMPLATE template0 LOCALE_PROVIDER libc LOCALE 'en_US.utf8'"
    );
    await db(
      "CREATE TABLE g(s text, n int); CREATE INDEX g_s ON g(s); CREATE INDEX g_n ON g(n); CREATE INDEX g_p ON g(n) WHERE s > 'm'"
    );
    const before = Object.fromEntries(
      (await db(files))
        .trim()
        .split(" ")
        .map((f) => f.split("="))
    );
    await restartAsNewImage("SELECT");
    await waitForPostgres({ container: name, timeout: 60 });
    const after = Object.fromEntries(
      (await db(files))
        .trim()
        .split(" ")
        .map((f) => f.split("="))
    );
    const stale = (
      await db(
        "SELECT datcollversion <> pg_database_collation_actual_version(oid) FROM pg_database WHERE datname = current_database()"
      )
    ).trim();
    if (
      after.g_s === before.g_s ||
      after.g_p === before.g_p ||
      after.g_n !== before.g_n ||
      stale !== "f"
    ) {
      throw new Error(
        `relfilenodes ${JSON.stringify(before)} → ${JSON.stringify(after)}, version stale: ${stale}`
      );
    }
    await restartAsNewImage("CREATE TABLE g_r(s text) PARTITION BY RANGE (s)");
    const exited = (await must(["wait", name])).trim();
    // Logs of the last start only: a fixed window ("10s") missed the error whenever a loaded host took longer than
    // that between printing it and exiting.
    const startedAt = (await must(["inspect", "-f", "{{.State.StartedAt}}", name])).trim();
    const logs = await docker(["logs", "--since", startedAt, name]);
    await remove(name);
    if (exited === "0" || !/range partitioning of g_r/.test(logs.err)) {
      throw new Error(`exit ${exited}; log:\n${logs.err.slice(-1500)}`);
    }
  });
}

async function checkPgflowUpgrade(
  container: string,
  release: Release,
  before: string,
  runId: string,
  fresh: Promise<string>
): Promise<void> {
  await test("a failing migration rolls the whole database back", async () => {
    const lastMigration = (
      await must(["exec", container, "tail", "-n", "1", `${UPGRADE_DIR}/versions.tsv`])
    )
      .trim()
      .split("\t")[1];
    const file = `${UPGRADE_DIR}/migrations/${lastMigration}`;
    const sum = `find -L ${UPGRADE_DIR} -type f -exec md5sum {} + | sort`;
    const original = await must(["exec", "-u", "root", container, "sh", "-c", sum]);
    // Earlier migrations of the same run have already applied when this statement fails.
    await must([
      "exec",
      "-u",
      "root",
      container,
      "sh",
      "-c",
      `cp -RLp ${UPGRADE_DIR} /tmp/upgrade.orig && echo 'SELECT 1/0;' >> ${file}`,
    ]);
    try {
      const r = await upgrade(container);
      if (r.code === 0) throw new Error(`exit 0 with a failing migration:\n${r.output}`);
      expectSame(await fingerprint(container), before, "database changed by a failed upgrade");
    } finally {
      await must([
        "exec",
        "-u",
        "root",
        container,
        "sh",
        "-c",
        `rm -rf ${UPGRADE_DIR} && cp -a /tmp/upgrade.orig ${UPGRADE_DIR}`,
      ]);
    }
    const restored = await must(["exec", "-u", "root", container, "sh", "-c", sum]);
    if (restored !== original) throw new Error(`${UPGRADE_DIR} not restored byte for byte`);
  });

  await test(`pgflow-upgrade without --from preserves the ${release.pgflow} operator pause`, async () => {
    // The escalation job introduced in 0.18.0 must inherit the recovery job's interval and pause.
    const jobs = `SELECT string_agg(jobname || ' ' || schedule || ' ' || active, ', ' ORDER BY jobname) ${stalledJobs}`;
    const r = await upgrade(container);
    if (r.code !== 0) throw new Error(`exit ${r.code}:\n${r.output}`);
    const kept = (await sqlScript(container, jobs)).trim();
    const expected =
      "pgflow_escalate_permanently_stalled 30 seconds false, pgflow_requeue_stalled_tasks 30 seconds false";
    if (kept !== expected) throw new Error(`stalled-task jobs after the upgrade: "${kept}"`);
  });

  await test("the run in flight during the upgrade is backfilled and completes", async () => {
    const queue = SEED_FLOW.toLowerCase();
    const queues = await sqlScript(
      container,
      `SELECT string_agg(DISTINCT coalesce(queue_name, 'NULL'), ',') FROM (
         SELECT queue_name FROM pgflow.steps WHERE flow_slug = '${SEED_FLOW}'
         UNION ALL SELECT queue_name FROM pgflow.step_tasks WHERE flow_slug = '${SEED_FLOW}') q`
    );
    if (queues.trim() !== queue) throw new Error(`steps/step_tasks queue_name: ${queues.trim()}`);
    // The task the release's worker claimed completes, which queues the next step; that one is claimed and
    // completed the way a worker of the new version does.
    const worker = "00000000-0000-4000-8000-000000000002";
    const status = await sqlScript(
      container,
      `SELECT step_slug || ' ' || status FROM pgflow.complete_task('${runId}', 'first', 0, '{"ok": true}'::jsonb);
       INSERT INTO pgflow.workers (worker_id, queue_name, function_name) VALUES ('${worker}', '${queue}', 'upgraded');
       SELECT step_slug FROM pgflow.start_tasks('${SEED_FLOW}', ARRAY(SELECT msg_id FROM pgmq.read('${queue}', 60, 1)), '${worker}', '${queue}');
       SELECT step_slug || ' ' || status FROM pgflow.complete_task('${runId}', 'second', 0, '{"ok": true}'::jsonb);
       SELECT status FROM pgflow.runs WHERE run_id = '${runId}';`
    );
    if (status.trim() !== "first completed\nsecond\nsecond completed\ncompleted")
      throw new Error(`complete, claim, complete, run status:\n${status.trim()}`);
  });

  await test("the upgrade matches a fresh install and a second run changes nothing", async () => {
    // Restore the fresh schedule only after the worker finishes, then use one baseline for both comparisons.
    await sqlScript(container, alterRecovery("15 seconds", true));
    const after = await fingerprint(container);
    expectSame(after, await fresh, "upgraded pgflow differs from a fresh install");
    const r = await upgrade(container);
    if (r.code !== 0 || !/up to date/.test(r.output))
      throw new Error(`exit ${r.code}:\n${r.output}`);
    // A --from contradicting the schema comment once overrode it and replayed old migrations.
    const wrong = await upgrade(container, "--from", release.pgflow);
    if (wrong.code === 0 || !/nothing changed/.test(wrong.output))
      throw new Error(
        `--from ${release.pgflow} on an upgraded database: exit ${wrong.code}:\n${wrong.output}`
      );
    expectSame(await fingerprint(container), after, "second run changed the database");
  });

  await test("a database name that reads as a connection string is used as a name", async () => {
    // psql -d parses a value with "=" as a connection string; passed as is, this name connects to the socket
    // directory it names (the quote and the backslash check the quoting).
    const name = "dbname=postgres host=/nonexistent it's\\";
    const literal = `"${name}"`;
    await sqlScript(container, `CREATE DATABASE ${literal}`);
    try {
      const r = await upgrade(container);
      if (
        r.code !== 0 ||
        r.output !== "postgres: pgflow " + (await target(container)) + ", up to date"
      )
        throw new Error(`exit ${r.code}:\n${r.output}`);
    } finally {
      await sqlScript(container, `DROP DATABASE ${literal}`);
    }
  });

  await test("a schema without pgflow.worker_functions is refused even with --from", async () => {
    // The 0.13.x defect; an altered 0.13.x schema matches no legacy hash, and the tool then suggests --from.
    await sqlScript(container, "CREATE DATABASE pgflow_defect");
    try {
      await sqlScript(container, "CREATE SCHEMA pgflow", { database: "pgflow_defect" });
      const r = await upgrade(container, "--from", "0.13.3", "pgflow_defect");
      if (r.code === 0 || !/no pgflow\.worker_functions table.*nothing changed/.test(r.output))
        throw new Error(`exit ${r.code}:\n${r.output}`);
    } finally {
      await sqlScript(container, "DROP DATABASE pgflow_defect");
    }
  });
}

/** The pgflow version the image under test installs: the last line of its versions.tsv. */
async function target(container: string): Promise<string> {
  const last = await must(["exec", container, "tail", "-n", "1", `${UPGRADE_DIR}/versions.tsv`]);
  return last.trim().split("\t")[0]!;
}

async function writeLegacyHashes(fresh: Promise<string>, hashSql: string): Promise<void> {
  // Indexed by release, not filled in completion order, so a rerun writes the same bytes.
  const hashes: string[] = [];
  await Promise.all(
    LEGACY.map((release, index) =>
      test(`${release.ref.split("@")[0]} (pgflow ${release.pgflow})`, async () => {
        const { container, hash } = await onReleaseVolume(release, index, hashSql);
        hashes[index] = hash;
        const before = await fingerprint(container);
        const r = await upgrade(container);
        if (release.refused) {
          if (r.code === 0)
            throw new Error(`a ${release.pgflow} database was upgraded:\n${r.output}`);
          expectSame(await fingerprint(container), before, "a refused database was changed");
        } else {
          if (r.code !== 0) throw new Error(`exit ${r.code}:\n${r.output}`);
          expectSame(
            await fingerprint(container),
            await fresh,
            "upgraded pgflow differs from a fresh install"
          );
        }
      })
    )
  );
  if (results.some((r) => !r.passed)) return;
  const rows = new Map<string, string>();
  LEGACY.forEach((release, index) => {
    const hash = hashes[index]!;
    const label = release.refused ? "-" : release.pgflow;
    const known = rows.get(hash);
    if (known !== undefined && known !== label) {
      throw new Error(
        `hash ${hash} is both ${known} and ${label}; structure-hash.sql cannot tell them apart`
      );
    }
    rows.set(hash, label);
  });
  const header = (await Bun.file(LEGACY_TABLE).text()).split("\n").filter((l) => l.startsWith("#"));
  const body = [...rows].map(([hash, label]) => `${hash}\t${label}`);
  await Bun.write(LEGACY_TABLE, `${[...header, ...body].join("\n")}\n`);
  console.log(`Wrote ${LEGACY_TABLE}; rebuild the image so pgflow-upgrade reads it.`);
}

async function cleanup(): Promise<void> {
  await Promise.all([...containers].map(remove));
  await Promise.all([...volumes].map((v) => docker(["volume", "rm", "-f", v])));
}

process.on("SIGINT", () => void cleanup().then(() => process.exit(130)));
const started = performance.now();
try {
  // The hash query the image under test detects databases with: measuring with any other copy would prove nothing.
  const hashSql = await must([
    "run",
    "--rm",
    "--name",
    `${RUN_ID}-hash`,
    "--entrypoint",
    "cat",
    IMAGE,
    "/opt/pgflow/structure-hash.sql",
  ]);
  const name = `${RUN_ID}-fresh`;
  const fresh = (async () => {
    // Only the collation check restarts the baseline server. Keep that cluster on a volume.
    const volume = WRITE_LEGACY ? undefined : `${RUN_ID}-vol-fresh`;
    if (volume) volumes.add(volume);
    await start(name, IMAGE, volume);
    return fingerprint(name);
  })();
  // Once captured, the fingerprint is immutable. Reuse its server alongside the independent release
  // upgrade and join both before cleanup, even if the release fails to start.
  const baseline = fresh.then(() => (WRITE_LEGACY ? undefined : checkCollation(name)));
  const checks = WRITE_LEGACY ? writeLegacyHashes(fresh, hashSql) : routine(fresh, hashSql);
  const outcomes = await Promise.allSettled([baseline, checks]);
  for (const result of outcomes) if (result.status === "rejected") throw result.reason;
} finally {
  await cleanup();
}
const failed = results.filter((r) => !r.passed).length;
console.log(
  `${results.length - failed}/${results.length} passed in ${Math.round((performance.now() - started) / 1000)}s (${IMAGE})`
);
process.exit(failed === 0 && results.length > 0 ? 0 : 1);
