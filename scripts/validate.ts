#!/usr/bin/env bun
/**
 * Unified validation script for aza-pg
 * Runs all linting, formatting, and type checking in one command
 *
 * Usage:
 *   bun scripts/validate.ts                       # Fast validation (bun lint, bun fmt, bun check, unit tests)
 *   bun scripts/validate.ts --all                 # Full validation (includes shellcheck, yaml, secret scan)
 *   bun scripts/validate.ts --fix                 # Auto-fix: bun fmt, bun lint --fix, SQL formatting
 *   bun scripts/validate.ts --staged              # Run only on staged files (for pre-commit hooks)
 */

import { error, info, section, success } from "./utils/logger";
import { isDockerDaemonRunning } from "./utils/docker";
import { isScript, stagedChanges } from "./utils/git-files";
import { native } from "./nix/nix";

type ValidationCheck = {
  name: string;
  command: string[];
  description: string;
  nixReady?: () => boolean | Promise<boolean>; // Set on checks whose tool comes from Nix
  // Extended check cheap + safety-critical enough to ALSO run in default (fast) mode. Such a check
  // costs milliseconds and needs no Docker, so gating it behind --all/CI would let its defect land via
  // `bun run validate` (the documented pre-commit gate) and only fail later.
  fast?: boolean;
  // `--staged` (the pre-commit hook) skips a check whose `affects` no staged path matches: a git hook spends
  // work only on what the commit carries. Unset = the check reads inputs nobody has declared yet, so it runs.
  affects?: (path: string) => boolean;
};

// A check reading only files of these kinds, plus its own script (a checker change can change its verdict).
const reads =
  (script: string, ...kinds: RegExp[]) =>
  (path: string): boolean =>
    path === script || kinds.some((kind) => kind.test(path));

const TYPESCRIPT_INPUT = (path: string): boolean =>
  /\.tsx?$/.test(path) ||
  /(^|\/)tsconfig[^/]*\.json$/.test(path) ||
  path === "package.json" ||
  path === "bun.lock";

type ValidationResult = Pick<ValidationCheck, "name" | "description"> & {
  passed: boolean;
  output: string;
  durationMs: number;
};

