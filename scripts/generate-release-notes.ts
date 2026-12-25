#!/usr/bin/env bun

/**
 * Generate GitHub Release Notes from Extension Manifest
 *
 * Creates production-ready release notes with extension catalog grouped by category,
 * quick start examples, auto-config documentation, and verification instructions.
 *
 * Usage:
 *   bun scripts/generate-release-notes.ts \
 *     --pg-version=18.1 \
 *     --tag=18.1-202511132330-single-node \
 *     --digest=sha256:abc123... \
 *     --catalog-enabled=36 \
 *     --output=release-notes.md \
 *     [--package-version-id=585941799] \
 *     [--compressed-size="248MB"] \
 *     [--uncompressed-size="894MB"] \
 *     [--layer-count=36]
 *
 * Arguments:
 *   --pg-version          PostgreSQL version (e.g., "18.1")
 *   --tag                 Full image tag (e.g., "18.1-202511132330-single-node")
 *   --digest              Image digest (e.g., "sha256:abc123...")
 *   --catalog-enabled     Number of enabled catalog entries
 *   --output              Output markdown file path
 *   --package-version-id  (Optional) GHCR package version ID for package link
 *   --compressed-size     (Optional) Compressed image size (e.g., "248MB")
 *   --uncompressed-size   (Optional) Uncompressed image size (e.g., "894MB")
 *   --uncompressed-bytes  (Optional) Exact amd64 du size for release comparisons
 *   --layer-count         (Optional) Number of image layers
 */

import { join, resolve } from "node:path";
import { tagVersion } from "./config-generator/manifest-loader";
import type { ManifestEntry } from "./extensions/manifest-data";
import {
  isAutoCreated,
  isPreloadedByDefault,
  loadManifest,
  type Manifest,
} from "./config-generator/manifest-loader";
import { newestRelease, releaseNoteSections } from "./release/changelog";
import { imageComparison, previousRelease } from "./release/image-comparison";
import { warning } from "./utils/logger";

const PROJECT_ROOT = join(import.meta.dir, "..");
const CHANGELOG_PATH = join(PROJECT_ROOT, "CHANGELOG.md");

// GitHub repository info
const REPO_OWNER = "fluxo-kt";
const REPO_NAME = "aza-pg";
const REGISTRY = `ghcr.io/${REPO_OWNER}/${REPO_NAME}`;

interface Args {
  pgVersion: string;
  tag: string;
  digest: string;
  catalogEnabled: number;
  output: string;
  packageVersionId?: number; // Optional for backward compatibility
  compressedSize?: string; // Optional: formatted compressed size (e.g., "248MB")
  uncompressedSize?: string; // Optional: formatted uncompressed size (e.g., "894MB")
  uncompressedBytes?: number;
  layerCount?: number; // Optional: number of layers
}

interface CategoryGroup {
  category: string;
  displayName: string;
  extensions: ExtensionInfo[];
}

interface ExtensionInfo {
  name: string;
  displayName: string;
  version: string;
  description: string;
  isPreloaded: boolean;
  isAutoCreated: boolean;
  isPreloadOnly: boolean;
  sourceUrl?: string;
  docsUrl?: string;
  source: ManifestEntry["source"];
  installMethod: "builtin" | "source";
}

// Category merge map: source → target
// Merges single-extension categories into related larger categories
const CATEGORY_MERGE: Record<string, string> = {
  analytics: "observability", // hll → observability
  cdc: "operations", // wal2json → operations
  validation: "utilities", // pg_jsonschema → utilities
  safety: "security", // pg_safeupdate → security
  workflow: "queueing", // pgflow → queueing
  language: "indexing", // plpgsql → indexing (as "Core Extensions")
};

// Category display names mapping (ordered by importance)
// Note: Merged categories get updated display names
const CATEGORY_NAMES: Record<string, string> = {
  ai: "AI/ML & Vector Search",
  timeseries: "Time-Series",
  search: "Full-Text Search",
  security: "Security & Auditing", // includes safety
  observability: "Observability & Analytics", // includes analytics
  performance: "Performance",
  operations: "Operations & CDC", // includes cdc
  maintenance: "Maintenance",
  integration: "Integration & FDW",
  queueing: "Queueing & Workflows", // includes workflow
  quality: "Quality & Testing",
  gis: "GIS & Spatial",
  utilities: "Utilities & Validation", // includes validation
  indexing: "Core Extensions", // includes language
};

// Category order (consolidated from 19 to ~13)
const CATEGORY_ORDER = [
  "ai",
  "timeseries",
  "search",
  "security",
  "observability",
  "performance",
  "operations",
  "maintenance",
  "integration",
  "queueing",
  "quality",
  "gis",
  "utilities",
  "indexing",
];

