#!/usr/bin/env bun

import { type } from "arktype";
import { $ } from "bun";
import { appendFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import workflowConfig from "../../.github/workflow-config.json";
import { error, success, info, warning } from "../utils/logger";
import { getErrorMessage } from "../utils/errors";
import { inspectRetainedVersions } from "./registry-retention";

const testingPackage = `${workflowConfig.organization}/${workflowConfig.testingImageName}`;
const productionPackage = `${workflowConfig.organization}/${workflowConfig.productionImageName}`;

// ============================================================================
// Types
// ============================================================================

interface DeletionOptions {
  dryRun: boolean;
  continueOnError: boolean;
}

// Listing carries no deletion policy, so a caller cannot accidentally combine the two modes.
type CleanupMode =
  | { kind: "list"; pattern: string }
  | (DeletionOptions &
      (
        | { kind: "tags"; tags: string[] }
        | { kind: "older-than"; days: number }
        | { kind: "keep-last"; count: number }
      ));

type CleanupRequest = CleanupMode & { repository: string };

const packageVersion = type({
  id: "number",
  name: "string",
  created_at: "string",
  metadata: { container: { tags: "string[]" } },
});
const packageVersionPages = packageVersion.array().array();
type PackageVersion = typeof packageVersion.infer;

interface TagInfo {
  tag: string;
  createdAt: Date;
  ageDays: number;
}

// ============================================================================
// CLI Argument Parsing
// ============================================================================

function printHelp(): void {
  const help = `
Unified cleanup script for GHCR testing images

Usage:
  bun scripts/release/cleanup-testing-images.ts [OPTIONS]

Selection modes (mutually exclusive):
  --list                Show tags with creation dates (+ untagged count)
  --tags TAG1,TAG2      Delete the versions carrying these tags (name every alias)
  --older-than N        Delete versions older than N days (use literal 0 to delete all)
                        Includes untagged orphans (arch manifests, SBOMs, attestations)
  --keep-last N         Keep N newest tagged versions plus their manifest dependencies

Common options:
  --repository REPO     Target testing package (default: ${testingPackage})
  --pattern PATTERN     Tag pattern for --list mode only (default: *)
  --dry-run             Preview deletions without executing
  --continue-on-error   Continue after individual failures; rate limiting still stops the sweep
  --help                Show this help

Partial cleanup uses Docker Buildx and registry pull access to protect manifest
dependencies and attestations. Run it while no other process writes to the package.

Examples:
  # Delete specific tags (post-promotion cleanup)
  bun scripts/release/cleanup-testing-images.ts --tags testing-abc123

  # Delete ALL versions older than 2 days (includes orphaned untagged)
  bun scripts/release/cleanup-testing-images.ts --older-than 2

  # Delete ALL versions (full cleanup/recovery mode)
  bun scripts/release/cleanup-testing-images.ts --older-than 0

  # Keep 10 newest tagged versions + clean orphaned untagged
  bun scripts/release/cleanup-testing-images.ts --keep-last 10

  # List all tags (shows untagged count too)
  bun scripts/release/cleanup-testing-images.ts --list

Exit codes:
  0 - Success (or dry run/list mode)
  1 - Invalid request, unreadable inventory, rate limiting, or deletion failure without --continue-on-error
`.trim();
  console.log(help);
}

function parseLimit(value: string, option: "--older-than" | "--keep-last"): number {
  const isDays = option === "--older-than";
  const syntax = isDays ? /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i : /^\d+$/;
  const limit = Number(value);
  // An accidental zero selects the whole package. Require that intent to be explicit.
  if (
    !syntax.test(value) ||
    !Number.isFinite(limit) ||
    (!isDays && !Number.isSafeInteger(limit)) ||
    (limit === 0 && value !== "0")
  ) {
    throw new Error(
      `${option} expects ${isDays ? "a positive number of days" : "a positive integer"}. Use 0 to select all versions.`
    );
  }
  return limit;
}

function parseCleanupArgs(): CleanupRequest {
  const { values, tokens } = parseArgs({
    args: Bun.argv.slice(2),
    tokens: true,
    options: {
      help: { type: "boolean", short: "h" },
      list: { type: "boolean" },
      tags: { type: "string" },
      "older-than": { type: "string" },
      "keep-last": { type: "string" },
      repository: { type: "string" },
      pattern: { type: "string" },
      "dry-run": { type: "boolean" },
      "continue-on-error": { type: "boolean" },
    },
  });
  if (values.help) {
    printHelp();
    process.exit(0);
  }

  const supplied = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    if (supplied.has(token.name)) throw new Error(`Specify --${token.name} only once.`);
    supplied.add(token.name);
  }

  const deletion = {
    dryRun: values["dry-run"] ?? false,
    continueOnError: values["continue-on-error"] ?? false,
  };
  const modes: CleanupMode[] = [];
  if (values.list) modes.push({ kind: "list", pattern: values.pattern ?? "*" });
  if (values.tags !== undefined) {
    const tags = values.tags.split(",").map((tag) => tag.trim());
    if (tags.some((tag) => !/^[\w][\w.-]{0,127}$/.test(tag))) {
      throw new Error("--tags expects a comma-separated list of valid, non-empty image tags.");
    }
    modes.push({ kind: "tags", tags, ...deletion });
  }
  if (values["older-than"] !== undefined) {
    modes.push({
      kind: "older-than",
      days: parseLimit(values["older-than"], "--older-than"),
      ...deletion,
    });
  }
  if (values["keep-last"] !== undefined) {
    modes.push({
      kind: "keep-last",
      count: parseLimit(values["keep-last"], "--keep-last"),
      ...deletion,
    });
  }
  const [mode] = modes;
  if (!mode || modes.length !== 1) {
    throw new Error("Choose exactly one mode: --list, --tags, --older-than, or --keep-last.");
  }
  if (values.pattern !== undefined && mode.kind !== "list") {
    throw new Error("--pattern is only available with --list. Use --tags for exact deletion.");
  }

  const repository = values.repository ?? testingPackage;
  if (mode.kind !== "list" && repository.toLowerCase() === productionPackage.toLowerCase()) {
    throw new Error(`Cleanup cannot target the production package. Use ${testingPackage}.`);
  }

  return { repository, ...mode };
}

