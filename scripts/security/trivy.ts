#!/usr/bin/env bun
/**
 * The one way this repo runs Trivy: `bun scripts/security/trivy.ts <image> [--gate] [trivy image flags…]`, exit code
 * Trivy's.
 *
 * Why one entry point: the release gate (publish.yml), its diagnostics and `security:scan` must run the same scanner
 * build against the same rules, or a release blocks on findings the local check never showed (or the reverse).
 * publish.yml once ran trivy-action, which installs Trivy from GitHub release binaries at its own default version
 * (v0.70.0 while ours was 0.76.2), and release binaries are what an attacker deleted in the 2026-03-01 compromise.
 * Trivy is flake.nix's `trivy` output: built from source pinned by flake.lock, so it can neither vanish nor change
 * under us, and it carries no distro (upstream's image bundled Alpine git with fixable HIGH CVEs).
 *
 * The DB cache is the repo's .trivy-cache (one DB, replaced in place; publish.yml caches the same path).
 * A target already in the local Docker daemon (a local build, or a private image the caller pulled with its own
 * registry login) is read from the daemon, so the scanner never holds registry credentials; the Nix container gets
 * the daemon socket only then. Anything else Trivy fetches from its registry anonymously.
 * Trivy runs from the repo root (scripts/nix/tools.ts), so a relative `--output` lands there.
 */
import { nixSystem, spawnNix } from "../nix/nix";
import { runTool } from "../nix/tools";
import { getErrorMessage } from "../utils/errors";

/**
 * The release gate blocks CRITICAL/HIGH secrets and vulnerabilities with a fix.
 * Unfixed vulnerabilities are diagnostic evidence, and fixable MEDIUM vulnerabilities belong in update reports.
 */
// Trivy itself exits 1 on fatal errors. Reserve a different code for completed scans with findings.
const FINDINGS_EXIT = 10;
const BLOCKING_SEVERITIES = "CRITICAL,HIGH";
const FIXABLE_FLAGS = ["--quiet", "--ignore-unfixed"];
export const trivyGateStatus = (code: number): 0 | 1 | 2 =>
  code === 0 ? 0 : code === FINDINGS_EXIT ? 1 : 2;

export const GATE_FLAGS = [
  ...FIXABLE_FLAGS,
  "--severity",
  BLOCKING_SEVERITIES,
  "--exit-code",
  String(FINDINGS_EXIT),
];

// A Nix `*-source` store path is an unpacked source tree (nixos/nix carries all of nixpkgs): its Cargo.lock and
// package-lock files describe software that is not installed, and once made the nix image fail with 135 findings.
const COMMON = ["--cache-dir", ".trivy-cache", "--skip-dirs", "nix/store/*-source"];

type Stdio = "inherit" | "pipe";

function imageSource(image: string) {
  const local =
    Bun.spawnSync(["docker", "image", "inspect", "--", image], {
      stdout: "ignore",
      stderr: "ignore",
    }).exitCode === 0;
  return {
    args: ["image", ...(local ? ["--image-src", "docker"] : []), ...COMMON],
    dockerArgs: local ? ["-v", "/var/run/docker.sock:/var/run/docker.sock"] : [],
  };
}

/** Scans `image`; `flags` are Trivy `image` flags. */
export function scanImage(image: string, flags: string[], stdio: Stdio = "inherit") {
  const { args, dockerArgs } = imageSource(image);
  return runTool("trivy", [...args, ...flags, image], {
    dockerArgs,
    stdout: stdio,
    stderr: stdio,
  });
}

// Run both renderers inside the scanner's Nix shell. The temporary report is shared evidence for the
// table verdict and SARIF, so they cannot disagree because the database changed between scans.
const SCAN_FOR_PUBLISH = [
  "set -eu",
  "severity=$1 findings=$2 image=$3; shift 3",
  "report=$(mktemp)",
  'trap \'rm -f "$report" "$report.sarif"\' EXIT',
  'trivy "$@" --format json --output "$report" "$image"',
  'trivy convert --quiet --format sarif --output "$report.sarif" "$report" && cat "$report.sarif" ||',
  '  echo "Trivy scan completed but could not render SARIF" >&2',
  // convert uses --scanners for the summary table only. The image scan still uses Trivy's configuration.
  'trivy convert --quiet --scanners vuln,secret --severity "$severity" --exit-code "$findings" "$report" >&2',
].join("\n");

