#!/usr/bin/env bun
/**
 * Lint all tracked YAML files in the repository.
 *
 * Workflows are linted with a workflow-specific yamllint config where
 * line-length is disabled to avoid noisy false positives for long
 * GitHub Actions expressions and shell snippets.
 */

import path from "node:path";
import { getErrorMessage } from "../utils/errors";
import { workingTreeTrackedFiles } from "../utils/git-files";
import { error, info, section, success } from "../utils/logger";
import { runTool } from "../nix/tools";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const WORKFLOW_PREFIX = ".github/workflows/";
const RELAXED_LINE_LENGTH_FILES = new Set([
  "deployments/phase1-single-vps/prometheus/postgres_exporter_queries.yaml",
]);

async function runYamllint(configPath: string, files: string[]): Promise<void> {
  if (files.length === 0) return;

  // yamllint is flake.nix's output (scripts/nix/tools.ts); it runs from the repo root, so paths stay repo-relative.
  const exitCode = await runTool("yamllint", ["-c", configPath, "--", ...files]).exited;
  if (exitCode !== 0) {
    throw new Error(`yamllint failed with exit code ${exitCode} (config: ${configPath})`);
  }
}

async function main(): Promise<void> {
  section("YAML Lint (Tracked Files)");
  info("Discovering tracked YAML files...");

  const trackedYaml = await workingTreeTrackedFiles(
    ["*.yml", "*.yaml", ":!node_modules/**", ":!.archived/**", ":!.git/**"],
    REPO_ROOT
  );
  if (!trackedYaml.length)
    throw new Error("No tracked YAML files found. Check the Git index and checkout.");

  // One Nix invocation per config, including workflows and long exporter queries in the same batch.
  const strictFiles: string[] = [];
  const relaxed: string[] = [];
  for (const file of trackedYaml) {
    if (file.startsWith(WORKFLOW_PREFIX) || RELAXED_LINE_LENGTH_FILES.has(file)) relaxed.push(file);
    else strictFiles.push(file);
  }
  info(
    `Linting ${trackedYaml.length} tracked YAML files (${strictFiles.length} strict, ${relaxed.length} relaxed-line-length)`
  );

  await runYamllint(".yamllint", strictFiles);
  await runYamllint(".yamllint-workflows", relaxed);

  success("All tracked YAML files passed lint checks");
}

main().catch((err: unknown) => {
  error(`YAML lint failed: ${getErrorMessage(err)}`);
  process.exit(1);
});