// ============================================================================
// GitHub API Utilities
// ============================================================================

function parseRepository(repo: string): { org: string; packageName: string } {
  const [org, packageName, ...rest] = repo.split("/");
  const component = /^[a-z\d][a-z\d_.-]*$/i;
  // These names become URL path components. Reject escapes and delimiters that can change the target.
  if (!org || !packageName || rest.length || !component.test(org) || !component.test(packageName)) {
    throw new Error(`Invalid package name: ${repo} (expected owner/package).`);
  }
  return { org, packageName };
}

type PackageResponse = { body: string } | { error: string; rateLimited: boolean };

async function requestPackage(args: string[]): Promise<PackageResponse> {
  // The actual request tests credentials and scope. A separate auth status can succeed with insufficient scope.
  for (let attempt = 0; ; attempt++) {
    const result = await $`gh api --hostname github.com ${args}`.nothrow().quiet();
    if (result.exitCode === 0) return { body: result.stdout.toString() };

    const message = result.stderr.toString().trim() || `gh exited with status ${result.exitCode}`;
    const status = Number(/\(HTTP (\d{3})\)$/.exec(message)?.[1]);
    const rateLimited = status === 429 || (status === 403 && /rate limit/i.test(message));
    const transient =
      (status >= 500 && status < 600) ||
      (Number.isNaN(status) &&
        /connection reset|i\/o timeout|temporary failure|unexpected EOF/i.test(message));
    if (!transient || attempt >= 2) return { error: message, rateLimited };

    // Two short retries fit within the workflow budget. Throttling needs a later invocation.
    warning(`${message}. Retrying GitHub package request.`);
    await Bun.sleep(1000 * 2 ** attempt);
  }
}