/**
 * Parse CLI arguments
 */
function parseArgs(): Args | null {
  const args = Bun.argv.slice(2);

  const getArg = (name: string): string | undefined => {
    const arg = args.find((a) => a.startsWith(`--${name}=`));
    return arg?.split("=")[1];
  };

  const pgVersion = getArg("pg-version");
  const tag = getArg("tag");
  const digest = getArg("digest");
  const catalogEnabled = getArg("catalog-enabled");
  const output = getArg("output");
  const packageVersionId = getArg("package-version-id"); // Optional
  const compressedSize = getArg("compressed-size"); // Optional
  const uncompressedSize = getArg("uncompressed-size"); // Optional
  const layerCount = getArg("layer-count"); // Optional
  const rawBytes = getArg("uncompressed-bytes");
  const uncompressedBytes = rawBytes ? Number(rawBytes) : undefined;
  if (
    uncompressedBytes !== undefined &&
    (!Number.isSafeInteger(uncompressedBytes) || uncompressedBytes < 0)
  ) {
    console.error("ERROR: --uncompressed-bytes requires a nonnegative integer byte count");
    return null;
  }

  // Validate required args
  if (!pgVersion || !tag || !digest || !catalogEnabled || !output) {
    console.error("ERROR: Missing required arguments");
    console.error("");
    console.error("Usage:");
    console.error("  bun scripts/generate-release-notes.ts \\");
    console.error("    --pg-version=18.1 \\");
    console.error("    --tag=18.1-202511132330-single-node \\");
    console.error("    --digest=sha256:abc123... \\");
    console.error("    --catalog-enabled=36 \\");
    console.error("    --output=release-notes.md \\");
    console.error("    [--package-version-id=585941799]  # Optional: GHCR package version ID");
    console.error("    [--compressed-size='248MB']   # Optional: Compressed image size");
    console.error("    [--uncompressed-size='894MB'] # Optional: Uncompressed image size");
    console.error("    [--layer-count=36]                # Optional: Number of layers");
    return null;
  }

  return {
    pgVersion,
    tag,
    digest,
    catalogEnabled: parseInt(catalogEnabled, 10),
    output,
    packageVersionId: packageVersionId ? parseInt(packageVersionId, 10) : undefined,
    compressedSize,
    uncompressedSize,
    uncompressedBytes,
    layerCount: layerCount ? parseInt(layerCount, 10) : undefined,
  };
}

/**
 * Extract version from source spec
 */
function getVersion(entry: ManifestEntry): string {
  if (entry.source.type === "builtin") {
    return "builtin";
  }

  if (entry.source.type === "git" && entry.source.tag) {
    return tagVersion(entry.source.tag) ?? entry.source.tag;
  }

  if (entry.source.type === "git-ref" && entry.source.ref) {
    // Show short commit hash
    return entry.source.ref.slice(0, 7);
  }

  return "latest";
}

/**
 * Generate version link for an extension based on its source type
 */
function getVersionLink(ext: ExtensionInfo): string | null {
  const { source, sourceUrl } = ext;

  // Built-in extensions - no version link
  if (source.type === "builtin") {
    return null;
  }

  // No source URL - can't generate link
  if (!sourceUrl) {
    return null;
  }

  // Extract repository base URL (remove .git suffix if present)
  const repoBase = sourceUrl.replace(/\.git$/, "");

  // Git source with tag - link to release or tag
  if (source.type === "git" && source.tag) {
    // Try releases first (most common on GitHub)
    // Fall back to tree view if releases aren't available
    return `${repoBase}/releases/tag/${source.tag}`;
  }

  // Git ref source (commit SHA) - link to specific commit
  if (source.type === "git-ref" && source.ref) {
    return `${repoBase}/commit/${source.ref}`;
  }

  return null;
}

// Source installation method emoji badges
// Note: All emojis use variation selector (U+FE0F) for consistent rendering
// Source-built extensions use 🏗️
const SOURCE_EMOJI: Record<ExtensionInfo["installMethod"], string> = {
  builtin: "⚙️",
  source: "🏗️",
};

/**
 * Format extension markdown with links
 * Format: {source_emoji} **[name](source)** [`version`](release) 📖 — Description
 */
