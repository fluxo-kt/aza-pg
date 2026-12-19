#!/usr/bin/env bun
/**
 * Primary stack (stacks/primary): PostgreSQL + PgBouncer + both exporters, deployed from a staged copy.
 *
 * One stack serves every check, because each one needs the whole deployment and a stack start is the cost:
 *   - client auth through PgBouncer's auth_query (a wrong auth_query or lookup function locks every app user out);
 *   - the auth_user password contains ':' and '\' — the characters the entrypoint must escape in .pgpass and that
 *     userlist.txt, initdb's ALTER ROLE and the compose healthcheck all have to carry through unchanged;
 *   - the rendered PgBouncer config is the one running (max_client_conn from the env, SHOW POOLS for the pool);
 *   - both exporters reach their targets (`pg_up 1`, `pgbouncer_up 1`; an exporter that cannot log in still serves
 *     /metrics with `pg_up 0`, so a healthy container proves nothing).
 * Every command passes its arguments as argv (docker exec -e …), never through `sh -c`, so no check can turn into
 * a shell assignment that exits 0.
 *
 * Usage: bun scripts/test/test-pgbouncer-healthcheck.ts [image]
 */

import { TIMEOUTS } from "../config/test-timeouts";
import { waitForPostgres } from "../utils/docker";
import { resolveImageTag } from "./image-resolver";
import { stageStack } from "./staged-stack";
import { psql, sqlOk, sqlScript } from "../utils/psql";

const image = resolveImageTag();
const suffix = crypto.randomUUID().slice(0, 8);
const POSTGRES_PASSWORD = `pg_${suffix}`;
// ':' and '\' are the two characters .pgpass needs escaped; the rest of the stack must pass them through verbatim.
const AUTH_PASS = String.raw`pgb:auth\:@&'rd$ *%${suffix}`;
// Non-default, so a template or entrypoint that drops the variable shows PgBouncer's 200 instead.
const MAX_CLIENT_CONN = "37";
// Renamed, because the stack's .env offers POSTGRES_USER: init through the stack's pg_hba.conf, the healthcheck that
// gates `up`, PgBouncer auth and the exporter's login must all follow it. The single and replica suites keep the
// default name, so both stay covered.
const SUPERUSER = "aza_admin";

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

/** Poll an exporter's /metrics until `metric 1` appears; readiness is observed, the sleep only paces polling. */
async function expectMetricUp(port: number, metric: string): Promise<void> {
  const deadline = Date.now() + TIMEOUTS.health * 1000;
  let last = "";
  while (Date.now() < deadline) {
    last = await fetch(`http://127.0.0.1:${port}/metrics`)
      .then((r) => r.text())
      .catch((e: unknown) => String(e));
    if (new RegExp(`^${metric} 1$`, "m").test(last)) return;
    await Bun.sleep(500);
  }
  const line = last.split("\n").find((l) => l.startsWith(`${metric} `)) ?? "(metric absent)";
  throw new Error(`${metric} never reached 1 on :${port}; last: ${line}`);
}

const stage = await stageStack("primary", {
  POSTGRES_IMAGE: image,
  POSTGRES_PASSWORD,
  POSTGRES_USER: SUPERUSER,
  PG_REPLICATION_PASSWORD: `repl_${suffix}`,
  PGBOUNCER_AUTH_PASS: AUTH_PASS,
  PGBOUNCER_MAX_CLIENT_CONN: MAX_CLIENT_CONN,
});
const postgres = `${stage.project}-postgres-primary`;
const pgbouncer = `${stage.project}-pgbouncer-primary`;
const started = Date.now();

