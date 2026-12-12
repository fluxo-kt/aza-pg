/**
 * Docker utility functions for test scripts
 *
 * This module provides both boolean-returning and exception-throwing variants:
 * - Boolean variants: Useful for conditional logic, return true/false
 * - Throwing variants: Useful for prerequisite checks, throw descriptive errors
 */
import { getErrorMessage } from "./errors";

import { spawn } from "bun";
import { error, info, success } from "./logger";

/**
 * Check if Docker daemon is running
 * @returns true if Docker daemon is accessible, false otherwise
 */
export async function isDockerDaemonRunning(): Promise<boolean> {
  try {
    const proc = spawn(["docker", "info"], {
      stdout: "ignore",
      stderr: "ignore",
    });
    const exitCode = await proc.exited;
    return exitCode === 0;
  } catch {
    return false;
  }
}

/**
 * Check if Docker daemon is running (throws on failure)
 * @throws Error if Docker daemon is not running
 */
export async function checkDockerDaemon(): Promise<void> {
  const isRunning = await isDockerDaemonRunning();
  if (!isRunning) {
    throw new Error("Docker daemon is not running");
  }
}

/**
 * Check if a command exists in PATH
 * @param cmd - Command name to check
 * @returns true if command exists, false otherwise
 */
export async function hasCommand(cmd: string): Promise<boolean> {
  if (!cmd || cmd.trim() === "") {
    return false;
  }

  try {
    const proc = spawn(["which", cmd], {
      stdout: "ignore",
      stderr: "ignore",
    });
    const exitCode = await proc.exited;
    return exitCode === 0;
  } catch {
    return false;
  }
}

/**
 * Check if a command exists in PATH (throws on failure)
 * @param cmd - Command name to check
 * @throws Error if command name is empty or command not found
 */
export async function checkCommand(cmd: string): Promise<void> {
  if (!cmd || cmd.trim() === "") {
    throw new Error("checkCommand: command name is required");
  }

  const exists = await hasCommand(cmd);
  if (!exists) {
    throw new Error(`Required command not found: ${cmd}`);
  }
}

/**
 * Remove a Docker container by name
 * Suppresses errors if the container doesn't exist
 * @param containerName - Name of the container to remove
 * @throws Error if container name is empty
 */
export async function dockerCleanup(containerName: string): Promise<void> {
  if (!containerName || containerName.trim() === "") {
    throw new Error("dockerCleanup: container name is required");
  }

  try {
    // `-v` removes the container's ANONYMOUS volumes (never named ones). Test containers run the
    // image without an explicit `-v`, so PG18's anonymous `/var/lib/postgresql` PGDATA volume would
    // otherwise be orphaned on every teardown — the source of large dangling-volume accumulation.
    const proc = spawn(["docker", "rm", "-f", "-v", containerName], {
      stdout: "ignore",
      stderr: "ignore",
    });
    await proc.exited;
  } catch {
    // Ignore errors (container might not exist)
  }
}

export async function hasLocalImage(image: string): Promise<boolean> {
  // Inspect resolves digests and IDs as well as tags, just as docker run does.
  try {
    const proc = spawn(["docker", "image", "inspect", "--", image], {
      stdout: "ignore",
      stderr: "ignore",
    });
    return (await proc.exited) === 0;
  } catch {
    return false;
  }
}

/**
 * Ensure Docker image is available locally
 * If the image is not found locally and appears to be a registry image,
 * attempts to pull it automatically.
 *
 * @param imageTag - Docker image tag (e.g., "aza-pg:pg18" or "ghcr.io/org/image:tag")
 * @throws Error if image cannot be found or pulled
 */
export async function ensureImageAvailable(imageTag: string): Promise<void> {
  if (!imageTag || imageTag.trim() === "") {
    throw new Error("ensureImageAvailable: image tag is required");
  }

  if (await hasLocalImage(imageTag)) return;

  // Determine if this is a registry image (not a simple tag or localhost)
  const isRegistryImage = imageTag.includes("/") && !imageTag.startsWith("localhost/");

  if (isRegistryImage) {
    info(`Image not found locally, pulling from registry: ${imageTag}`);
    try {
      const pullProc = spawn(["docker", "pull", imageTag], {
        stdout: "inherit",
        stderr: "inherit",
      });
      const pullExitCode = await pullProc.exited;

      if (pullExitCode === 0) {
        success(`Successfully pulled image: ${imageTag}`);
        return;
      } else {
        error(`Failed to pull image: ${imageTag}`);
        throw new Error(`Docker pull failed with exit code ${pullExitCode}`);
      }
    } catch (pullError) {
      error(`Failed to pull image: ${imageTag}`);
      throw pullError;
    }
  }

  // Local image that doesn't exist
  error(`Docker image not found: ${imageTag}`);
  console.log("   Build it first: bun run build");
  throw new Error(`Image not available: ${imageTag}`);
}

