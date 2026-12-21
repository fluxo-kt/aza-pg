#!/usr/bin/env bun
/**
 * Auto-config's tuning must survive the load it was sized for, at the memory deployments really give PostgreSQL:
 * 512 MB to 1.5 GB on a shared 2 GB VPS and 3 GB on a 4 GB VPS, with no swap. Without it,
 * a formula that overruns its own container passes every other suite and OOM-kills backends in production, as the
 * fixed connection tiers did (oltp at 1 GB).
 *
 * Each case exercises the tuned connection budget with sorts, hash joins and hash aggregates on a table larger
 * than work_mem, alongside index builds and VACUUM (maintenance_work_mem). It fails on any
 * OOM kill in the container's own cgroup (memory.events, which no host log rotation can lose), any aborted client
 * and any backend killed by a signal. PGDATA is on a volume: tmpfs would charge the WAL to the limit, which a disk
 * never does. The memory model these cases judge sits in docker-auto-config-entrypoint.sh(.template).
 *
 * Routine runs cover mixed at 512 MB and all workloads at 1 GB in one parallel batch.
 * --all adds 1.5 and 3 GB; /update runs it whenever per-backend memory can change (PostgreSQL, nixpkgs or an extension).
 *
 * Usage: bun scripts/test-all.ts scripts/test/test-memory-fit.ts
 *        bun scripts/test/test-memory-fit.ts [--all] [--image=TAG] [--entrypoint=FILE]
 * --entrypoint mounts an edited entrypoint over the image's, so a formula change is tried in seconds instead of a
 * rebuild; the gate always runs the image as built.
 */

import { $ } from "bun";
import { chmod, copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateUniqueContainerName, waitForPostgres } from "../utils/docker";
import { sqlOk } from "../utils/psql";
import { resolveImageTag } from "./image-resolver";

const IMAGE = resolveImageTag();
const ENTRYPOINT = Bun.argv
  .find((a) => a.startsWith("--entrypoint="))
  ?.slice("--entrypoint=".length);
// Window for starting transactions. The last query can still be running after it closes.
const LOAD_SECONDS = 20;
// Cases run together while their limits sum to at most this: CI runners have 16 GB.
const PARALLEL_MEMORY_MB = 12 * 1024;

interface Case {
  limitMb: number;
  workload: "mixed" | "web" | "oltp" | "dw";
  activePercent?: number;
}

const label = (c: Case) =>
  `${c.limitMb} MB ${c.workload}${c.activePercent ? ` ${c.activePercent}% active` : ""}`;

const CASES: Case[] = [
  // Fixed backend costs take a larger share here, even with fewer connections.
  { limitMb: 512, workload: "mixed" },
  ...(Bun.argv.includes("--all") ? [1024, 1536, 3072] : [1024]).flatMap((limitMb) =>
    (["mixed", "web", "oltp", "dw"] as const).map((workload) => ({ limitMb, workload }))
  ),
  // The opt-in trade-off: more work_mem per query, sized for a quarter of the connections busy.
  { limitMb: 1024, workload: "mixed", activePercent: 25 },
];

// Every statement uses more than any tuned work_mem: 400k md5 rows are ~30 MB.
const BUSY_SQL = [
  "SELECT count(*) FROM (SELECT v FROM s ORDER BY v) t;",
  "SELECT count(*) FROM s a JOIN s b USING (v) WHERE a.g % 7 = 0;",
  "SELECT count(*) FROM (SELECT v, count(*) FROM s GROUP BY v) t;",
].join("\n");