try {
  console.log(`Primary stack ${stage.project} (${image})`);
  // `up` returns once each depends_on condition held: postgres healthy, then pgbouncer healthy (its compose
  // healthcheck logs in with the special-character password), then the exporters started.
  const up = await stage.compose("up", "-d").nothrow().quiet();
  if (up.exitCode !== 0) {
    const logs = await stage.compose("logs", "--tail", "40").nothrow().quiet().text();
    throw new Error(`compose up failed: ${up.stderr.toString().trim()}\n${logs}`);
  }
  await waitForPostgres({ container: postgres, user: SUPERUSER, timeout: TIMEOUTS.startup });

  const viaPgbouncer = { host: "pgbouncer", port: 6432, user: SUPERUSER };

  await step("app user logs in through PgBouncer auth_query", async () => {
    // The superuser is not in userlist.txt, so PgBouncer must fetch its SCRAM secret with auth_query.
    const who = await sqlOk(postgres, "SELECT current_user", {
      ...viaPgbouncer,
      env: { PGPASSWORD: POSTGRES_PASSWORD },
    });
    // [databases] pins the server login to pgbouncer_auth, so this is the pooled server session.
    if (who !== "pgbouncer_auth") throw new Error(`server session user was "${who}"`);
  });

  await step("a named prepared statement survives a pooled backend switch", async () => {
    // The docs tell clients to keep driver prepared statements behind the pooler: PgBouncer tracks protocol-level ones
    // in transaction mode (max_prepared_statements, on by default since 1.24), so a statement parsed on one server
    // must still run after the client lands on another. A config setting it to 0 makes that advice false.
    // The first execution's backend A must be busy when the second runs, so the second lands on another server. Which
    // server PgBouncer hands a new client is its choice (other connections, polls included, reorder it under load), so
    // holders are started until one is SEEN holding A. Those checks use the local socket, which takes no pooled server;
    // each holder is awaited until visible, never a delay, or until its psql exits (refused, auth error), which would
    // otherwise spin until the suite timeout and report nothing. A full pool without A held prints "A never held" and the
    // pids then match, failing below. Holders are killed at the end: a client still open in PgBouncer holds the
    // stack's teardown until Docker's stop timeout.
    const psqlArgs = `psql -X -tA -h pgbouncer -p 6432 -U ${SUPERUSER} -d postgres`;
    const local = `psql -X -tA -U ${SUPERUSER} -d postgres -c`;
    const held = `SELECT count(*) FROM pg_stat_activity WHERE query LIKE 'BEGIN; SELECT pg_sleep%'`;
    const script = `SELECT pg_backend_pid() \\parse s1
\\bind_named s1 \\g /tmp/a
\\! cat /tmp/a
\\! a=$(cat /tmp/a); n=0; until [ "$(${local} "${held} AND pid = $a")" = 1 ]; do [ $n -lt 20 ] || { echo "A never held" >&2; break; }; ${psqlArgs} -c 'BEGIN; SELECT pg_sleep(600); COMMIT' >/dev/null 2>&1 & echo $! >> /tmp/holders; h=$!; n=$((n+1)); until [ "$(${local} "${held}")" = $n ]; do kill -0 $h 2>/dev/null || { echo "holder $n exited before PostgreSQL showed it" >&2; break 2; }; done; done
\\bind_named s1 \\g
\\! kill $(cat /tmp/holders)
`;
    const proc = Bun.spawn(
      [
        "docker",
        "exec",
        "-i",
        "-e",
        `PGPASSWORD=${POSTGRES_PASSWORD}`,
        postgres,
        "psql",
        "-X",
        "-tA",
        "-v",
        "ON_ERROR_STOP=1",
        "-h",
        "pgbouncer",
        "-p",
        "6432",
        "-U",
        SUPERUSER,
        "-d",
        "postgres",
      ],
      { stdin: new Blob([script]), stdout: "pipe", stderr: "pipe" }
    );
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    const pids = out.trim().split("\n");
    if (code !== 0 || pids.length !== 2 || pids[0] === pids[1]) {
      throw new Error(
        `expected two runs on different backends (exit ${code}): ${out.trim()} ${err.trim()}`
      );
    }
    console.log(`   prepared statement ran on backend ${pids[0]}, then ${pids[1]}`);
  });

  async function expectLoginRefused(user: string, password: string) {
    const result = await psql(postgres, "SELECT 1", {
      ...viaPgbouncer,
      user,
      env: { PGPASSWORD: password },
    });
    if (result.ok || !/FATAL: +SASL authentication failed/.test(result.err)) {
      throw new Error(`expected SCRAM rejection, got: ${result.ok ? "accepted" : result.err}`);
    }
  }

  await step("wrong password is refused by PgBouncer", () =>
    expectLoginRefused(SUPERUSER, `${POSTGRES_PASSWORD}x`)
  );

  await step("PgBouncer checks password expiry on each login", async () => {
    const admin = { user: SUPERUSER };
    const env = { PGPASSWORD: crypto.randomUUID() };
    const client = { ...viaPgbouncer, user: "expiry_check", env };
    const createLogin = "\\getenv pw PGPASSWORD\nCREATE ROLE expiry_check LOGIN PASSWORD :'pw';\n";
    await sqlScript(postgres, createLogin, { ...admin, env });
    await sqlOk(postgres, "SELECT 1", client);
    await sqlOk(postgres, "ALTER ROLE expiry_check VALID UNTIL '-infinity'", admin);
    await expectLoginRefused(client.user, env.PGPASSWORD);
    await sqlOk(postgres, "ALTER ROLE expiry_check VALID UNTIL 'infinity'", admin);
    await sqlOk(postgres, "SELECT 1", client);
  });

  await step("auth_user logs in with the expected .pgpass escaping", async () => {
    // Login alone also accepts unnecessary escapes, so check the bytes the entrypoint actually wrote.
    const pgpass = await stage.compose("exec", "-T", "pgbouncer", "cat", "/tmp/.pgpass").text();
    const expected = String.raw`localhost:6432:postgres:pgbouncer_auth:pgb\:auth\\\:@&'rd$ *%${suffix}`;
    if (!pgpass.split("\n").includes(expected)) {
      throw new Error(".pgpass must escape only colons and backslashes in the password");
    }
    // No PGPASSWORD: libpq must read the entrypoint's escaped /tmp/.pgpass line back to the original password.
    await sqlOk(pgbouncer, "SELECT 1", {
      host: "localhost",
      port: 6432,
      user: "pgbouncer_auth",
      env: { PGPASSFILE: "/tmp/.pgpass" },
    });
  });

  await step(
    `running PgBouncer has max_client_conn=${MAX_CLIENT_CONN} and a postgres pool`,
    async () => {
      const admin = {
        host: "localhost",
        port: 6432,
        user: "pgbouncer_auth",
        database: "pgbouncer",
        env: { PGPASSWORD: AUTH_PASS },
      };
      const config = await sqlOk(pgbouncer, "SHOW CONFIG", admin);
      const row = config.split("\n").find((l) => l.startsWith("max_client_conn|"));
      if (row?.split("|")[1] !== MAX_CLIENT_CONN) throw new Error(`SHOW CONFIG row: ${row}`);
      const pools = await sqlOk(pgbouncer, "SHOW POOLS", admin);
      if (!pools.split("\n").some((l) => l.startsWith("postgres|pgbouncer_auth|"))) {
        throw new Error(`no postgres/pgbouncer_auth pool in SHOW POOLS:\n${pools}`);
      }
    }
  );

  await step("pg_cron runs a job (it connects through the stack's pg_hba.conf)", async () => {
    const local = { user: SUPERUSER };
    await sqlOk(postgres, "CREATE TABLE cron_tick (at timestamptz DEFAULT now())", local);
    await sqlOk(
      postgres,
      "SELECT cron.schedule('stack_tick', '1 seconds', 'INSERT INTO cron_tick DEFAULT VALUES')",
      local
    );
    const deadline = Date.now() + TIMEOUTS.health * 1000;
    while (Date.now() < deadline) {
      if (Number(await sqlOk(postgres, "SELECT count(*) FROM cron_tick", local)) > 0) return;
      await Bun.sleep(250);
    }
    const runs = await sqlOk(
      postgres,
      "SELECT coalesce(string_agg(DISTINCT status || ': ' || coalesce(return_message, ''), '; '), 'no runs') FROM cron.job_run_details",
      local
    );
    throw new Error(`the job never wrote a row (${runs})`);
  });

  await step("postgres_exporter reports pg_up 1", async () =>
    expectMetricUp(await stage.hostPort("postgres_exporter", 9187), "pg_up")
  );
  await step("pgbouncer_exporter reports pgbouncer_up 1", async () =>
    expectMetricUp(await stage.hostPort("pgbouncer_exporter", 9127), "pgbouncer_up")
  );
} catch (err) {
  failures.push("stack start");
  console.error(`❌ ${err instanceof Error ? err.message : String(err)}`);
} finally {
  await stage.remove();
}

console.log(
  `\n${failures.length ? `FAILED: ${failures.join(", ")}` : "PASSED"} in ${Date.now() - started} ms`
);
process.exit(failures.length ? 1 : 0);