/**
 * Options for waiting for PostgreSQL to be ready
 */
export interface WaitForPostgresOptions {
  /** PostgreSQL host (default: localhost) */
  host?: string;
  /** PostgreSQL port (default: 5432) */
  port?: number;
  /** PostgreSQL user (default: postgres) */
  user?: string;
  /** Timeout in seconds (default: 60) */
  timeout?: number;
  /** Docker container name (if checking from inside container) */
  container?: string;
}

/** `text` joins both streams (docker logs splits the container's across them); `out` is stdout alone. */
async function dockerText(args: string[]): Promise<{ code: number; text: string; out: string }> {
  const proc = spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, text: out + err, out };
}

/**
 * Wait until the container's FINAL PostgreSQL server accepts queries; throws on timeout or if the container stops.
 *
 * Why not pg_isready: on a fresh data directory the official entrypoint first runs a temporary server for the init
 * scripts, and pg_isready succeeds against it moments before it is shut down for the real start — so tests began
 * against a server about to vanish. Readiness is therefore read from the logs of the CURRENT container start
 * (`docker logs --since StartedAt`, so restarts are handled): after "init process complete" (fresh data) or
 * "Skipping initialization" (existing data), the next "ready to accept connections" (a standby says "read-only
 * connections") is the final server; a `SELECT 1` then confirms it. Fixed sleeps only pace the polling; they never decide readiness.
 */
async function waitForContainerPostgres(
  container: string,
  user: string,
  timeoutSeconds: number
): Promise<void> {
  const deadline = Date.now() + timeoutSeconds * 1000;
  const startedAt = (
    await dockerText(["inspect", "-f", "{{.State.StartedAt}}", container])
  ).text.trim();
  let logs = "";
  while (Date.now() < deadline) {
    logs = (await dockerText(["logs", "--since", startedAt, container])).text;
    const marker = Math.max(
      logs.lastIndexOf("PostgreSQL init process complete"),
      logs.lastIndexOf("Skipping initialization")
    );
    if (marker >= 0 && /ready to accept (read-only )?connections/.test(logs.slice(marker))) {
      const probe = await dockerText([
        "exec",
        container,
        "psql",
        "-X",
        "-U",
        user,
        // initdb always creates "postgres"; without -d psql would pick a database named after the user.
        "-d",
        "postgres",
        "-tAc",
        "SELECT 1",
      ]);
      // stdout only: a server warning (e.g. a collation version mismatch after a glibc change) goes to stderr.
      if (probe.code === 0 && probe.out.trim() === "1") {
        success(`PostgreSQL in ${container} is ready`);
        return;
      }
    }
    const running = (
      await dockerText(["inspect", "-f", "{{.State.Running}}", container])
    ).text.trim();
    if (running !== "true") {
      throw new Error(
        `Container ${container} stopped before PostgreSQL was ready. Last log lines:\n${lastLines(logs, 40)}`
      );
    }
    await Bun.sleep(250);
  }
  throw new Error(
    `PostgreSQL in ${container} not ready after ${timeoutSeconds}s. Last log lines:\n${lastLines(logs, 40)}`
  );
}

function lastLines(text: string, count: number): string {
  return text.trimEnd().split("\n").slice(-count).join("\n");
}

/**
 * Wait for PostgreSQL to be ready, and THROW when it does not become ready, so a caller can never proceed against a
 * server that is not there.
 * With `container`: waits for the container's final server (see waitForContainerPostgres).
 * Without `container`: polls pg_isready on host:port.
 *
 * @param options - Configuration options
 * @throws Error on invalid parameters, on timeout, and in container mode on a stopped container
 */
