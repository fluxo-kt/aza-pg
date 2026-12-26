#!/usr/bin/env bun
/**
 * Runs one Nix command against the repo flake: `bun scripts/nix/nix.ts <nix args…>` (e.g. `build .#image`).
 *
 * nixCommand is the one place deciding where Nix runs, so local builds and CI share every other line:
 * - natively on a Linux host with nix on PATH, in its own sandbox: every CI job that reaches this file installs Nix
 *   (`.github/actions/setup-nix`), and nixCommand refuses the container under CI=true, naming that step;
 * - otherwise (the Mac has no Linux Nix) in nixos/nix with the repo mounted at /src. One store volume per
 *   architecture keeps built paths between runs; a volume first filled by the other architecture would hide them.
 *   The platform is the host's (an arm64 Mac builds the arm64 image); NIX_PLATFORM=linux/amd64 builds amd64 under
 *   emulation, where the kernel rejects Nix's seccomp filter — hence filter-syscalls = false, which guards only
 *   builds inside this throwaway container.
 *
 * The container builds in Nix's sandbox, as CI and Hydra do (--privileged: Nix needs mount and user namespaces;
 * SYS_ADMIN alone is not enough). Unsandboxed, a build sees the container's /usr/bin/env and the like, so a source
 * relying on them passes here and fails in CI (pgBackRest 2.60's "#!/usr/bin/env python3" build script did), and
 * builds outside /build leave debug-info paths in PostgreSQL's JIT bitcode that its output check rejects.
 * sandbox-fallback = false: Nix otherwise drops the sandbox silently when namespaces are missing.
 */

import path from "node:path";

const FLAGS = "experimental-features = nix-command flakes\nkeep-outputs = true\nwarn-dirty = false";
export const native = process.platform === "linux" && Bun.which("nix") !== null;
export const nixPlatform =
  Bun.env.NIX_PLATFORM ?? (process.arch === "arm64" ? "linux/arm64" : "linux/amd64");
/** The flake's system name for nixPlatform: `.#packages.${nixSystem}.<output>`. */
export const nixSystem = nixPlatform.endsWith("arm64") ? "aarch64-linux" : "x86_64-linux";

// Nix resolves github: inputs through GitHub's API, whose anonymous limit (60 requests an hour per IP) one update
// round's other lookups exhaust; `flake update` then fails with HTTP 403. The container authenticates with
// GITHUB_TOKEN or the local `gh` login. Read once per process: build-image.ts runs several containers.
let githubToken: string | null | undefined;
function readGithubToken(): string | null {
  if (githubToken !== undefined) return githubToken;
  const gh = Bun.env.GITHUB_TOKEN
    ? null
    : Bun.spawnSync(["gh", "auth", "token"], { stderr: "ignore" });
  githubToken =
    Bun.env.GITHUB_TOKEN || (gh?.exitCode === 0 ? gh.stdout.toString().trim() : "") || null;
  return githubToken;
}

/**
 * Environment every nixCommand argv must be spawned with (spawnNix does). The
 * container gets NIX_CONFIG by name (`-e NIX_CONFIG`) so the token never sits in a command line `ps` shows; Bun.spawn
 * passes children the process's startup environment unless `env` is given, so setting Bun.env would not reach it.
 */
function nixEnv(): Record<string, string | undefined> {
  if (native) return Bun.env;
  const token = readGithubToken();
  const auth = token ? `\naccess-tokens = github.com=${token}` : "";
  return {
    ...Bun.env,
    NIX_CONFIG: `filter-syscalls = false\nsandbox = true\nsandbox-fallback = false\n${FLAGS}${auth}`,
  };
}

// CI's Nix: the tag is the nix_version that setup-nix's cachix/install-nix-action pin installs (its install-nix.sh),
// so a local build runs the same Nix. Bump both together.
const NIX_IMAGE =
  "nixos/nix:2.36.1@sha256:c6d705b3a31501522d4492c4c136d785618a593ea0f30a6be1cbf3e5d8e0fc90";
const NIX_VERSION = NIX_IMAGE.match(/:([^@]+)@/)![1];