async function fetchAllPackageVersions(
  org: string,
  packageName: string
): Promise<PackageVersion[]> {
  const response = await requestPackage([
    "--paginate",
    "--slurp",
    `/orgs/${org}/packages/container/${packageName}/versions?per_page=100`,
  ]);
  if ("error" in response) throw new Error(`Cannot list ${org}/${packageName}: ${response.error}`);

  // Partial or ambiguous inventories can change the keep set and hide aliases.
  const pages = packageVersionPages(JSON.parse(response.body));
  if (pages instanceof type.errors) throw new Error(`Invalid package inventory: ${pages.summary}`);

  const versions = pages.flat();
  const ids = new Set<number>();
  const tags = new Set<string>();
  for (const version of versions) {
    if (
      !Number.isSafeInteger(version.id) ||
      version.id <= 0 ||
      !Number.isFinite(Date.parse(version.created_at))
    ) {
      throw new Error(`Invalid ID or creation date in package inventory: ${version.id}`);
    }
    if (ids.has(version.id))
      throw new Error(`Duplicate package version ${version.id}. Retry against a stable package.`);
    ids.add(version.id);
    for (const tag of version.metadata.container.tags) {
      if (tags.has(tag))
        throw new Error(`Duplicate package tag ${tag}. Retry against a stable package.`);
      tags.add(tag);
    }
  }
  return versions;
}

/**
 * Fetch package versions with retry logic for tag existence verification
 * Handles GitHub API eventual consistency when specific tags are requested
 */
async function fetchPackageVersionsWithTagRetry(
  org: string,
  packageName: string,
  requiredTags: string[],
  maxRetries: number = 3
): Promise<PackageVersion[]> {
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const versions = await fetchAllPackageVersions(org, packageName);

    // Check if all required tags are present
    const foundTags = new Set<string>();
    for (const version of versions) {
      if (version.metadata?.container?.tags) {
        for (const tag of version.metadata.container.tags) {
          foundTags.add(tag);
        }
      }
    }

    const missingTags = requiredTags.filter((tag) => !foundTags.has(tag));

    // All tags found, return immediately
    if (missingTags.length === 0) {
      return versions;
    }

    // Not last attempt - retry after exponential backoff
    if (attempt < maxRetries - 1) {
      const delaySec = 2 ** (attempt + 1);
      warning(
        `Tags not yet visible: ${missingTags.join(", ")} - retrying in ${delaySec}s (attempt ${attempt + 1}/${maxRetries}, API eventual consistency)`
      );
      await Bun.sleep(delaySec * 1000);
    } else {
      // Last attempt - return what we have and let caller handle missing tags
      warning(
        `Tags still not found after ${maxRetries} attempts: ${missingTags.join(", ")} (API eventual consistency delay)`
      );
      return versions;
    }
  }

  // Should never reach here, but TypeScript requires it
  return [];
}

// ============================================================================
// Tag Selection Logic
// ============================================================================

function extractTagsWithMetadata(versions: PackageVersion[], pattern: string): TagInfo[] {
  const glob = new Bun.Glob(pattern);
  const now = Date.now();
  const tags: TagInfo[] = [];

  for (const version of versions) {
    if (!version.metadata?.container?.tags) continue;

    const createdAt = new Date(version.created_at);
    const ageMs = now - createdAt.getTime();
    const ageDays = ageMs / (1000 * 60 * 60 * 24); // Decimal days for precision

    for (const tag of version.metadata.container.tags) {
      if (glob.match(tag)) {
        tags.push({ tag, createdAt, ageDays });
      }
    }
  }

  return tags;
}

function selectVersionsByTag(versions: PackageVersion[], tags: string[]): PackageVersion[] {
  const requested = new Set(tags);
  const missing = new Set(requested);
  const selected: PackageVersion[] = [];

  for (const version of versions) {
    const aliases = version.metadata?.container?.tags ?? [];
    if (!aliases.some((tag) => requested.has(tag))) continue;

    // GHCR deletes the whole version by ID. Authorize every alias before the first deletion.
    if (aliases.some((tag) => !requested.has(tag))) {
      throw new Error(
        `Version ${version.id} is shared by ${aliases.join(", ")}. To delete it, explicitly select all those tags.`
      );
    }
    for (const tag of aliases) missing.delete(tag);
    selected.push(version);
  }

  for (const tag of missing) warning(`Tag not found: ${tag}`);
  return selected;
}