async function scanForPublish(image: string, sarif: string) {
  const { args, dockerArgs } = imageSource(image);
  const proc = spawnNix(
    [
      "nix",
      "shell",
      `.#packages.${nixSystem}.trivy`,
      "--command",
      "sh",
      "-c",
      SCAN_FOR_PUBLISH,
      "sh",
      BLOCKING_SEVERITIES,
      String(FINDINGS_EXIT),
      image,
      ...args,
      ...FIXABLE_FLAGS,
    ],
    { dockerArgs: [...dockerArgs, "--tmpfs", "/tmp"], stdout: "pipe" }
  );
  const [report, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  // The host writes SARIF even when Trivy runs in Docker and cannot see the caller's output directory.
  if (report) {
    try {
      await Bun.write(sarif, report);
    } catch (error) {
      console.error(`Could not write Trivy SARIF to ${sarif}: ${getErrorMessage(error)}`);
    }
  }
  return trivyGateStatus(code);
}

// Copies the closure into one directory: Trivy scans a single root, and skipping everything else in a shared store
// is not expressible. Hard links would be cheaper but fail across filesystems (the native store vs /tmp). Store paths
// never contain spaces, so ROOTS splits safely; the flags arrive as "$@". The copies keep the store's read-only
// modes, so a non-root user (a native host) could not delete them without the chmod.
const SCAN_CLOSURE =
  'set -eu; d=$(mktemp -d); trap \'chmod -R u+w "$d"; rm -rf "$d"\' EXIT; cp -a $(nix-store -qR $ROOTS) "$d"; trivy rootfs --cache-dir .trivy-cache "$@" "$d"';

/** Exit code and output of a process spawned with stdout and stderr piped. */
export async function collect(proc: Bun.Subprocess) {
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout as ReadableStream).text(),
    new Response(proc.stderr as ReadableStream).text(),
    proc.exited,
  ]);
  return { code, out, err };
}

/**
 * Scans the runtime closures of `outputs` (flake outputs of `flake`, e.g. the checkers) with the gate flags, for
 * language packages: Go binaries' modules and Python distributions. Their C libraries are vulnix's (vulnix-gate.ts),
 * which Trivy cannot see in a Nix store. Returns 0 for clean, 1 for findings, or 2 for failure.
 */
export async function scanClosure(
  flake: string,
  outputs: string[]
): Promise<{ code: number; output: string }> {
  const installables = outputs.map((o) => `${flake}#packages.${nixSystem}.${o}`);
  const built = await collect(
    spawnNix(["nix", "build", "--no-link", "--print-out-paths", ...installables], {
      stdout: "pipe",
      stderr: "pipe",
    })
  );
  if (built.code !== 0) return { code: 2, output: `nix build failed:\n${built.err}` };
  const roots = built.out.trim().split("\n").join(" ");
  const scan = await collect(
    spawnNix(
      [
        "nix",
        "shell",
        // This checkout's scanner, whatever revision FLAKE is.
        `.#packages.${nixSystem}.trivy`,
        "--command",
        "env",
        `ROOTS=${roots}`,
        "sh",
        "-c",
        SCAN_CLOSURE,
        "sh",
        ...GATE_FLAGS,
      ],
      { stdout: "pipe", stderr: "pipe" }
    )
  );
  return { code: trivyGateStatus(scan.code), output: scan.out + scan.err };
}

if (import.meta.main) {
  const [image, ...flags] = Bun.argv.slice(2);
  if (image === undefined || image.startsWith("-")) {
    console.error(
      "usage: bun scripts/security/trivy.ts <image> [--publish-sarif <file> | [--gate] [trivy image flags…]]"
    );
    process.exit(2);
  }
  if (flags[0] === "--publish-sarif") {
    const sarif = flags[1];
    if (!sarif || flags.length !== 2) {
      console.error("usage: bun scripts/security/trivy.ts <image> --publish-sarif <file>");
      process.exit(2);
    }
    process.exit(await scanForPublish(image, sarif));
  }
  const expanded = flags.flatMap((f) => (f === "--gate" ? GATE_FLAGS : [f]));
  const code = await scanImage(image, expanded).exited;
  process.exit(flags.includes("--gate") ? trivyGateStatus(code) : code);
}
