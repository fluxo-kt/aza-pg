#!/usr/bin/env bun
/**
 * The one list of Docker test suites, and the runner every workflow and `bun run test` goes through.
 *
 * Why one list: suites used to be listed separately here, in five workflows and in package.json, so the lists
 * drifted — some suites ran nowhere, workflows called deleted files. `scripts/validate/check-suite-registry.ts`
 * fails `validate` when a `scripts/**\/test-*.ts` suite is missing from SUITES or a workflow names an unknown group.
 *
 * Every suite gets the image as POSTGRES_IMAGE, runs in its own process group, and is reported when it finishes.
 * Then every container, volume, network and fixture tag carrying its scope is removed (TEST_SCOPE_ENV in utils/docker.ts): a suite
 * killed at its timeout never runs its own teardown, and one that passed but left anything behind fails. Suites
 * run in parallel up to half the Docker daemon's CPUs (reason at `workers`): each one isolates its containers, volumes, networks and ports, so order and
 * neighbours must not matter (--shuffle proves it). A local run stops dispatching before its five-minute ceiling
 * to leave time for diagnostics and cleanup. An incomplete lane fails; a failed suite prints the available logs
 * before its resources are swept. Before the
 * suites, whatever earlier killed runs left is removed (sweepOrphanedTestResources).
 *
 * Usage: bun scripts/test-all.ts [SUITE…] [--group G[,G…]] [--image REF] [--shuffle[=SEED]]
 *   SUITE      registered suite paths to run (default: all). The one way to run a single suite: suites differ in
 *              runner (`bun test` vs `bun`), and only this runner adds the timeout and the leftover sweep
 *   --group    default: every group
 *   --image    default: POSTGRES_IMAGE, else the local build (aza-pg:pg18)
 *   --shuffle  random suite order; prints the seed so a failing order can be replayed
 */