export async function waitForPostgres(options: WaitForPostgresOptions = {}): Promise<void> {
  const host = options.host ?? "localhost";
  const port = options.port ?? 5432;
  const user = options.user ?? "postgres";
  const timeout = options.timeout ?? 60;
  const container = options.container;

  // Validate timeout is a positive integer
  if (!Number.isInteger(timeout) || timeout < 0) {
    throw new Error(`Invalid timeout value: ${timeout} (must be a positive integer)`);
  }

  if (container && container.trim() !== "") {
    await waitForContainerPostgres(container, user, timeout);
    return;
  }

  // Validate port is a number
  if (!Number.isInteger(port)) {
    throw new Error(`Invalid port value: ${port} (must be a number between 1-65535)`);
  }

  // Validate port range
  if (port < 1 || port > 65535) {
    throw new Error(`Port out of range: ${port} (must be between 1-65535)`);
  }

  info(`Waiting for PostgreSQL at ${host}:${port} (user: ${user}, timeout: ${timeout}s)...`);

  const startTime = Date.now();
  const timeoutMs = timeout * 1000;

  while (Date.now() - startTime < timeoutMs) {
    try {
      const proc = spawn(["pg_isready", "-h", host, "-p", String(port), "-U", user], {
        stdout: "ignore",
        stderr: "ignore",
      });
      const exitCode = await proc.exited;
      if (exitCode === 0) {
        success(`PostgreSQL is ready at ${host}:${port}`);
        return;
      }
    } catch {
      // Ignore errors, continue waiting
    }

    await Bun.sleep(2000); // Sleep 2 seconds
  }

  throw new Error(`PostgreSQL at ${host}:${port} not ready after ${timeout} seconds`);
}

/**
 * Run docker command and return stdout + stderr
 * When command fails, stderr is included in output for error diagnosis
 */
export async function dockerRun(args: string[]): Promise<{ success: boolean; output: string }> {
  try {
    const proc = spawn(["docker", ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });

    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const exitCode = await proc.exited;

    // On success, return stdout only
    // On failure, combine stderr (errors) with stdout (if any)
    const output = exitCode === 0 ? stdout.trim() : `${stderr.trim()}\n${stdout.trim()}`.trim();

    return {
      success: exitCode === 0,
      output,
    };
  } catch (err) {
    return {
      success: false,
      output: getErrorMessage(err),
    };
  }
}

/**
 * Run docker command and stream output
 */
export async function dockerRunLive(args: string[]): Promise<number> {
  const proc = spawn(["docker", ...args], {
    stdout: "inherit",
    stderr: "inherit",
  });

  return await proc.exited;
}

/**
 * test-all sets this per suite to a token of [a-z0-9] only (it goes into a regex and into hostnames). Every name below
 * carries it between dashes, so sweepTestScope can find whatever a suite left behind — a suite killed at its
 * timeout never runs its own teardown. Child processes inherit it, so suites that run other suites are covered.
 */
export const TEST_SCOPE_ENV = "AZA_PG_TEST_SCOPE";

// An interrupted import leaves a tagged image. Its other aliases can belong to
// the operator, so identify both the fixture and the specific tags we create.
export const ARCHIVE_FIXTURE = {
  prefix: "aza-pg-archive",
  label: "io.fluxo-kt.aza-pg.test-archive=true",
  tags: ["primary", "migration", "alias"],
} as const;

/**
 * `{prefix}--{pid}-[{scope}-]{stamp}`, numbers in base36: unique per process and call, findable by its test-all
 * scope, and owned by `pid` (testResourceOwnerPid). `--` marks the owner because no prefix or human-chosen name uses it,
 * so the owner is read from any name compose derives (`<root>-<service>-1`, `<root>_<volume>`) without guessing. `stamp` is the time in ms, moved one past the previous call's when calls share a millisecond (cases started
 * together with Promise.all), so it never repeats in a process and never grows the name. Short because suites use
 * container names as hostnames, and Docker's DNS cannot resolve a name longer than one 63-octet DNS label: decimal
 * numbers put the replica suite's primary at 65+ characters, and the replica waited for it forever.
 */