function formatExtensionMarkdown(ext: ExtensionInfo): string {
  const { displayName, version, sourceUrl, docsUrl, description, installMethod } = ext;

  // Source badge at line start
  const sourceEmoji = SOURCE_EMOJI[installMethod];

  // Format name (with link if sourceUrl available)
  const nameMarkdown = sourceUrl ? `**[${displayName}](${sourceUrl})**` : `**${displayName}**`;

  // Format version (with link if version link available)
  let versionMarkdown = "";
  if (version !== "builtin") {
    const versionLink = getVersionLink(ext);
    versionMarkdown = versionLink ? ` [\`${version}\`](${versionLink})` : ` \`${version}\``;
  }

  // Format status badges
  const badges: string[] = [];
  if (ext.isPreloadOnly) {
    badges.push("🔧 preload-only");
  } else if (ext.isPreloaded && ext.isAutoCreated) {
    badges.push("⚡ preloaded+auto-created");
  } else if (ext.isPreloaded) {
    badges.push("⚡ preloaded");
  } else if (ext.isAutoCreated) {
    badges.push("✨ auto-created");
  }
  const badgeText = badges.length > 0 ? ` _${badges.join(", ")}_` : "";

  // Add docs link icon if docsUrl is different from sourceUrl
  const docsLinkMarkdown =
    docsUrl && docsUrl !== sourceUrl && !docsUrl.includes(sourceUrl || "N/A")
      ? ` [📖](${docsUrl})`
      : "";

  return `- ${sourceEmoji} ${nameMarkdown}${versionMarkdown}${badgeText}${docsLinkMarkdown} — ${description}`;
}

/**
 * Group enabled extensions by category (with merging)
 */
function groupByCategory(manifest: Manifest): CategoryGroup[] {
  const enabledExtensions = manifest.entries.filter((e) => e.enabled !== false);

  // Group by category (applying merge map)
  const categoryMap = new Map<string, ExtensionInfo[]>();

  for (const entry of enabledExtensions) {
    // Apply category merge: redirect source categories to their targets
    const rawCategory = entry.category;
    const category = CATEGORY_MERGE[rawCategory] ?? rawCategory;

    if (!categoryMap.has(category)) {
      categoryMap.set(category, []);
    }

    const extensionInfo: ExtensionInfo = {
      name: entry.name,
      displayName: entry.displayName ?? entry.name,
      version: getVersion(entry),
      description: entry.description,
      isPreloaded: isPreloadedByDefault(entry),
      isAutoCreated: isAutoCreated(entry),
      isPreloadOnly: entry.runtime?.preloadOnly === true,
      sourceUrl: entry.sourceUrl,
      docsUrl: entry.docsUrl,
      source: entry.source,
      installMethod: entry.kind === "builtin" ? "builtin" : "source",
    };

    categoryMap.get(category)!.push(extensionInfo);
  }

  // Sort extensions within each category by display name
  for (const extensions of categoryMap.values()) {
    extensions.sort((a, b) => a.displayName.localeCompare(b.displayName));
  }

  // Create category groups in specified order
  const groups: CategoryGroup[] = [];

  for (const category of CATEGORY_ORDER) {
    const extensions = categoryMap.get(category);
    if (extensions && extensions.length > 0) {
      groups.push({
        category,
        displayName: CATEGORY_NAMES[category] ?? category,
        extensions,
      });
    }
  }

  // Add any remaining categories not in the predefined order
  for (const [category, extensions] of categoryMap.entries()) {
    if (!CATEGORY_ORDER.includes(category)) {
      groups.push({
        category,
        displayName: CATEGORY_NAMES[category] ?? category,
        extensions,
      });
    }
  }

  return groups;
}

/**
 * Generate convenience tags from full tag
 */
function getConvenienceTags(fullTag: string, pgVersion: string): string[] {
  // Extract PostgreSQL major version
  const pgMajor: string = pgVersion.split(".")[0] ?? pgVersion;

  // Parse tag format: {pg_version}-{timestamp}-{type}
  // Timestamp is exactly 12 digits (YYYYMMDDHHmm)
  // Type can contain hyphens (e.g., "single-node")
  const match = fullTag.match(/^([\d.]+)-(\d{12})-(.+)$/);

  if (!match) {
    warning(`Could not parse tag format: ${fullTag}`);
    return []; // Return empty array if parsing fails
  }

  const [, pgVersionPart, , typePart] = match;

  // Ensure extracted parts are defined (regex already validated)
  const versionPart: string = pgVersionPart!;
  const type: string = typePart!;

  // Return all 4 convenience tags in order:
  // 1. {pg_version}-{type} (e.g., 18.1-single-node)
  // 2. {pg_major}-{type} (e.g., 18-single-node)
  // 3. {pg_version} (e.g., 18.1)
  // 4. {pg_major} (e.g., 18)
  return [`${versionPart}-${type}`, `${pgMajor}-${type}`, versionPart, pgMajor];
}