let emulatedImage: string | undefined;
function builderImage(arch: string): string {
  // Classic Docker binds the index to the first pulled architecture. Give the
  // emulated builder its own immutable reference without maintaining a second pin.
  if (arch === (process.arch === "arm64" ? "arm64" : "amd64")) return NIX_IMAGE;
  if (emulatedImage) return emulatedImage;
  const index = Bun.spawnSync(["docker", "buildx", "imagetools", "inspect", "--raw", NIX_IMAGE], {
    timeout: 30_000,
  });
  if (
    !index.success ||
    !NIX_IMAGE.endsWith(new Bun.CryptoHasher("sha256").update(index.stdout).digest("hex"))
  )
    throw new Error(
      `Cannot verify the pinned Nix builder index for ${nixPlatform}. Check Docker Buildx and registry access.`
    );
  const {
    manifests,
  }: { manifests: { platform: { os: string; architecture: string }; digest: string }[] } =
    JSON.parse(index.stdout.toString());
  const matches = manifests.filter(
    ({ platform }) => platform.os === "linux" && platform.architecture === arch
  );
  const digest = matches[0]?.digest;
  if (matches.length !== 1 || !digest || !/^sha256:[a-f0-9]{64}$/.test(digest))
    throw new Error(`Expected one pinned Linux Nix builder for ${arch}. Inspect ${NIX_IMAGE}.`);
  emulatedImage = `nixos/nix@${digest}`;
  return emulatedImage;
}

/**
 * The store volume carries the Nix version because Docker copies the image's /nix into a named volume only while the
 * volume is empty: a volume filled by an older image keeps that image's Nix on PATH, so bumping NIX_IMAGE alone would
 * leave local Nix behind CI's while the pin claimed otherwise. A new version therefore gets a new volume (one full
 * rebuild per Nix bump), and ensureStore deletes the superseded ones.
 */
function storeVolume(arch: string) {
  return `aza-pg-nix-${arch}-${NIX_VERSION}`;
}

/**
 * True while another container has the store volume mounted. Collecting then breaks that build: Nix keeps a running
 * build's chroot in the store and protects it only from collectors in the same container.
 */
export function storeInUse(): boolean {
  const volume = storeVolume(nixPlatform.replace("linux/", ""));
  const ps = Bun.spawnSync(["docker", "ps", "-q", "--filter", `volume=${volume}`]);
  return ps.exitCode !== 0 || ps.stdout.length > 0;
}

/**
 * argv that runs `command` (a nix invocation, or a store path such as the image's stream script) where the store is.
 * `dockerArgs` reach only the container (e.g. the Docker socket a scanner needs); natively the host already has them.
 */
export function nixCommand(
  command: string[],
  container = `aza-pg-nix-${process.pid}`,
  dockerArgs: string[] = []
): string[] {
  if (native) return ["env", `NIX_CONFIG=${FLAGS}`, ...command];
  // The container exists for hosts that cannot run Linux Nix (a Mac). On a CI runner it starts from an empty store
  // every run (image pull, store copy, tool fetch: 3-4x slower jobs) and met two CI-only failures a Mac never shows
  // (repo ownership, a race between parallel first mounts), so CI must install Nix instead.
  if (Bun.env.CI === "true") {
    console.error(
      `nix.ts: no Nix on this CI runner, so "${command.join(" ")}" would run in a cold nixos/nix container. Add to the job, before this step:\n` +
        `  - uses: ./.github/actions/setup-nix\n    with:\n      restore-store: "false"   # omit when the job builds the image`
    );
    process.exit(2);
  }
  const arch = nixPlatform.replace("linux/", "");
  // The guest charges tmpfs to the same cgroup as compilers. Budget them together:
  // the emulated build peaked at 5.31 GB including scratch (memory.peak, 2026-12-26).
  // Allow that much scratch rounded up and the Mac Nix builder's 8 GB for processes.
  const scratchGB = 6;
  const memory = `${scratchGB + 8}g`;
  return [
    "docker",
    "run",
    "--rm",
    "--init",
    "--privileged",
    "--memory",
    memory,
    "--memory-swap",
    memory,
    "-i",
    "--name",
    container,
    "--platform",
    nixPlatform,
    "-e",
    "NIX_CONFIG",
    "-v",
    `${storeVolume(arch)}:/nix`,
    // Nix 2.35 unpacks and compiles every derivation under /nix/var/nix/builds (build-dir unset), which here is the
    // store volume on the Mac's SSD. Measured: 1 GB of build scratch wrote 3.0 GB to the Docker VM's disk there and
    // 12 MB on this tmpfs, and the build ran faster; Nix runs in this container wrote ~20 GB each. Scratch is deleted
    // when each build ends. Bound it separately so excess scratch fails with ENOSPC before it consumes
    // the compilers' allowance. `exec` because builds run what they compile.
    "--tmpfs",
    `/nix/var/nix/builds:rw,exec,size=${scratchGB}g`,
    // builtins.fetchGit (every source in nix/extensions.nix) caches its clones here, outside the store; without the
    // volume each run re-clones every extension repository before evaluation can finish.
    "-v",
    `aza-pg-nix-${arch}-cache:/root/.cache/nix`,
    // Writable only so `nix flake lock` can write flake.lock; builds write to the store volume.
    "-v",
    `${path.resolve(import.meta.dir, "../..")}:/src`,
    "-w",
    "/src",
    "-v",
    `${path.resolve(import.meta.dir, "container.gitconfig")}:/etc/gitconfig:ro`,
    ...dockerArgs,
    builderImage(arch),
    ...command,
  ];
}