// ============================================================================
// Display Utilities
// ============================================================================

function formatAge(days: number): string {
  if (days < 0.042) return "just now"; // < 1 hour
  if (days < 1) return `${Math.round(days * 24)}h ago`;
  if (days < 7) return `${Math.floor(days)}d ago`;
  if (days < 30) return `${Math.floor(days / 7)}w ago`;
  return `${Math.floor(days / 30)}mo ago`;
}

function printTagList(tags: TagInfo[], untaggedCount: number = 0): void {
  if (tags.length === 0) {
    info("No matching tags found");
    if (untaggedCount > 0) {
      info(
        `Note: ${untaggedCount} untagged version${untaggedCount !== 1 ? "s" : ""} exist (arch manifests, SBOMs, attestations)`
      );
    }
    return;
  }

  // Sort by creation date (newest first)
  const sorted = [...tags].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

  console.log("\nTesting Tags:");
  console.log("=".repeat(90));
  console.log(`${"Tag".padEnd(55)} ${"Created".padEnd(22)} ${"Age".padEnd(10)}`);
  console.log("-".repeat(90));

  for (const t of sorted) {
    const created = t.createdAt.toISOString().replace("T", " ").slice(0, 19);
    console.log(`${t.tag.padEnd(55)} ${created.padEnd(22)} ${formatAge(t.ageDays)}`);
  }

  console.log("-".repeat(90));
  console.log(`Total: ${tags.length} tag${tags.length !== 1 ? "s" : ""}`);
  if (untaggedCount > 0) {
    console.log(
      `Untagged: ${untaggedCount} version${untaggedCount !== 1 ? "s" : ""} (arch manifests, SBOMs, attestations)`
    );
  }
  console.log("=".repeat(90));
}

// ============================================================================
// Version-Based Deletion (handles both tagged and untagged versions)
// ============================================================================

/**
 * Delete a filtered set of package versions (generalized from deleteAllVersions)
 *
 * CRITICAL: Multi-arch builds create orphaned manifests that have no tags:
 * - Arch-specific images (amd64, arm64) are pushed by-digest (untagged)
 * - SBOMs and attestations are stored as separate untagged manifests
 * - When the tagged parent manifest list is deleted, children become orphans
 *
 * This function handles both tagged and untagged versions for proper cleanup.
 */