/**
 * The notes of the release this commit ships: the newest `## [v…]` CHANGELOG section, the same heading
 * that named the tag (scripts/release/changelog.ts).
 */
async function extractReleaseChangelog(version: string) {
  const changelogFile = Bun.file(CHANGELOG_PATH);
  if (!(await changelogFile.exists())) {
    warning("CHANGELOG.md not found, skipping changelog section in release notes");
    return { notes: null, previous: undefined };
  }
  const changelog = await changelogFile.text();
  return {
    notes: newestRelease(changelog)?.notes || null,
    previous: previousRelease(changelog, version),
  };
}

/**
 * Generate Configuration section with collapsible subsections
 */
function generateConfigurationSection(): string[] {
  const lines: string[] = [];

  lines.push("## 🔧 Configuration");
  lines.push("");

  // Prominent volume warning alert box
  lines.push("> ⚠️ **Volume Mount Warning (PostgreSQL 18+)**");
  lines.push("> Mount `/var/lib/postgresql` (**NOT** `/var/lib/postgresql/data`).");
  lines.push(
    "> Wrong path = startup failure. [Details →](https://github.com/fluxo-kt/aza-pg/blob/main/docs/COOLIFY.md#storage-configuration)"
  );
  lines.push("");

  // Environment Variables (collapsible)
  lines.push("<details>");
  lines.push("<summary><b>Environment Variables</b></summary>");
  lines.push("");
  lines.push("| Variable | Required | Default | Description |");
  lines.push("|----------|----------|---------|-------------|");
  lines.push("| `POSTGRES_PASSWORD` | ✅ | - | Superuser password |");
  lines.push("| `POSTGRES_USER` | No | `postgres` | Superuser name |");
  lines.push("| `POSTGRES_DB` | No | value of `POSTGRES_USER` | Database created at first start |");
  lines.push("| `POSTGRES_MEMORY` | No | auto | RAM (MB) for auto-tuning |");
  lines.push(
    "| `POSTGRES_BIND_IP` | No | `127.0.0.1` | Address PostgreSQL listens on inside the container. The default accepts connections only from inside this container; set `0.0.0.0` to use a published port or connect from other containers |"
  );
  lines.push(
    "| `POSTGRES_WORKLOAD_TYPE` | No | `mixed` | Workload profile: `web`, `oltp`, `dw` (analytics), or `mixed`. Connection limits depend on available memory. |"
  );
  lines.push(
    "| `POSTGRES_STORAGE_TYPE` | No | `ssd` | `ssd` (local NVMe/SSD), `san` (network volumes like Hetzner Volumes), `hdd` (spinning disks) |"
  );
  lines.push(
    "| `POSTGRES_SHARED_PRELOAD_LIBRARIES` | No | [see docs](https://github.com/fluxo-kt/aza-pg/blob/main/docs/ENVIRONMENT-VARIABLES.md) | Override default preloaded extensions |"
  );
  lines.push(
    "| `ENABLE_PGSODIUM_INIT` | No | `false` | `true` creates pgsodium's `pgsodium_root` server key at first start |"
  );
  lines.push("");
  lines.push("</details>");
  lines.push("");

  // Volume Mounts (collapsible)
  lines.push("<details>");
  lines.push("<summary><b>Volume Mounts</b></summary>");
  lines.push("");
  lines.push("| Path | Purpose | Required |");
  lines.push("|------|---------|----------|");
  lines.push("| `/var/lib/postgresql` | Data directory | Yes |");
  lines.push(
    "| `/backup` | pgBackRest repository, if you set one up ([guide](https://github.com/fluxo-kt/aza-pg/blob/main/docs/BACKUP-PGBACKREST.md)) | No |"
  );
  lines.push("");
  lines.push("</details>");
  lines.push("");

  // Ports & Network (collapsible)
  lines.push("<details>");
  lines.push("<summary><b>Ports & Network</b></summary>");
  lines.push("");
  lines.push(
    "The image exposes only PostgreSQL on 5432 (see `POSTGRES_BIND_IP`). PgBouncer (6432) and the metrics exporters run as separate containers in the [compose stacks](https://github.com/fluxo-kt/aza-pg/tree/main/stacks), which publish every port on `127.0.0.1` of the host by default."
  );
  lines.push("");
  lines.push("</details>");
  lines.push("");

  // Connection Defaults (collapsible)
  lines.push("<details>");
  lines.push("<summary><b>Connection Defaults</b></summary>");
  lines.push("");
  lines.push("- **User**: `postgres` (`POSTGRES_USER`)");
  lines.push("- **Database**: same as the user (`POSTGRES_DB`)");
  lines.push(
    "- **Auth**: SCRAM-SHA-256 password over the network; inside the container the socket and loopback need none (the official image's `pg_hba.conf`)"
  );
  lines.push(
    "- **Listen**: inside the container only until you set `POSTGRES_BIND_IP`, so a stray `-p 5432:5432` cannot expose the database"
  );
  lines.push("");
  lines.push("</details>");
  lines.push("");

  // Resource Requirements (collapsible)
  lines.push("<details>");
  lines.push("<summary><b>Resource Requirements</b></summary>");
  lines.push("");
  lines.push("| Tier | Memory | CPU |");
  lines.push("|------|--------|-----|");
  lines.push("| Minimum | 512MB | 0.5 |");
  lines.push("| Production | 2GB+ | 2+ |");
  lines.push("");
  lines.push("</details>");
  lines.push("");

  // Health Check (collapsible)
  lines.push("<details>");
  lines.push("<summary><b>Health Check</b></summary>");
  lines.push("");
  lines.push(
    "`healthcheck.sh` checks connections and queries, the precreated extensions, initialisation status, and that a primary is not in recovery:"
  );
  lines.push("- Interval: 10s, Timeout: 5s");
  lines.push("- Start period: 120s, Retries: 3");
  lines.push("");
  lines.push("</details>");
  lines.push("");

  // Security Defaults (collapsible)
  lines.push("<details>");
  lines.push("<summary><b>Security Defaults</b></summary>");
  lines.push("");
  lines.push("- Non-root user (postgres, UID 999)");
  lines.push("- Data checksums enabled");
  lines.push("- pgaudit audit logging");
  lines.push("- Localhost-only binding");
  lines.push("");
  lines.push("</details>");
  lines.push("");

  // pg_safeupdate disable note (collapsible)
  lines.push("<details>");
  lines.push("<summary><b>Disabling pg_safeupdate per Database</b></summary>");
  lines.push("");
  lines.push(
    "`pg_safeupdate` blocks UPDATE/DELETE without WHERE. Some services require disabling it:"
  );
  lines.push("");
  lines.push("```sql");
  lines.push("-- Disable for a specific database");
  lines.push("ALTER DATABASE mydb SET safeupdate.enabled = 0;");
  lines.push("");
  lines.push("-- Or for current session only");
  lines.push("SET safeupdate.enabled = 0;");
  lines.push("```");
  lines.push("");
  lines.push("Connection-level: `PGOPTIONS='-c safeupdate.enabled=0' psql ...`");
  lines.push("");
  lines.push("</details>");
  lines.push("");

  // Workload Type Recommendations (collapsible)
  lines.push("<details>");
  lines.push("<summary><b>Workload Type Recommendations</b></summary>");
  lines.push("");
  lines.push("| Workload | `POSTGRES_WORKLOAD_TYPE` | Target connections | Use Case |");
  lines.push("|----------|--------------------------|-------------|----------|");
  lines.push(
    "| Web applications | `web` | 200 | High-concurrency apps with short-lived connections |"
  );
  lines.push("| Transaction processing | `oltp` | 300 | Heavy read/write OLTP workloads |");
  lines.push(
    "| Analytics/reporting | `dw` | 100 | Data warehouse queries (stats_target=500, large work_mem) |"
  );
  lines.push(
    "| General purpose | `mixed` (default) | 120 | Balanced configuration for varied workloads |"
  );
  lines.push("");
  lines.push(
    "[Auto-Config](https://github.com/fluxo-kt/aza-pg/blob/main/README.md#auto-config) reduces these targets on smaller RAM tiers and can lower `max_connections` further to fit the memory budget shared with `work_mem`. The default `POSTGRES_ACTIVE_CONNECTIONS_PERCENT=100` allows for every connection to be busy. Lower it only for mostly idle pools. This increases query memory at the risk of running out under higher concurrency. `-c` and `ALTER SYSTEM` override auto-tuning. The `dw` profile uses larger WAL limits (`min_wal_size` 4 GB, `max_wal_size` 16 GB) and up to 256 MB of `work_mem` for complex queries."
  );
  lines.push("");
  lines.push("</details>");
  lines.push("");

  // Storage Type Recommendations (collapsible)
  lines.push("<details>");
  lines.push("<summary><b>Storage Type Recommendations</b></summary>");
  lines.push("");
  lines.push("| Storage | `POSTGRES_STORAGE_TYPE` | Use Case |");
  lines.push("|---------|-------------------------|----------|");
  lines.push(
    "| Local NVMe/SSD (e.g., Hetzner CPX VPS) | `ssd` (default) | High-performance local storage (40k+ IOPS, <0.1ms latency) |"
  );
  lines.push(
    "| Network volumes (e.g., Hetzner Volumes, AWS EBS) | `san` | Network-attached block storage (5-10k IOPS, ~0.5ms latency) |"
  );
  lines.push(
    "| Traditional spinning disks | `hdd` | Legacy/archive systems (optimizes for sequential scans) |"
  );
  lines.push("");
  lines.push(
    "**Technical details**: `ssd` uses random_page_cost=1.1 (favors index scans), `san` uses random_page_cost=1.1 with higher I/O concurrency (300) for network latency compensation, `hdd` uses random_page_cost=4.0 (favors sequential scans)."
  );
  lines.push("");
  lines.push("</details>");
  lines.push("");

  // pgsodium TCE callout
  lines.push("> 🔑 **pgsodium & Vault**");
  lines.push(
    `> Each new data directory gets its own random root key, stored in it; back it up (\`pg_dump\` does not include it), or supply your own with \`PGSODIUM_KEY_FILE\`. [Setup Guide →](https://github.com/${REPO_OWNER}/${REPO_NAME}/blob/main/docs/PGSODIUM-SETUP.md)`
  );
  lines.push("");

  // Link to full docs
  lines.push(
    "[→ Full configuration guide](https://github.com/fluxo-kt/aza-pg/blob/main/docs/PRODUCTION.md)"
  );
  lines.push("");

  return lines;
}