// The clients and sampler need the same PID namespace. One docker exec lets the shell
// join its own children even when queries outlive pgbench's transaction start window.
// Keep stdout for the cgroup readings. A client or maintenance error must reach Bun.
const LOAD = [
  "duration=$1 busy=$2 idle=$3",
  "bench=(pgbench -U postgres -n --exit-on-abort -f -)",
  '"${bench[@]}" -c "$busy" -j 2 -T "$duration" postgres <<< "$4" >&2 &',
  'pids=("$!")',
  "if (( idle )); then",
  '  "${bench[@]}" -c "$idle" -t 1 postgres <<< "SELECT pg_sleep($duration);" >&2 &',
  '  pids+=("$!")',
  "fi",
  "(",
  "  SECONDS=0",
  "  until (( SECONDS >= duration )); do",
  '    psql -X -U postgres -v ON_ERROR_STOP=1 -q -c "CREATE INDEX s_v ON s (v)" -c "DROP INDEX s_v" -c "VACUUM s" >&2',
  "  done",
  ") &",
  'pids+=("$!")',
  "peak=0",
  "while true; do",
  "  unset anon shmem",
  "  while read -r field value; do",
  '    case "$field" in anon) anon=$value ;; shmem) shmem=$value ;; esac',
  "  done < /sys/fs/cgroup/memory.stat",
  "  if (( anon + shmem > peak )); then peak=$((anon + shmem)); fi",
  '  kill -0 "${pids[@]}" 2>/dev/null || break',
  "  sleep 0.2",
  "done",
  "status=0",
  'for pid in "${pids[@]}"; do wait "$pid" || status=1; done',
  'echo "$peak"',
  "awk '/^oom_kill / {print $2}' /sys/fs/cgroup/memory.events",
  'exit "$status"',
].join("\n");

/**
 * Server log lines showing memory exhaustion or a crash, which a failing client cannot name. Not every ERROR: the log
 * spans init and background jobs, whose unrelated errors would read as an overrun; a query error under the load
 * already reaches the report through pgbench's `aborted … ERROR: …` line.
 */
async function crashCauses(container: string): Promise<string[]> {
  const logs = await $`docker logs ${container}`.quiet().nothrow();
  if (logs.exitCode !== 0) return [`could not check server logs: ${logs.stderr.toString().trim()}`];
  return (logs.stdout.toString() + logs.stderr.toString())
    .split("\n")
    .filter((l) => /PANIC|out of memory|was terminated by signal/.test(l));
}

/** Container limit, memory settings and active share → the case that measures them. */
const loaded = new Map<string, string>();