let storeReady = native;

/**
 * Docker fills an empty named volume from the image on first mount, and two containers mounting it at once both copy:
 * the losers fail ("mkdir …/store: file exists", or exit 127 on a half-copied store). Independent commands can start
 * together even when validation queues its linters. Each process first runs one blocking container under a name shared by
 * all processes: Docker gives a name to one container only, which makes it a lock. A process refused the name
 * ("Conflict") tries again until its own run succeeds, which happens only after the holder is gone (`--rm`) and so
 * the volume is filled: Docker copies only into an empty volume. The retry cannot block on the holder instead: during
 * the copy its name is taken while `docker wait` and `inspect` cannot see it yet.
 * An existing store volume skips all this (20 ms instead of a 0.3–0.6 s container per process). That leaves one
 * race: a process starting after another's first-ever fill began, before it ended, sees the volume and mounts it
 * half-copied; it fails once with Docker's error and a rerun succeeds. A "filled" marker would close it at the cost
 * of a third volume that goes stale whenever someone deletes the store.
 */
function ensureStore() {
  const arch = nixPlatform.replace("linux/", "");
  const volume = ["docker", "volume", "inspect", storeVolume(arch)];
  storeReady ||= Bun.spawnSync(volume, { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
  const lock = `aza-pg-nix-${arch}-init`;
  while (!storeReady) {
    const run = Bun.spawnSync(nixCommand(["true"], lock), { stdout: "ignore", stderr: "pipe" });
    storeReady = run.exitCode === 0;
    if (storeReady) return removeSupersededStores(arch);
    const err = run.stderr.toString();
    // Any other failure is the next Nix run's to report; this only orders the first fill.
    if (!err.includes("Conflict")) return void process.stderr.write(err);
    Bun.sleepSync(200);
  }
}

/**
 * Deletes this arch's store volumes left by other Nix versions (and the unversioned name used before), right after the
 * current one is filled: no later run would know their names. A volume still mounted by a running build refuses
 * removal; it is left for the next version's fill rather than breaking that build.
 */
function removeSupersededStores(arch: string) {
  const ls = Bun.spawnSync(
    ["docker", "volume", "ls", "-q", "--filter", `name=^aza-pg-nix-${arch}`],
    {
      stdout: "pipe",
      stderr: "ignore",
    }
  );
  const stale = ls.stdout
    .toString()
    .split("\n")
    // Exact shape only: the fetchGit cache (`-cache`) and the fill lock (`-init`) are not stores.
    .filter((name) => new RegExp(`^aza-pg-nix-${arch}(-\\d+\\.\\d+\\.\\d+)?$`).test(name))
    .filter((name) => name !== storeVolume(arch));
  if (stale.length)
    Bun.spawnSync(["docker", "volume", "rm", ...stale], { stdout: "ignore", stderr: "ignore" });
}

let spawns = 0;

/**
 * Spawns `command` (a nix invocation, or a store path) with the cwd and environment nixCommand needs: the only way
 * scripts start Nix, so none can forget NIX_CONFIG (flakes would be off, the GitHub token missing). Each spawn gets
 * its own container name: one process may run several at once. `dockerArgs` as for nixCommand.
 */
export function spawnNix(
  command: string[],
  options: {
    dockerArgs?: string[];
    stdout?: "inherit" | "pipe" | "ignore";
    stderr?: "inherit" | "pipe" | "ignore";
  } = {}
) {
  ensureStore();
  return Bun.spawn(
    nixCommand(command, `aza-pg-nix-${process.pid}-${spawns++}`, options.dockerArgs),
    {
      cwd: path.resolve(import.meta.dir, "../.."),
      env: nixEnv(),
      stdin: "ignore",
      stdout: options.stdout ?? "inherit",
      stderr: options.stderr ?? "inherit",
    }
  );
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  if (args.length === 0) {
    console.error(
      "Usage: bun scripts/nix/nix.ts <nix-arguments...>   (flake.nix at the repo root)"
    );
    process.exit(64);
  }
  const container = `aza-pg-nix-${process.pid}`;
  ensureStore();
  const proc = Bun.spawn(nixCommand(["nix", ...args], container), {
    cwd: path.resolve(import.meta.dir, "../.."),
    env: nixEnv(),
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  // --rm does not run when the client is killed; remove the container so it stops building.
  const stop = () =>
    Bun.spawn(["docker", "rm", "-f", "-v", container], { stdout: "ignore", stderr: "ignore" });
  if (!native) {
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  }
  process.exitCode = await proc.exited;
}