/**
 * Generate markdown release notes
 */
function generateMarkdown(
  args: Args,
  manifest: Manifest,
  categoryGroups: CategoryGroup[],
  changelogContent: string | null,
  comparison: readonly string[]
): string {
  const lines: string[] = [];

  // Extract version components
  const convenienceTags = getConvenienceTags(args.tag, args.pgVersion);

  // Count special extensions (only from enabled entries)
  const enabledEntries = manifest.entries.filter((e) => e.enabled !== false);
  const preloadedCount = enabledEntries.filter(isPreloadedByDefault).length;
  const autoCreatedCount = enabledEntries.filter(isAutoCreated).length;
  // catalogEnabled counts tools too (pgbackrest, wal2json…), which are not extensions.
  const toolCount = enabledEntries.filter((e) => e.kind === "tool").length;

  // Header with improved summary
  lines.push(`# aza-pg PostgreSQL ${args.pgVersion}`);
  lines.push("");
  lines.push(
    `Production-ready PostgreSQL ${args.pgVersion} with **${args.catalogEnabled - toolCount} extensions and ${toolCount} tools** ` +
      `(${preloadedCount} preloaded, ${autoCreatedCount} auto-created) across ${categoryGroups.length} categories. ` +
      `Auto-tuned for web, OLTP, analytics, and mixed workloads.`
  );
  lines.push("");

  // Compose users need these upgrade notes, but pulling the database image cannot change companion services.
  const { image: imageChanges, compose: composeChanges } = releaseNoteSections(
    changelogContent ?? ""
  );
  if (imageChanges) {
    lines.push("## 📋 What's Changed");
    lines.push("");
    // Add changelog content as blockquote for visual distinction
    const changelogLines = imageChanges.split("\n");
    for (const line of changelogLines) {
      // Convert ### headings to bold text within the blockquote
      if (line.startsWith("### ")) {
        lines.push(`> **${line.slice(4)}**`);
      } else if (line.trim() === "") {
        lines.push(">");
      } else {
        lines.push(`> ${line}`);
      }
    }
    lines.push("");
  }
  if (composeChanges) {
    lines.push("## Compose deployment changes", "");
    lines.push("Applies when updating the shipped Compose files.", "", composeChanges, "");
  }

  // GHCR Package Link (prominent)
  // Use package version ID if provided, otherwise fall back to digest short (legacy)
  const packageId =
    args.packageVersionId?.toString() ?? args.digest.replace("sha256:", "").substring(0, 12);
  lines.push("## 📦️ Package");
  lines.push("");
  lines.push(
    `**[View on GitHub Container Registry →](https://github.com/${REPO_OWNER}/${REPO_NAME}/pkgs/container/${REPO_NAME}/${packageId}?tag=${args.tag})**`
  );
  lines.push("");
  lines.push(`- **Registry**: \`${REGISTRY}\``);
  lines.push(`- **Digest**: \`${args.digest}\``);
  lines.push(`- **Tags**: \`${args.tag}\`, \`${convenienceTags.join("`, `")}\``);
  lines.push("");

  // Image Details section
  lines.push("## 🐳 Image Details");
  lines.push("");
  lines.push(`- **PostgreSQL Version**: ${args.pgVersion}`);

  lines.push("- **Build**: Nix (nixpkgs pinned by flake.lock); no base image");

  lines.push("- **Platforms**: linux/amd64, linux/arm64 (native builds, no QEMU)");
  lines.push(`- **Extensions**: ${args.catalogEnabled - toolCount}, plus ${toolCount} tools`);
  lines.push(`- **Preloaded**: ${preloadedCount} (default shared_preload_libraries)`);
  lines.push(`- **Auto-Created**: ${autoCreatedCount} (created by default in new databases)`);

  // Add size metrics if provided
  if (args.compressedSize || args.uncompressedSize || args.layerCount !== undefined) {
    if (args.compressedSize) {
      lines.push(`- **Compressed Size**: ${args.compressedSize} (wire transfer)`);
    }
    if (args.uncompressedSize) {
      lines.push(
        `- **Uncompressed Size**: ${args.uncompressedSize} (disk usage${args.uncompressedBytes === undefined ? "" : `, ${args.uncompressedBytes} bytes`})`
      );
    }
    if (args.layerCount !== undefined) {
      lines.push(`- **Layers**: ${args.layerCount}`);
    }
  }

  lines.push("");

  lines.push(...comparison);
  if (comparison.length) lines.push("");

  // Get auto-created extension names (sorted alphabetically)
  const autoCreatedNames = manifest.entries
    .filter(isAutoCreated)
    .map((e) => e.name)
    .sort();

  // Get enabled extensions that are NOT auto-created (for on-demand examples)
  // Filter: enabled, not auto-created, not preload-only, and is an extension (not tool)
  const onDemandExamples = manifest.entries
    .filter(
      (e) =>
        e.enabled !== false &&
        e.runtime?.defaultEnable !== true &&
        e.runtime?.preloadOnly !== true &&
        e.kind !== "tool"
    )
    .map((e) => e.name)
    .sort()
    .slice(0, 2); // Pick first 2 alphabetically for examples

  // Quick Start section (moved to top)
  lines.push("## 🚀 Quick Start");
  lines.push("");
  lines.push("```bash");
  // POSTGRES_BIND_IP=0.0.0.0: the image listens inside the container only by default, so without it the
  // published port refuses every connection. 127.0.0.1 on -p keeps the port off the host's public interfaces.
  // A memory limit is what auto-config sizes connections and work_mem from; without one it tunes to the host's RAM.
  // --memory-swap equal to --memory: --memory alone grants as much swap again.
  lines.push("docker run -d \\");
  lines.push("  --name postgres \\");
  lines.push("  --memory 1536m --memory-swap 1536m \\");
  lines.push("  -e POSTGRES_PASSWORD=change-me \\");
  lines.push("  -e POSTGRES_BIND_IP=0.0.0.0 \\");
  lines.push("  -p 127.0.0.1:5432:5432 \\");
  lines.push("  -v pgdata:/var/lib/postgresql \\");
  lines.push(`  ${REGISTRY}:${args.tag}`);
  lines.push("```");
  lines.push("");
  lines.push("```sql");
  lines.push(`-- Auto-created extensions (${autoCreatedNames.length} ready to use):`);
  lines.push(`-- ${autoCreatedNames.join(", ")}`);
  if (onDemandExamples.length > 0) {
    lines.push("");
    lines.push("-- Enable additional extensions on-demand:");
    for (const name of onDemandExamples) {
      lines.push(`CREATE EXTENSION ${name};`);
    }
  }
  lines.push("");
  lines.push("-- List all available:");
  lines.push("SELECT name, default_version, comment ");
  lines.push("FROM pg_available_extensions ");
  lines.push("ORDER BY name;");
  lines.push("```");
  lines.push("");

  // What's Inside section with status markers
  lines.push("## 📚 Extensions Catalog");
  lines.push("");

  for (const group of categoryGroups) {
    const count = group.extensions.length;
    const countText = count === 1 ? "extension" : "extensions";
    lines.push(`### ${group.displayName} (${count} ${countText})`);
    lines.push("");

    for (const ext of group.extensions) {
      lines.push(formatExtensionMarkdown(ext));
    }

    lines.push("");
  }

  lines.push("<details>");
  lines.push("<summary><b>Legend</b></summary>");
  lines.push("");
  lines.push("**Source:**");
  lines.push("- ⚙️ PostgreSQL contrib (bundled with PostgreSQL)");
  lines.push("- 🏗️ Source build (compiled by the Nix image build)");
  lines.push("");
  lines.push("**Status:**");
  lines.push("- ⚡ preloaded: Loaded via `shared_preload_libraries` on startup");
  lines.push("- ✨ auto-created: Automatically created in new databases");
  lines.push("- 🔧 preload-only: Module only (no `CREATE EXTENSION` needed)");
  lines.push("- _No badge_: Available on-demand via `CREATE EXTENSION`");
  lines.push("");
  lines.push("</details>");
  lines.push("");

  // Configuration section (with collapsible subsections)
  lines.push(...generateConfigurationSection());

  // Verification section
  lines.push("## ✅ Verification");
  lines.push("");
  lines.push("```bash");
  // Signatures use the Sigstore bundle format: cosign 2 finds none without --new-bundle-format.
  lines.push(
    "# Verify Cosign signature (keyless OIDC; cosign 3, or cosign 2 with --new-bundle-format)"
  );
  lines.push("cosign verify \\");
  lines.push(
    `  --certificate-identity-regexp="^https://github.com/${REPO_OWNER}/${REPO_NAME}/" \\`
  );
  lines.push('  --certificate-oidc-issuer="https://token.actions.githubusercontent.com" \\');
  lines.push(`  ${REGISTRY}:${args.tag}`);
  lines.push("");
  lines.push("# View embedded version info");
  lines.push(`docker run --rm ${REGISTRY}:${args.tag} cat /etc/postgresql/version-info.txt`);
  lines.push("");
  lines.push("# Verify SPDX SBOM attestations (run from a clone of this repository)");
  lines.push("bun scripts/release/verify-sbom.ts \\");
  lines.push(`  --image ${REGISTRY}@${args.digest}`);
  lines.push("```");
  lines.push("");

  // Documentation section
  lines.push("## 📖 Documentation");
  lines.push("");
  lines.push(
    `- [Extension Catalog](https://github.com/${REPO_OWNER}/${REPO_NAME}/blob/main/docs/EXTENSIONS.md) — Complete list with detailed info`
  );
  lines.push(
    `- [Production Guide](https://github.com/${REPO_OWNER}/${REPO_NAME}/blob/main/docs/PRODUCTION.md) — Deployment best practices`
  );
  lines.push(
    `- [Architecture](https://github.com/${REPO_OWNER}/${REPO_NAME}/blob/main/docs/ARCHITECTURE.md) — Design decisions`
  );
  lines.push(
    `- [Testing](https://github.com/${REPO_OWNER}/${REPO_NAME}/blob/main/docs/TESTING.md) — Validation & test suite`
  );
  lines.push(
    `- [Environment Variables](https://github.com/${REPO_OWNER}/${REPO_NAME}/blob/main/docs/ENVIRONMENT-VARIABLES.md) — Complete variable reference`
  );
  lines.push(
    `- [pgsodium Setup](https://github.com/${REPO_OWNER}/${REPO_NAME}/blob/main/docs/PGSODIUM-SETUP.md) — TCE & vault configuration`
  );

  return lines.join("\n");
}

