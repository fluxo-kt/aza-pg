#!/usr/bin/env bun

/**
 * Writes the GitHub release notes of the release this commit ships:
 * `bun scripts/generate-release-notes.ts sha256:<published index digest> <output file>`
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
import { releaseNoteSections } from "./release/changelog";
import { imageDetails, previousRelease } from "./release/image-comparison";
import { PRODUCTION as REGISTRY, releaseNames } from "./release/publish-image";

const PROJECT_ROOT = join(import.meta.dir, "..");
const REPO_OWNER = "fluxo-kt";
const REPO_NAME = "aza-pg";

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
 * Generate markdown release notes
 */
function generateMarkdown(
  release: Awaited<ReturnType<typeof releaseNames>>,
  digest: string,
  manifest: Manifest,
  categoryGroups: CategoryGroup[],
  details: readonly string[]
): string {
  const { pgVersion, imageTag, tags } = release;
  // The docs as this release shipped them: `main` moves on with the next one.
  const docs = `https://github.com/${REPO_OWNER}/${REPO_NAME}/blob/v${release.version}/docs`;
  const lines: string[] = [];

  // Count special extensions (only from enabled entries)
  const enabledEntries = manifest.entries.filter((e) => e.enabled !== false);
  const preloadedCount = enabledEntries.filter(isPreloadedByDefault).length;
  const autoCreatedCount = enabledEntries.filter(isAutoCreated).length;
  // Tools (pgbackrest, wal2json…) are catalog entries but not extensions.
  const toolCount = enabledEntries.filter((e) => e.kind === "tool").length;
  const extensionCount = enabledEntries.length - toolCount;

  // Header with improved summary
  lines.push(`# aza-pg PostgreSQL ${pgVersion}`);
  lines.push("");
  lines.push(
    `Production-ready PostgreSQL ${pgVersion} with **${extensionCount} extensions and ${toolCount} tools** ` +
      `(${preloadedCount} preloaded, ${autoCreatedCount} auto-created) across ${categoryGroups.length} categories. ` +
      `Auto-tuned for web, OLTP, analytics, and mixed workloads.`
  );
  lines.push("");

  // Compose users need these upgrade notes, but pulling the database image cannot change companion services.
  const { image: imageChanges, compose: composeChanges } = releaseNoteSections(release.notes);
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

  lines.push("## 📦️ Package");
  lines.push("");
  lines.push(
    `**[View on GitHub Container Registry →](https://github.com/${REPO_OWNER}/${REPO_NAME}/pkgs/container/${REPO_NAME})**`
  );
  lines.push("");
  lines.push(`- **Registry**: \`${REGISTRY}\``);
  lines.push(`- **Digest**: \`${digest}\``);
  lines.push(`- **Tags**: \`${tags.join("`, `")}\``);
  lines.push("");

  // Image Details section
  lines.push("## 🐳 Image Details");
  lines.push("");
  lines.push(`- **PostgreSQL Version**: ${pgVersion}`);

  lines.push("- **Build**: Nix (nixpkgs pinned by flake.lock); no base image");

  lines.push("- **Platforms**: linux/amd64, linux/arm64 (native builds, no QEMU)");
  lines.push(`- **Extensions**: ${extensionCount}, plus ${toolCount} tools`);
  lines.push(`- **Preloaded**: ${preloadedCount} (default shared_preload_libraries)`);
  lines.push(`- **Auto-Created**: ${autoCreatedCount} (created by default in new databases)`);

  lines.push(...details, "");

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
  lines.push(`  ${REGISTRY}:${imageTag}`);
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

  // The docs own the configuration reference. Only what stops the first start or loses data is repeated here.
  lines.push(
    "## 🔧 Configuration",
    "",
    "> ⚠️ **Volume**: mount `/var/lib/postgresql`, **not** `/var/lib/postgresql/data`, or the container refuses to start.",
    ">",
    `> 🔑 **pgsodium & Vault**: each new data directory gets its own random root key, stored in it. Back it up (\`pg_dump\` does not include it), or supply your own with \`PGSODIUM_KEY_FILE\`. [Setup guide](${docs}/PGSODIUM-SETUP.md)`,
    "",
    `Memory, workload, storage, network and preload settings: [environment variables](${docs}/ENVIRONMENT-VARIABLES.md).`,
    ""
  );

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
  lines.push(`  ${REGISTRY}:${imageTag}`);
  lines.push("");
  lines.push("# View embedded version info");
  lines.push(`docker run --rm ${REGISTRY}:${imageTag} cat /etc/postgresql/version-info.txt`);
  lines.push("");
  lines.push("# Verify SPDX SBOM attestations (run from a clone of this repository)");
  lines.push("bun scripts/release/verify-sbom.ts \\");
  lines.push(`  --image ${REGISTRY}@${digest}`);
  lines.push("```");
  lines.push("");

  lines.push(
    "## 📖 Documentation",
    "",
    `- [Extension catalog](${docs}/EXTENSIONS.md)`,
    `- [Production guide](${docs}/PRODUCTION.md)`,
    `- [Upgrading](${docs}/UPGRADING.md)`,
    `- [Architecture](${docs}/ARCHITECTURE.md)`
  );

  return lines.join("\n");
}

const [digest, output] = Bun.argv.slice(2);
if (!digest?.startsWith("sha256:") || !output) {
  console.error("Usage: bun scripts/generate-release-notes.ts sha256:<digest> <output file>");
  process.exit(1);
}
const release = await releaseNames();
const manifest = await loadManifest(PROJECT_ROOT);
const details = await imageDetails(
  REGISTRY,
  digest,
  previousRelease(release.changelog, release.version)
);
await Bun.write(
  resolve(output),
  generateMarkdown(release, digest, manifest, groupByCategory(manifest), details)
);