async function deleteVersions(
  org: string,
  packageName: string,
  versionsToDelete: PackageVersion[],
  inventorySize: number,
  options: DeletionOptions
): Promise<void> {
  // Sort by creation date (oldest first) so if GHCR's "last version protection"
  // kicks in, the NEWEST version is retained (more useful than keeping oldest)
  const sortedVersions = [...versionsToDelete].sort(
    (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
  );

  let successCount = 0;
  let retainedCount = 0;
  let stopped = false;
  const failures: Array<{ name: string; error: string }> = [];

  for (const version of sortedVersions) {
    const identifier = version.metadata?.container?.tags?.join(", ") || version.name;

    if (options.dryRun) {
      info(`[DRY RUN] Would delete: ${identifier} (version ID: ${version.id})`);
      continue;
    }
    const response = await requestPackage([
      "--method",
      "DELETE",
      `/orgs/${org}/packages/container/${packageName}/versions/${version.id}`,
    ]);
    if ("body" in response) {
      success(`Deleted: ${identifier} (version ID: ${version.id})`);
      successCount++;
      continue;
    }
    const errMessage = response.error;

    // The last selected version need not be the last in the package.
    if (inventorySize - successCount === 1 && /last version|5,?000 downloads/i.test(errMessage)) {
      info(`Retained: ${identifier} (${errMessage})`);
      retainedCount++;
      continue;
    }
    error(`Failed to delete ${identifier}: ${errMessage}`);
    if (Bun.env.GITHUB_ACTIONS === "true") {
      console.log(`::error::Failed to delete version ${identifier}: ${errMessage}`);
    }
    failures.push({ name: identifier, error: errMessage });
    if (!options.continueOnError || response.rateLimited) {
      stopped = true;
      break;
    }
  }

  const failureCount = failures.length;
  console.log("");

  if (options.dryRun) {
    success(
      `[DRY RUN] Would delete ${versionsToDelete.length} version${versionsToDelete.length !== 1 ? "s" : ""}`
    );
  } else {
    info(`Deleted ${successCount} version${successCount !== 1 ? "s" : ""}`);
  }
  const unattempted = options.dryRun
    ? 0
    : versionsToDelete.length - successCount - retainedCount - failureCount;
  if (failureCount > 0) {
    error(`Failed to delete ${failureCount} version${failureCount !== 1 ? "s" : ""}:`);
    for (const f of failures) {
      error(`  - ${f.name}: ${f.error}`);
    }
  }

  // Write to GitHub Actions step summary
  const summaryPath = Bun.env.GITHUB_STEP_SUMMARY;
  if (Bun.env.GITHUB_ACTIONS === "true" && summaryPath) {
    const summary: string[] = [];
    summary.push("### 🧹 Cleanup Results\n");
    summary.push(`| Metric | Count |`);
    summary.push(`|--------|-------|`);
    summary.push(`| Versions selected | ${versionsToDelete.length} |`);
    summary.push(`| Versions deleted | ${successCount} |`);
    if (retainedCount > 0) {
      summary.push(`| Retained (GHCR limit) | ${retainedCount} |`);
    }
    summary.push(`| Failed | ${failureCount} |`);
    if (unattempted > 0) summary.push(`| Unattempted | ${unattempted} |`);
    if (options.dryRun) {
      summary.push(`\n**Mode**: Dry run (no actual deletions)`);
    }
    if (failureCount > 0) {
      summary.push(`\n**Failed versions**:`);
      for (const f of failures) {
        summary.push(`- \`${f.name}\`: ${f.error}`);
      }
    }
    summary.push("");

    try {
      await appendFile(summaryPath, summary.join("\n") + "\n");
    } catch {
      // Ignore summary write errors
    }
  }

  if (unattempted > 0) warning(`${unattempted} selected versions were not attempted.`);
  if (stopped) process.exitCode = 1;
}

/**
 * Filter versions by age threshold (handles both tagged and untagged)
 */
function filterVersionsByAge(versions: PackageVersion[], olderThanDays: number): PackageVersion[] {
  const now = Date.now();
  return versions.filter((v) => {
    const createdAt = new Date(v.created_at).getTime();
    const ageDays = (now - createdAt) / (1000 * 60 * 60 * 24);
    return ageDays > olderThanDays;
  });
}

/**
 * Filter versions for --keep-last retention mode
 *
 * Handles 4 distinct scenarios:
 * 1. keepLast=0: Delete ALL versions (tagged + untagged)
 * 2. No tagged versions: All untagged are orphans, delete them all
 * 3. Fewer tags than keepLast: Keep all tagged, delete untagged older than oldest tag
 * 4. Normal case: Delete excess tags + untagged older than oldest KEPT tag
 *
 * This cutoff selects candidates. Manifest references decide which candidates can be removed.
 */
function filterVersionsForKeepLast(versions: PackageVersion[], keepLast: number): PackageVersion[] {
  // Case 1: keepLast=0 means delete everything
  if (keepLast === 0) {
    return versions;
  }

  const taggedVersions = versions.filter((v) => v.metadata?.container?.tags?.length);
  const untaggedVersions = versions.filter((v) => !v.metadata?.container?.tags?.length);

  // Case 2: No tagged versions = all untagged are orphans
  if (taggedVersions.length === 0) {
    return untaggedVersions;
  }

  // Sort tagged versions by creation date (newest first)
  const taggedSorted = [...taggedVersions].sort(
    (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
  );

  // Case 3: Fewer tags than keepLast - keep all tagged, delete old untagged
  if (taggedSorted.length <= keepLast) {
    // Safe: taggedSorted.length >= 1 (Case 2 returned for length=0)
    const oldestTagged = taggedSorted[taggedSorted.length - 1]!;
    const cutoffDate = new Date(oldestTagged.created_at);
    return untaggedVersions.filter((v) => new Date(v.created_at) < cutoffDate);
  }

  // Case 4: Normal - delete excess tags + untagged older than cutoff
  // Safe: taggedSorted.length > keepLast >= 1, so index keepLast-1 is valid
  const oldestKept = taggedSorted[keepLast - 1]!;
  const cutoffDate = new Date(oldestKept.created_at);
  const taggedToDelete = taggedSorted.slice(keepLast);
  const untaggedToDelete = untaggedVersions.filter((v) => new Date(v.created_at) < cutoffDate);

  return [...taggedToDelete, ...untaggedToDelete];
}

// ============================================================================
// Main Cleanup Logic
// ============================================================================

async function cleanup(options: CleanupRequest): Promise<void> {
  const { org, packageName } = parseRepository(options.repository);

  if (options.kind !== "list" && options.dryRun) {
    info("Running in DRY RUN mode - no deletions will be performed");
  }

  info(`Fetching package versions for ${org}/${packageName}...`);

  // Use retry logic when specific tags are requested (handles API eventual consistency)
  const versions =
    options.kind === "tags"
      ? await fetchPackageVersionsWithTagRetry(org, packageName, options.tags)
      : await fetchAllPackageVersions(org, packageName);

  if (versions.length === 0) {
    warning(`No versions found for package ${org}/${packageName}`);
    return;
  }

  // Count tagged vs untagged for display
  const taggedCount = versions.filter((v) => v.metadata?.container?.tags?.length).length;
  const untaggedCount = versions.length - taggedCount;
  const countDetail =
    untaggedCount > 0 ? ` (${taggedCount} tagged, ${untaggedCount} untagged)` : "";

  info(`Found ${versions.length} package version${versions.length !== 1 ? "s" : ""}${countDetail}`);

  if (options.kind === "list") {
    printTagList(extractTagsWithMetadata(versions, options.pattern), untaggedCount);
    return;
  }

  let selected = versions;
  if (options.kind === "tags") {
    selected = selectVersionsByTag(versions, options.tags);
  } else if (options.kind === "older-than" && options.days > 0) {
    selected = filterVersionsByAge(versions, options.days);
  } else if (options.kind === "keep-last") {
    selected = filterVersionsForKeepLast(versions, options.count);
  }
  if (selected.length > 0 && selected.length < versions.length) {
    const aliases = new Map(
      versions.map((version) => [version.name, version.metadata.container.tags])
    );
    if (aliases.size !== versions.length) {
      throw new Error(
        "Duplicate manifest digests in the package inventory. Retry against a stable package."
      );
    }
    const candidates = new Set(selected.map((version) => version.name));
    const retained = await inspectRetainedVersions(
      `${workflowConfig.registry}/${org}/${packageName}`,
      aliases,
      candidates
    );
    const prunable = selected.filter((version) => !retained.has(version.name));
    const protectedCount = selected.length - prunable.length;
    if (protectedCount > 0)
      info(`Protected ${protectedCount} versions referenced by retained manifests`);
    selected = prunable;
  }
  if (selected.length === 0) {
    success("No versions matched the cleanup request");
    return;
  }
  info(`Selected ${selected.length} of ${versions.length} package versions`);
  await deleteVersions(org, packageName, selected, versions.length, options);
}

// ============================================================================
// Entry Point
// ============================================================================

async function main(): Promise<void> {
  try {
    await cleanup(parseCleanupArgs());
  } catch (err) {
    error(`Testing image cleanup failed: ${getErrorMessage(err)}`);
    if (Bun.env.GITHUB_ACTIONS === "true") {
      console.log(`::error::Testing image cleanup failed: ${getErrorMessage(err)}`);
    }
    process.exit(1);
  }
}

await main();