/** Runs one case; returns null when it held, else what broke. */
async function runCase(c: Case, entrypoint: string | null): Promise<string | null> {
  const name = generateUniqueContainerName("aza-pg-memfit");
  const volume = `${name}-data`;
  const limit = `${c.limitMb}m`;
  const env = ["-e", "POSTGRES_PASSWORD=memfit", "-e", `POSTGRES_WORKLOAD_TYPE=${c.workload}`];
  if (c.activePercent) env.push("-e", `POSTGRES_ACTIVE_CONNECTIONS_PERCENT=${c.activePercent}`);
  const mount = entrypoint
    ? ["-v", `${entrypoint}:/usr/local/bin/docker-auto-config-entrypoint.sh:ro`]
    : [];
  try {
    await $`docker run -d --name ${name} --memory ${limit} --memory-swap ${limit} --cpus 2 -v ${volume}:/var/lib/postgresql ${env} ${mount} ${IMAGE}`.quiet();
    await waitForPostgres({ container: name, timeout: 120 });
    // Read before the load: a backend killed under it puts the server into crash recovery, refusing queries.
    const [connections, settings] = (
      await sqlOk(name, [
        "SHOW max_connections",
        "SELECT string_agg(name || '=' || current_setting(name), ' ' ORDER BY name) FROM unnest(ARRAY['work_mem','maintenance_work_mem','shared_buffers']) name",
      ])
    ).split("\n");
    // Superuser clients can use reserved slots. Leave one for maintenance and one for diagnostics.
    const sessions = Number(connections) - 2;
    if (!settings || !Number.isInteger(sessions) || sessions <= 0)
      throw new Error("Missing memory settings or client slots");
    const tuning = `max_connections=${connections} ${settings}`;
    // Workloads the fit caps to the same memory settings (at 1 GB web and oltp equal mixed) would repeat one
    // measurement and add load beside the other cases; read from the server, so a tuning that diverges is measured.
    const key = `${limit} ${tuning} ${c.activePercent ?? 100}`;
    const twin = loaded.get(key);
    if (twin) {
      console.log(`➖ ${label(c)}: same memory settings as ${twin}, measured there (${tuning})`);
      return null;
    }
    loaded.set(key, label(c));
    await sqlOk(
      name,
      "CREATE TABLE s AS SELECT g, md5(g::text) v FROM generate_series(1, 400000) g; ANALYZE s"
    );
    // The active percentage is the share of sessions the tuning expects inside a query at once: that many run
    // queries, the rest stay connected and idle, which is what that setting promises to fit.
    const busy = Math.ceil((sessions * (c.activePercent ?? 100)) / 100);
    const idle = sessions - busy;
    const load =
      await $`docker exec ${name} bash -euc ${LOAD} load ${LOAD_SECONDS} ${busy} ${idle} ${BUSY_SQL}`
        .quiet()
        .nothrow();
    // memory.peak includes reclaimable cache. Sample anon + shmem (shared buffers and parallel queries)
    // and require a complete report from each pgbench, even when the shell exited successfully.
    const metrics = /^([1-9]\d*)\n(\d+)$/.exec(load.text().trim());
    const peak = metrics
      ? `sampled peak anon+shmem ${Math.round(Number(metrics[1]) / 1048576)} of ${c.limitMb} MB`
      : "missing cgroup readings";
    const output = load.stderr.toString();
    const expectedReports = idle ? 2 : 1;
    const ran = output.match(/^number of transactions actually processed: [1-9]/gm)?.length;
    const clean = output.match(/^number of failed transactions: 0 /gm)?.length;
    // The server log names what a failing client cannot: a backend killed by a signal, a memory error, a PANIC.
    const causes = await crashCauses(name);
    const problems = [
      !metrics
        ? peak
        : metrics[2] !== "0"
          ? `${metrics[2]} OOM kill(s) in the container's cgroup`
          : "",
      causes.length > 0 ? `server: ${causes.slice(0, 3).join(" | ")}` : "",
      load.exitCode !== 0 ||
      ran !== expectedReports ||
      clean !== expectedReports ||
      /aborted|error/i.test(output)
        ? `load failed or incomplete (exit ${load.exitCode}): ${output.trim()}`
        : "",
    ].filter(Boolean);
    console.log(
      `${problems.length ? "❌" : "✅"} ${label(c)}: ${busy} busy + ${idle} idle sessions, ${peak}, ${tuning}`
    );
    return problems.length ? `${label(c)} (${tuning}): ${problems.join("; ")}` : null;
  } catch (err) {
    // A Bun shell error's message is only "Failed with exit code N"; the cause is in its stderr and the server log.
    const stderr = err instanceof $.ShellError ? err.stderr.toString().trim() : String(err);
    // A container killed whole (OOM on the postmaster) leaves only its exit state to read.
    const state =
      await $`docker inspect -f ${"{{.State.Status}}/exit={{.State.ExitCode}}/oom={{.State.OOMKilled}}"} ${name}`
        .quiet()
        .nothrow();
    const causes = (await crashCauses(name)).slice(0, 3).join(" | ");
    return `${label(c)}: ${stderr} [container ${state.stdout.toString().trim()}] ${causes}`;
  } finally {
    await $`docker rm -f -v ${name}`.quiet().nothrow();
    await $`docker volume rm ${volume}`.quiet().nothrow();
  }
}

// The image's entrypoint is executable there; a bind-mounted file keeps its host mode, so mount an executable copy.
let scratch: string | null = null;
let entrypoint: string | null = null;
if (ENTRYPOINT) {
  scratch = await mkdtemp(join(tmpdir(), "aza-pg-memfit-"));
  entrypoint = join(scratch, "entrypoint.sh");
  await copyFile(ENTRYPOINT, entrypoint);
  await chmod(entrypoint, 0o755);
}

const failures: string[] = [];
try {
  // Greedy batches under the memory budget, largest limits first so they do not end up alone.
  const pending = [...CASES].sort((a, b) => b.limitMb - a.limitMb);
  while (pending.length > 0) {
    const batch: Case[] = [];
    let used = 0;
    for (const c of pending.slice()) {
      if (batch.length === 0 || used + c.limitMb <= PARALLEL_MEMORY_MB) {
        batch.push(c);
        used += c.limitMb;
        pending.splice(pending.indexOf(c), 1);
      }
    }
    for (const failure of await Promise.all(batch.map((c) => runCase(c, entrypoint))))
      if (failure) failures.push(failure);
  }
} finally {
  if (scratch) await rm(scratch, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(
    `\n${failures.length} memory case(s) failed:\n${failures.map((f) => `  - ${f}`).join("\n")}`
  );
  process.exit(1);
}
console.log(
  `\nPassed ${CASES.length} memory cases across ${loaded.size} distinct loads (${IMAGE})`
);