let lastStamp = 0;
function scopedName(prefix: string): string {
  if (!/^aza-pg(-[a-z0-9]+)*$/.test(prefix))
    throw new Error(
      `test name prefix "${prefix}" must be aza-pg followed by -word parts (no "--", which marks the owner)`
    );
  const scope = Bun.env[TEST_SCOPE_ENV];
  lastStamp = Math.max(Date.now(), lastStamp + 1);
  return `${prefix}--${process.pid.toString(36)}-${scope ? `${scope}-` : ""}${lastStamp.toString(36)}`;
}

/**
 * `docker run` memory limit every test server of the image takes: 1 GB without swap, the low end of what
 * PostgreSQL gets on the 2 GB VPS most deployments run on, so suites prove the image there. Without a limit
 * auto-config tunes from the whole Docker VM (shared_buffers 25% of it, 2 GB maintenance_work_mem); a dozen parallel
 * suites tuned that way exhaust the VM, and the kernel kills a backend in whichever suite it picks ("the database
 * system is in recovery mode"). Under a limit an overrun stays in its own container. `--memory-swap` equal to
 * `--memory` turns swap off: `--memory` alone grants as much swap again, hiding an overrun a swapless VPS dies of.
 */
export const TEST_SERVER_MEMORY = ["--memory", "1g", "--memory-swap", "1g"] as const;

/**
 * `docker run` arguments for a test server that never restarts: TEST_SERVER_MEMORY, and PGDATA on tmpfs instead of
 * the anonymous volume the image's `VOLUME` would create. tmpfs vanishes with the container, so nothing can leak or
 * be mistaken for an operator's data, and initdb's fsyncs cost nothing (several times faster to start on Docker
 * Desktop; no measurable change on CI runners). tmpfs pages count against the limit (about 60 MB after initdb).
 * Not for a container that is restarted or whose data outlives it (tmpfs is emptied on every start, so the server
 * re-runs initdb): use TEST_SERVER_MEMORY with a volume.
 */
export const TEST_SERVER = [...TEST_SERVER_MEMORY, "--tmpfs", "/var/lib/postgresql"] as const;

/** Unique container name for test isolation; also the root for volume names derived from it. */
export function generateUniqueContainerName(prefix: string = "aza-pg-test"): string {
  return scopedName(prefix);
}

/** Unique Docker Compose project name for test isolation; compose derives container, volume and network names from it. */
export function generateUniqueProjectName(prefix: string = "aza-pg-test"): string {
  return scopedName(prefix);
}