import { mkdtempDisposable } from "node:fs/promises";
import { availableParallelism, loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import {
  ensureImageAvailable,
  sweepOrphanedTestResources,
  sweepTestScope,
  TEST_SCOPE_ENV,
  TEST_SCOPE_SWEEP_MS,
} from "./utils/docker";
import { DEFAULT_TEST_IMAGE } from "./test/image-resolver";
import { staleImageReason } from "./nix/image-inputs";
import { MANIFEST_METADATA } from "./extensions/manifest-data";

export const GROUPS = ["extensions", "security", "stacks", "features", "regression"] as const;
export type Group = (typeof GROUPS)[number];

export interface Suite {
  /** Repository-relative path of the suite's entry file. */
  path: string;
  group: Group;
  args?: string[];
  importsImages?: boolean;
}

const MAJOR_UPGRADE_SUITE = "scripts/test/test-major-upgrade.ts";

export const SUITES: Suite[] = [
  { path: "scripts/docker/test-image.ts", group: "extensions" },
  { path: "scripts/test/test-timescaledb-tsl.ts", group: "extensions" },
  { path: "scripts/test/test-pg-partman-bgw.ts", group: "extensions" },
  { path: "scripts/test/test-healthcheck-init.ts", group: "features" },
  { path: "scripts/test/test-pgmq-functional.ts", group: "extensions" },
  { path: "scripts/test/test-supautils-functional.ts", group: "extensions" },
  { path: "scripts/test/test-pg-net-functional.ts", group: "extensions" },
  { path: "scripts/test/test-hook-extensions.ts", group: "extensions" },
  { path: "scripts/test/test-pgsodium-key.ts", group: "extensions" },
  { path: "scripts/test/test-security.ts", group: "security" },
  { path: "scripts/test/test-pgbouncer-healthcheck.ts", group: "stacks" },
  { path: "scripts/test/test-pgbouncer-failures.ts", group: "stacks" },
  { path: "scripts/test/test-replica-stack.ts", group: "stacks" },
  { path: "scripts/test/test-single-stack.ts", group: "stacks" },
  { path: "scripts/test/test-auto-config.ts", group: "features" },
  { path: "scripts/test/test-memory-fit.ts", group: "features" },
  { path: "scripts/test/test-backup-restore.ts", group: "features" },
  { path: "scripts/test/test-negative-scenarios.ts", group: "features" },
  { path: "scripts/test/test-load-test-image.ts", group: "features", importsImages: true },
  { path: "scripts/test/test-data-dir-lock.ts", group: "features" },
  { path: MAJOR_UPGRADE_SUITE, group: "features" },
  { path: "scripts/test/test-pg-cron-postgres-db.ts", group: "features" },
  { path: "scripts/test/test-pgflow.ts", group: "features" },
  { path: "scripts/test/test-pgflow-upgrade.ts", group: "features" },
  // Extension SQL against expected output, and extension interactions, each also in regression mode, which starts the
  // server with the optional preload libraries added to the default ones.
  { path: "scripts/test/test-extension-regression.ts", group: "regression" },
  { path: "scripts/test/test-extension-interactions.ts", group: "regression" },
  {
    path: "scripts/test/test-extension-regression.ts",
    group: "regression",
    args: ["--mode=regression"],
  },
  {
    path: "scripts/test/test-extension-interactions.ts",
    group: "regression",
    args: ["--mode=regression"],
  },
];

const LOCAL_RUN = Bun.env.CI !== "true";
const ciJobMinutes = Number(Bun.env.TEST_JOB_TIMEOUT_MINUTES);
// Leave the hosted job time to set up, report a hung suite and sweep its resources.
const SUITE_TIMEOUT_MS =
  (!LOCAL_RUN && Number.isFinite(ciJobMinutes) ? Math.max(3, ciJobMinutes - 2) : 3) * 60_000;
// Wall-clock ceilings for one whole run (a lane): over the warning it needs work; over the error it fails, because a
// lane that slow stops being run on every change.
const LANE_WARN_MS = 4 * 60_000;
const LANE_ERROR_MS = 5 * 60_000;
// Log lines kept per container of a failed suite: the error and the startup lines before it, bounded so a
// crash-looping container cannot flood the log.
const FAILURE_LOG_LINES = 100;
// Bounds each docker call that collects those logs, so a wedged daemon cannot hold the run.
const FAILURE_LOG_TIMEOUT_MS = 15_000;
const ROOT = join(import.meta.dir, "..");

interface Outcome {
  suite: Suite;
  passed: boolean;
}

/** mulberry32: a seeded PRNG, so a shuffled order can be replayed from its printed seed. */
function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(items: T[], seed: number): T[] {
  const random = seededRandom(seed);
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

function parseArgs(argv: string[]): {
  groups: Group[];
  paths: string[];
  image: string;
  seed: number | null;
} {
  let groups: string[] = [...GROUPS];
  const paths: string[] = [];
  let image = Bun.env.POSTGRES_IMAGE || DEFAULT_TEST_IMAGE;
  let seed: number | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const [flag, inline] = arg.includes("=")
      ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)]
      : [arg, undefined];
    const value = () => {
      const v = inline ?? argv[++i];
      if (!v) throw new Error(`${flag} needs a value`);
      return v;
    };
    if (flag === "--group") groups = value().split(",");
    else if (flag === "--image") image = value();
    else if (flag === "--shuffle")
      seed = inline === undefined ? Math.floor(Math.random() * 2 ** 31) : Number(inline);
    else if (!arg.startsWith("-")) paths.push(arg.replace(/^\.\//, ""));
    else
      throw new Error(
        `unknown argument ${arg}; usage: bun scripts/test-all.ts [SUITE…] [--group G[,G…]] [--image REF] [--shuffle[=SEED]]`
      );
  }
  const unregistered = paths.filter((p) => !SUITES.some((s) => s.path === p));
  if (unregistered.length > 0)
    throw new Error(
      `not a registered suite: ${unregistered.join(", ")}; suites: ${SUITES.map((s) => s.path).join(", ")}`
    );
  const unknown = groups.filter((g) => !(GROUPS as readonly string[]).includes(g));
  if (unknown.length > 0)
    throw new Error(`unknown group ${unknown.join(", ")}; groups: ${GROUPS.join(", ")}`);
  if (seed !== null && !Number.isInteger(seed))
    throw new Error("--shuffle=SEED needs an integer seed");
  return { groups: groups as Group[], paths, image, seed };
}

/**
 * The last FAILURE_LOG_LINES of every container in `scope`, stdout and stderr interleaved as docker wrote them. Read
 * for a failed suite before the sweep deletes its containers: afterwards nothing can show why a server died.
 */
async function scopeLogs(scope: RegExp, drainBy: number): Promise<string> {
  const capture = async (cmd: string[]) => {
    const remaining = Math.min(FAILURE_LOG_TIMEOUT_MS, Math.ceil(drainBy - performance.now()));
    if (remaining <= 0) return "";
    const proc = Bun.spawn(cmd, {
      stdout: "pipe",
      stderr: "ignore",
      timeout: remaining,
      killSignal: "SIGKILL",
    });
    const [out] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    return out;
  };
  const names = (await capture(["docker", "ps", "-a", "--format", "{{.Names}}"]))
    .split("\n")
    .filter((name) => scope.test(name));
  const logs = await Promise.all(
    names.map(async (name) => {
      // `2>&1` inside the shell keeps docker's stderr (PostgreSQL's log) in order with its stdout.
      const text = await capture([
        "sh",
        "-c",
        'exec docker logs --tail "$1" "$2" 2>&1',
        "sh",
        String(FAILURE_LOG_LINES),
        name,
      ]);
      return `──── docker logs --tail ${FAILURE_LOG_LINES} ${name}\n${text}`;
    })
  );
  return logs.join("");
}

/** Runs one suite; a runner error (unreadable file, failed spawn) is that suite's failure, never the whole run's. */
async function runSuite(
  suite: Suite,
  image: string,
  scope: string,
  stopWorkBy: number,
  drainBy: number
): Promise<Outcome> {
  const started = performance.now();
  try {
    return await runSuiteUnguarded(suite, image, scope, started, stopWorkBy, drainBy);
  } catch (err) {
    console.log(
      `\n━━━━ ❌ FAIL ${suite.path} [${suite.group}]: runner error: ${err instanceof Error ? err.message : String(err)} ━━━━`
    );
    return { suite, passed: false };
  }
}

async function runSuiteUnguarded(
  suite: Suite,
  image: string,
  scope: string,
  started: number,
  stopWorkBy: number,
  drainBy: number
): Promise<Outcome> {
  // A file written for bun's test runner registers nothing when run as a script, so how it runs follows its imports.
  const usesTestRunner = (await Bun.file(join(ROOT, suite.path)).text()).includes(
    'from "bun:test"'
  );
  // SIGKILL skips the child's finally blocks. Keep its temporary keys, Compose
  // files and archives under a parent-owned directory through the Docker sweep.
  await using scratch = await mkdtempDisposable(join(tmpdir(), `aza-pg-${scope}-`));
  if (interrupted || performance.now() >= stopWorkBy)
    throw new Error("test lane stopped before starting this suite");
  const command = usesTestRunner
    ? ["bun", "test", `./${suite.path}`, "--timeout", String(SUITE_TIMEOUT_MS)]
    : ["bun", suite.path, ...(suite.args ?? [])];
  // detached: the suite leads its own process group, so one kill also stops the docker/compose clients it started;
  // killing only the suite left `docker compose up` running, creating containers after the suite's teardown.
  const proc = Bun.spawn(command, {
    cwd: ROOT,
    env: { ...Bun.env, TMPDIR: scratch.path, POSTGRES_IMAGE: image, [TEST_SCOPE_ENV]: scope },
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  live.add(proc.pid);
  const laneRemaining = Math.ceil(stopWorkBy - performance.now());
  let timedOut = false;
  const timer = setTimeout(
    () => {
      timedOut = true;
      killGroup(proc.pid);
    },
    Math.max(1, Math.min(SUITE_TIMEOUT_MS, laneRemaining))
  );
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  live.delete(proc.pid);
  // The suite's own time: the sweep below can take up to its deadline and must not make a suite look slow or hung.
  const ms = Math.round(performance.now() - started);
  const scopePattern = new RegExp(`-${scope}-`);
  const logs = code === 0 ? "" : await scopeLogs(scopePattern, drainBy);
  // A killed suite never ran its teardown; one that passed and still left something behind has a cleanup defect.
  const { found, remaining: leftovers } = await sweepTestScope(scopePattern, {
    images: !!suite.importsImages,
    deadlineMs: Math.max(1, Math.min(TEST_SCOPE_SWEEP_MS, drainBy - performance.now())),
  });
  // `remaining` also holds listings that failed until the deadline: an unread scope is not a clean one.
  const passed = !timedOut && code === 0 && found.length === 0 && leftovers.length === 0;
  const name = [suite.path, ...(suite.args ?? [])].join(" ");
  // Host load helps distinguish a stuck suite from contention when a deadline expires.
  let timeoutNote = "";
  if (timedOut) {
    const cpus = availableParallelism();
    const load = loadavg()[0] ?? 0;
    const limit = laneRemaining <= SUITE_TIMEOUT_MS ? "lane deadline" : "suite timeout";
    timeoutNote = `, killed at ${limit}; host load ${load.toFixed(1)} on ${cpus} CPUs${load > cpus ? ": rerun with the host idle before suspecting the image" : ""}`;
  }
  const verdict = passed ? "✅ PASS" : `❌ FAIL (exit ${code}${timeoutNote})`;
  const leftNote =
    (found.length === 0
      ? ""
      : `\n${code === 0 ? "❌ Passed but left" : "Left behind"}: ${found.join(", ")}\n`) +
    (leftovers.length === 0 ? "" : `❌ Could not remove: ${leftovers.join(", ")}\n`);
  console.log(
    `\n━━━━ ${verdict} ${name} [${suite.group}] ${(ms / 1000).toFixed(1)}s ━━━━\n${out}${err}${logs}${leftNote}`
  );
  return { suite, passed };
}

/** Process-group leaders of the suites still running. */
const live = new Set<number>();
let interrupted = false;

function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // The group already exited.
  }
}

/**
 * Suites run in their own process groups, so the terminal's Ctrl-C no longer reaches them. Killing them here is
 * enough: each runSuite then sweeps its own scope, and the workers start nothing new.
 */
function stopAllOnSignal(): void {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      interrupted = true;
      for (const pid of live) killGroup(pid);
    });
  }
}