/** Every check must pass. A tool that is missing or cannot start is a failure too: nothing was checked. */
async function runCheck(check: ValidationCheck): Promise<ValidationResult> {
  const started = performance.now();
  const result = (passed: boolean, output: string): ValidationResult => ({
    name: check.name,
    description: check.description,
    passed,
    output,
    durationMs: performance.now() - started,
  });
  if (check.nixReady && !(await check.nixReady()))
    return result(
      false,
      "Did not run: Docker is unavailable for the local Nix container. Check docker info and rerun.\n"
    );
  const proc = Bun.spawn(check.command, { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return result(exitCode === 0, stdout + stderr);
}

function printResult({ name, description, passed, output }: ValidationResult): void {
  info(`${name}: ${description}`);
  if (output.trim()) process.stdout.write(output.endsWith("\n") ? output : `${output}\n`);
  if (passed) success(`${name} passed\n`);
  else error(`${name} failed\n`);
}

/** Checks run together; output is held back so it never interleaves. */
async function runChecksParallel(checks: ValidationCheck[]): Promise<ValidationResult[]> {
  // The linters write the same SQLite evaluation cache on a fresh flake. Queue only those
  // checks and keep both verdicts even when the first reports a finding.
  let nix: Promise<unknown> = Promise.resolve();
  const results = await Promise.all(
    checks.map((check) => {
      if (!check.nixReady) return runCheck(check);
      const lint = nix.then(() => runCheck(check));
      nix = lint;
      return lint;
    })
  );
  results.forEach(printResult);
  return results;
}

async function runChecksSequential(checks: ValidationCheck[]): Promise<ValidationResult[]> {
  const results: ValidationResult[] = [];
  for (const check of checks) {
    const result = await runCheck(check);
    printResult(result);
    results.push(result);
  }
  return results;
}

/**
 * Main validation function
 */
async function validate(
  mode: "fast" | "all",
  stagedOnly: boolean = false,
  fixMode: boolean = false
): Promise<void> {
  const startTime = Date.now();

  const modeLabel = fixMode ? "FIX" : mode === "fast" ? "FAST" : "FULL";
  // Share one daemon probe only where Nix uses Docker. CI must reach nix.ts's setup-nix
  // diagnostic if native Nix is absent, regardless of the Docker daemon.
  let docker: Promise<boolean> | undefined;
  const nixReady = () => native || Bun.env.CI === "true" || (docker ??= isDockerDaemonRunning());
  const stagedLabel = stagedOnly ? " (STAGED FILES)" : "";
  section(`Validation Mode: ${modeLabel}${stagedLabel}`);

  // Core checks (always run)
  const candidate = stagedOnly ? await stagedChanges() : undefined;
  const files = candidate ? [...candidate.blobs.keys()].map((file) => `./${file}`) : ["."];
  const scripts = candidate ? files.filter(isScript) : files;
  const coreChecks: ValidationCheck[] = [
    {
      name: "Environment File Check",
      command: [
        "sh",
        "-c",
        "! git ls-files | grep -E '(^|/)\\.env(\\.[^/]*)?$' | grep -v '\\.env\\.example$'",
      ],
      description: "Verify no .env files are tracked (only .env.example allowed)",
    },
    {
      name: "Manifest Validation",
      command: ["bun", "scripts/extensions/validate-manifest.ts"],
      description: "Extension manifest validation",
    },
    {
      name: "Generated Files Verification",
      command: ["bun", "scripts/verify-generated.ts"],
      description: "Fail when `bun run generate` would change any generated file",
    },
    {
      name: "PostgreSQL Config Validation",
      command: ["bun", "scripts/config-generator/validate-configs.ts"],
      description: "Shipped postgresql.conf files set nothing the entrypoint auto-tunes",
    },
    {
      name: "Workflow Wiring",
      command: ["bun", "scripts/ci/validate-workflows.ts"],
      description: "Local actions exist and workflows run only Nix tools pinned by flake.lock",
    },
    {
      name: "Script References",
      command: ["bun", "scripts/ci/check-script-references.ts"],
      description: "package.json script targets and documented `bun run <script>` names exist",
    },
    {
      name: "Companion Image Pins",
      command: ["bun", "scripts/validate/companion-image-pins.ts"],
      description: "Every mention of a stack's pgbouncer/exporter image carries the compose pin",
    },
    {
      name: "Image Runtime Contract",
      command: ["bun", "scripts/validate/image-runtime-contract.ts"],
      description:
        "Compose files and documented commands match the PG18 image: data volume, bind IP, integer memory, no pre-18 data path",
    },
    {
      name: "Suite Registry",
      command: ["bun", "scripts/validate/check-suite-registry.ts"],
      description:
        "Every Docker suite is in scripts/test-all.ts SUITES; workflows run suites only by group",
    },
    {
      name: "Subprocess Calls",
      command: ["bun", "scripts/validate/subprocess-calls.ts"],
      description:
        "Container removal passes -v; subprocess env objects spread Bun.env; stdin-fed docker exec passes -i",
    },
    {
      name: "Changelog Coverage",
      command: ["bun", "scripts/validate/changelog-coverage.ts"],
      description:
        "Every component whose pinned commit or patches changed since the newest release is named in [Unreleased]",
    },
    {
      name: "Size Units",
      command: ["bun", "scripts/validate/size-units.ts"],
      description: "Sizes read KB/MB/GB (1024-based), never KiB/MiB/GiB",
    },
    {
      name: "Lint",
      command: ["bun", "run", fixMode ? "lint:ts:fix" : "lint:ts", ...scripts],
      description: fixMode ? "Auto-fixing linting issues" : "JavaScript/TypeScript linting",
      affects: () => scripts.length > 0,
    },
    {
      name: "Format",
      command: [
        "bun",
        "run",
        fixMode ? "fmt:write" : "fmt:check",
        // Staged paths can be files bun fmt has no parser for, or all inside .prettierignore; bun fmt exits 2 on
        // either, which would refuse a commit that has nothing to format.
        ...(candidate ? ["--ignore-unknown", "--no-error-on-unmatched-pattern"] : []),
        ...files,
      ],
      description: fixMode ? "Auto-formatting code" : "Code formatting check",
      affects: () => files.length > 0,
    },
    {
      name: "TypeScript",
      command: ["bun", "run", "typecheck"],
      description: "Type checking (requires full project context)",
      affects: TYPESCRIPT_INPUT,
    },
    {
      name: "SQL Format",
      command: ["bun", "scripts/format-sql.ts", ...(fixMode ? ["--write"] : [])],
      description: "SQL formatting",
      affects: reads("scripts/format-sql.ts", /\.sql$/, /^\.sql-formatter\.json$/, /^bun\.lock$/),
    },
    // Unit tests: no Docker, catch logic bugs before CI.
    // Test files are auto-discovered via glob — no manual registration needed.
    // Docker-dependent integration tests are excluded explicitly below.
    // Skipped in fix mode since fix mode is for auto-formatting, not running tests.
    ...(fixMode
      ? []
      : [
          (() => {
            // All *.test.ts files are safe to run without Docker — Docker-dependent
            // tests use test-*.ts naming (not *.test.ts) and are NOT auto-discovered.
            const testFiles = Array.from(new Bun.Glob("scripts/**/*.test.ts").scanSync("."))
              .map((f) => `./${f}`)
              .sort();
            return {
              name: "Unit Tests",
              // Staged: Bun picks the test files whose import graph reaches a changed path.
              command: stagedOnly
                ? ["bun", "test", "--changed=HEAD", ...testFiles]
                : ["bun", "test", ...testFiles],
              // Fixed data imports also reach tests. Let Bun follow their edges
              // even when a commit changes only a generated file or fixture.
              affects: (path: string) =>
                TYPESCRIPT_INPUT(path) ||
                path === ".tool-versions" ||
                /\.(sh|sql|tsv|ya?ml|json)$/.test(path),
              description: `Unit tests (${testFiles.length} files, auto-discovered via glob)`,
            };
          })(),
        ]),
  ];

  // Extended checks (only in --all mode)
  const extendedChecks: ValidationCheck[] = [
    {
      name: "Documentation Links",
      command: ["bun", "scripts/ci/validate-doc-links.ts"],
      description: "Documentation internal link validation",
      // Static and ~0.1 s: a heading removed from a doc breaks its table of contents, caught before CI
      fast: true,
    },
    {
      name: "ShellCheck",
      // One command in CI and locally: no workflow uploads a shellcheck result file, and plain findings read better in a CI log.
      command: [
        "sh",
        "-c",
        'git ls-files \'*.sh\' | grep -v -E "^(node_modules/|\\.git/|\\.archived/)" | while IFS= read -r file; do [ -f "$file" ] && printf "%s\\n" "$file"; done | xargs -r shellcheck',
      ],
      description: "Shell script linting",
    },
    {
      name: "YAML Lint",
      command: ["bun", "scripts/ci/lint-yaml-tracked.ts"],
      description: "YAML file linting for all tracked YAML files",
      nixReady,
    },
    {
      name: "Workflow Expressions",
      // One definition (flake.nix actionlint, shellcheck on) shared with the CI lint-workflows job.
      command: ["bun", "scripts/ci/lint-workflows.ts"],
      description:
        "GitHub Actions workflow syntax, expressions and run: shell (actionlint + shellcheck)",
      nixReady,
    },
    {
      name: "Secret Scan",
      command: ["bun", "scripts/security/secret-scan.ts"],
      description: "No hard-coded credential in tracked files",
    },
    {
      name: "Bun OSV Ignore Audit",
      command: ["bun", "scripts/security/validate-bun-osv.ts"],
      description:
        "The install-time CVE scanner is configured and every ignore is justified and dated",
      fast: true,
    },
  ];

  // Determine which checks to run
  const checks = (
    mode === "all"
      ? [...coreChecks, ...extendedChecks]
      : // Default (fast) mode still runs the cheap extended checks (fast: true) so the defects
        // they catch are blocked at the pre-commit gate, not just in --all/CI.
        [...coreChecks, ...extendedChecks.filter((c) => c.fast)]
  ).filter((c) => !candidate || !c.affects || candidate.paths.some(c.affects));

  // Checks run concurrently by default: they are independent, and one by one they sum to more than the time
  // budget (--all is dominated by two network lookups that overlap everything else). No check writes the tree
  // (verify-generated regenerates in a temporary copy), so none races bun fmt reading it. --fix stays sequential
  // because every fixer writes. A new check that writes into the tree must go after the Format step or outside the tree.
  const results = fixMode ? await runChecksSequential(checks) : await runChecksParallel(checks);

  // Summary
  const duration = Date.now() - startTime;
  section("Validation Summary");

  const failed = results.filter((result) => !result.passed);
  console.log(`Passed: ${results.length - failed.length}/${results.length}`);
  console.log(`Duration: ${(duration / 1000).toFixed(2)}s`);
  // Per-check wall time, slowest first: the fast lane has a time budget, and the total alone does
  // not say which check broke it.
  for (const result of [...results].sort((a, b) => b.durationMs - a.durationMs)) {
    console.log(`  ${(result.durationMs / 1000).toFixed(2).padStart(6)}s  ${result.name}`);
  }
  console.log("");

  if (failed.length > 0) {
    error(`Failed: ${failed.map((result) => result.name).join(", ")}`);
    process.exitCode = 1; // Not process.exit: it can drop the end of a long report still being written to a pipe
    return;
  }
  success("All checks passed!");
}

if (import.meta.main) {
  // Bun.argv includes the script path, so we skip the first 2 elements like Node.
  const args = Bun.argv.slice(2);
  const argsSet = new Set(args);
  const mode = argsSet.has("--all") ? "all" : "fast";
  const stagedOnly = argsSet.has("--staged");
  const fixMode = argsSet.has("--fix");

  await validate(mode, stagedOnly, fixMode);
}