/**
 * Main function
 */
async function main() {
  const args = parseArgs();
  if (!args) {
    process.exit(1);
  }

  const manifest = await loadManifest(PROJECT_ROOT);

  // Group extensions by category
  const categoryGroups = groupByCategory(manifest);

  const { notes: changelogContent, previous } = await extractReleaseChangelog(
    args.tag.replace(/-single-node$/, "")
  );
  let comparison: string[] = [];
  if (previous) {
    try {
      comparison = await imageComparison(REGISTRY, args.digest, previous, args);
    } catch (cause) {
      warning(`Previous image comparison unavailable: ${String(cause)}`);
      comparison = ["- **Previous image comparison**: unavailable"];
    }
  }

  // Generate markdown
  const markdown = generateMarkdown(args, manifest, categoryGroups, changelogContent, comparison);

  // Write output
  const outputPath = resolve(PROJECT_ROOT, args.output);
  await Bun.write(outputPath, markdown);

  console.log(`✓ Release notes generated: ${outputPath}`);
  console.log(`  PostgreSQL: ${args.pgVersion}`);
  console.log(`  Tag: ${args.tag}`);
  console.log(`  Enabled catalog entries: ${args.catalogEnabled}`);
  console.log(`  Categories: ${categoryGroups.length}`);
  console.log(`  Changelog: ${changelogContent ? "included" : "not found"}`);
}

main().catch((err) => {
  console.error(`ERROR: ${err.message}`);
  process.exit(1);
});