async function main(): Promise<void> {
  const { groups, paths, image, seed } = parseArgs(Bun.argv.slice(2));
  let queue = SUITES.filter(
    (s) => groups.includes(s.group) && (paths.length === 0 || paths.includes(s.path))
  );
  if (seed !== null) {
    queue = shuffle(queue, seed);
    console.log(`Shuffle seed: ${seed} (replay with --shuffle=${seed})`);
  }
  // Suites' containers run on the Docker daemon's CPUs (a VM's on Docker Desktop), not this host's, and each suite
  // keeps about two of them busy (a server and its clients). One worker per host CPU oversubscribed them: suites ran
  // 10-20x slower than alone (single-stack 16 s alone, killed at the suite timeout inside the run).
  const info = Bun.spawnSync(["docker", "info", "--format", "{{.NCPU}}"], { stderr: "ignore" });
  const dockerCpus = Number(info.stdout.toString().trim()) || availableParallelism();
  const workers = Math.min(Math.max(1, Math.floor(dockerCpus / 2)), queue.length);
  console.log(
    `Image ${image}; groups ${groups.join(", ")}; ${queue.length} suites, ${workers} at a time`
  );
  await ensureImageAvailable(image);
  const stale = await staleImageReason(image);
  if (stale !== null) {
    console.error(stale);
    process.exit(1);
  }
  if (
    image === DEFAULT_TEST_IMAGE &&
    !MANIFEST_METADATA.shipMajorUpgrade &&
    queue.some((suite) => suite.path === MAJOR_UPGRADE_SUITE)
  ) {
    const variant = `${image}-major-upgrade`;
    const exists =
      Bun.spawnSync(["docker", "image", "inspect", variant], {
        stdout: "ignore",
        stderr: "ignore",
      }).exitCode === 0;
    if (!exists || (await staleImageReason(variant)) !== null) {
      const build = Bun.spawn(
        ["bun", "scripts/nix/build-image.ts", "--major-upgrade", "--tag", variant],
        {
          cwd: ROOT,
          stdout: "inherit",
          stderr: "inherit",
        }
      );
      if ((await build.exited) !== 0) process.exit(1);
    }
  }
  const started = performance.now();
  const finishBy = LOCAL_RUN ? started + LANE_ERROR_MS : Infinity;
  // Keep the final sweep's full window for resources Docker may create after a killed client exits.
  const drainBy = finishBy - TEST_SCOPE_SWEEP_MS;
  const stopWorkBy = drainBy - FAILURE_LOG_TIMEOUT_MS;
  const orphans = await sweepOrphanedTestResources();
  if (orphans.found.length > 0)
    console.log(`Removed what killed earlier test runs left: ${orphans.found.join(", ")}`);
  if (orphans.remaining.length > 0)
    console.log(`⚠️  Could not remove earlier runs' leftovers: ${orphans.remaining.join(", ")}`);
  const outcomes: Outcome[] = [];
  // Scope tokens are unique on this host while this run lives: this process's pid plus the suite's position. Base36
  // keeps container names within a DNS label (see scopedName in utils/docker.ts).
  const runToken = `t${process.pid.toString(36)}x`;
  const pending = queue.map((suite, i) => ({ suite, scope: `${runToken}${i}` }));
  stopAllOnSignal();
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (!interrupted && performance.now() < stopWorkBy) {
        const next = pending.shift();
        if (!next) return;
        outcomes.push(await runSuite(next.suite, image, next.scope, stopWorkBy, drainBy));
      }
    })
  );
  // A killed client's create can land after its suite's sweep found the scope empty; one more sweep of the whole run,
  // once every suite has finished, catches those. `\d+-` stops one run's token matching a longer pid's.
  const late = await sweepTestScope(new RegExp(`-${runToken}\\d+-`), {
    images: queue.some((suite) => suite.importsImages),
    deadlineMs: Math.max(1, Math.min(TEST_SCOPE_SWEEP_MS, finishBy - performance.now())),
  });

  const failed = outcomes.filter((o) => !o.passed);
  console.log("\n━━━━ Summary ━━━━");
  if (pending.length > 0) {
    console.log(
      `❌ ${pending.length} suite(s) not started before ${interrupted ? "interruption" : "the lane deadline"}: ${pending.map(({ suite }) => suite.path).join(", ")}`
    );
  }
  for (const o of failed) console.log(`❌ ${o.suite.path} [${o.suite.group}]`);
  if (late.found.length > 0)
    console.log(`❌ Appeared after their suite's sweep: ${late.found.join(", ")}`);
  if (late.remaining.length > 0) console.log(`❌ Could not remove: ${late.remaining.join(", ")}`);
  const wallMs = performance.now() - started;
  const tooSlow = LOCAL_RUN && wallMs > LANE_ERROR_MS;
  if (tooSlow)
    console.log(
      `❌ Lane took ${(wallMs / 1000).toFixed(1)}s, over its ${LANE_ERROR_MS / 60_000} min error ceiling. See the suite durations above.`
    );
  else if (LOCAL_RUN && wallMs > LANE_WARN_MS)
    console.log(
      `⚠️  Lane took ${(wallMs / 1000).toFixed(1)}s, over its ${LANE_WARN_MS / 60_000} min warning ceiling (fails over ${LANE_ERROR_MS / 60_000} min)`
    );
  console.log(
    `Passed: ${outcomes.length - failed.length}  Failed: ${failed.length}  Wall: ${(wallMs / 1000).toFixed(1)}s` +
      (seed !== null ? `  Seed: ${seed}` : "")
  );
  const clean =
    pending.length === 0 &&
    failed.length === 0 &&
    late.found.length === 0 &&
    late.remaining.length === 0 &&
    !tooSlow;
  process.exit(interrupted ? 130 : clean && outcomes.length > 0 ? 0 : 1);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`❌ ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