/** The pid that created a test resource (scopedName), or null for any name no test generated. */
export function testResourceOwnerPid(name: string): number | null {
  const pid = /^aza-pg(?:-[a-z0-9]+)*--([0-9a-z]+)-/.exec(name)?.[1];
  return pid ? parseInt(pid, 36) : null;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to another user.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Removes test containers, volumes, networks and archive tags whose creating process has exited: a suite run on its own and killed
 * (Ctrl-C, crash), or a test-all that was itself killed, never reaches its teardown or test-all's per-suite sweep.
 * A live owner means a run still in progress, perhaps in another worktree, so its resources are left alone; a reused
 * pid only postpones removal to a later sweep. Liveness is checked on this host: with a Docker daemon shared by several
 * machines, another machine's live run would look exited. test-all runs this before its suites; `bun run cleanup` too.
 */
export function sweepOrphanedTestResources(dryRun = false) {
  return sweepTestScope(
    {
      test: (name) => {
        const pid = testResourceOwnerPid(name);
        return pid !== null && !processAlive(pid);
      },
    },
    { dryRun }
  );
}

export const TEST_SCOPE_SWEEP_MS = 30_000;

/**
 * Removes every container, volume, network and marked archive tag whose name `names` accepts (see TEST_SCOPE_ENV); `dryRun` only lists
 * them. Returns every name it
 * found and those still present when it gave up. Containers go first: a volume or network still attached to one
 * cannot be removed.
 *
 * One list-and-remove pass is not enough on a loaded host: `docker rm -f -v` kills a container and then fails to remove
 * it, and a killed `docker run` or `compose up` whose request the daemon had already accepted creates its container
 * after the listing. So passes repeat until a listing comes back empty, bounded by `deadlineMs`; what is left then
 * is returned, never assumed gone. Matching is done here, not by Docker's `name` filter, whose semantics differ
 * between containers, volumes and networks. A listing that fails (daemon unreachable or overloaded) says nothing
 * about what is left, so it is retried like a leftover and reported in `remaining` at the deadline. Every docker call
 * is killed at the deadline, so a hung daemon cannot stall the caller past it.
 */
export async function sweepTestScope(
  names: { test(name: string): boolean },
  { deadlineMs = TEST_SCOPE_SWEEP_MS, dryRun = false, images = true } = {}
): Promise<{ found: string[]; remaining: string[] }> {
  const deadline = performance.now() + deadlineMs;
  const untilDeadline = () => Math.max(1, Math.ceil(deadline - performance.now()));
  // `docker ps` names its field Names; volume and network ls name it Name. A failed listing yields its error text.
  const list = async (cmd: string[], format = "{{.Name}}") => {
    const proc = spawn(["docker", ...cmd, "--format", format], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: untilDeadline(),
      killSignal: "SIGKILL",
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) {
      const why = proc.signalCode
        ? "no answer before the sweep deadline"
        : err.trim() || `exit ${code}`;
      return { names: [], failure: `docker ${cmd.join(" ")}: ${why}` };
    }
    return { names: out.split("\n").filter((name) => names.test(name)), failure: null };
  };
  const remove = async (cmd: string[], targets: string[]) => {
    if (targets.length > 0)
      await spawn(["docker", ...cmd, ...targets], {
        stdout: "ignore",
        stderr: "ignore",
        timeout: untilDeadline(),
        killSignal: "SIGKILL",
      }).exited;
  };
  const found = new Set<string>();
  for (let pass = 0; ; pass++) {
    const listings = await Promise.all([
      list(["ps", "-a"], "{{.Names}}"),
      list(["volume", "ls"]),
      list(["network", "ls"]),
      images
        ? list(
            [
              "image",
              "ls",
              "--filter",
              `label=${ARCHIVE_FIXTURE.label}`,
              ...ARCHIVE_FIXTURE.tags.flatMap((tag) => [
                "--filter",
                `reference=${ARCHIVE_FIXTURE.prefix}--*:${tag}`,
              ]),
            ],
            "{{.Repository}}:{{.Tag}}"
          )
        : { names: [], failure: null },
    ]);
    const [{ names: containers }, { names: volumes }, { names: networks }, { names: tags }] =
      listings;
    const failures = listings.flatMap((l) => (l.failure ? [l.failure] : []));
    const present = [...containers, ...volumes, ...networks, ...tags];
    if (dryRun) return { found: present, remaining: failures };
    if ((present.length === 0 && failures.length === 0) || performance.now() >= deadline)
      return { found: [...found], remaining: [...present, ...failures] };
    for (const name of present) found.add(name);
    // Poll pace only: a removal that just failed under load rarely succeeds at once.
    if (pass > 0) await Bun.sleep(Math.min(1000, untilDeadline()));
    await remove(["rm", "-f", "-v"], containers);
    await Promise.all([
      remove(["volume", "rm", "-f"], volumes),
      remove(["network", "rm"], networks),
      remove(["image", "rm"], tags),
    ]);
  }
}

/**
 * Cleanup Docker container with verification
 * @param containerName - Name of the container to cleanup
 * @returns true if cleanup succeeded or container doesn't exist, false if container still exists
 */
export async function cleanupContainer(containerName: string): Promise<boolean> {
  if (!containerName || containerName.trim() === "") {
    throw new Error("cleanupContainer: container name is required");
  }

  try {
    // Stop and remove container. `-v` drops its anonymous PGDATA volume too (see dockerCleanup);
    // named volumes are unaffected, so this is safe for stacks that rely on persistence.
    const rmProc = spawn(["docker", "rm", "-f", "-v", containerName], {
      stdout: "ignore",
      stderr: "ignore",
    });
    await rmProc.exited;

    // Verify removal
    const checkProc = spawn(
      ["docker", "ps", "-a", "--filter", `name=${containerName}`, "--format", "{{.Names}}"],
      {
        stdout: "pipe",
        stderr: "ignore",
      }
    );
    const stdout = await new Response(checkProc.stdout).text();
    await checkProc.exited;

    const exists = stdout.trim().length > 0;
    if (exists) {
      error(`Warning: Container ${containerName} still exists after cleanup`);
      return false;
    }
    return true;
  } catch {
    // If docker commands fail, assume container doesn't exist
    return true;
  }
}
