#!/usr/bin/env bun
/**
 * Render Markdown tables for docs/EXTENSIONS.md from the generated manifest.
 */

import { join } from "node:path";
import { info, success, error } from "../utils/logger";

// Derive project root from current file location (scripts/extensions/render-markdown.ts)
const PROJECT_ROOT = join(import.meta.dir, "../..");
const MANIFEST_PATH = join(PROJECT_ROOT, "docker", "postgres", "extensions.manifest.json");
const DOC_PATH = join(PROJECT_ROOT, "docs", "EXTENSIONS.md");
const START_MARK = "<!-- extensions-table:start -->";
const END_MARK = "<!-- extensions-table:end -->";

type Manifest = {
  entries: Array<{
    name: string;
    displayName?: string;
    kind: string;
    category: string;
    description: string;
    source: { tag?: string; commit?: string; repository?: string };
    runtime?: { sharedPreload?: boolean; defaultEnable?: boolean };
    enabled?: boolean;
    disabledReason?: string;
    sourceUrl?: string;
    docsUrl?: string;
  }>;
};

const manifest: Manifest = JSON.parse(await Bun.file(MANIFEST_PATH).text());

const groups = new Map<string, Manifest["entries"]>();
for (const entry of manifest.entries) {
  if (entry.kind === "builtin") continue;
  const bucket = groups.get(entry.category) ?? [];
  bucket.push(entry);
  groups.set(entry.category, bucket);
}

// Backslash too: a cell ending in `\` would otherwise turn the escaped `\|` back into a column break.
const escape = (text: string) => text.replace(/[\\|]/g, (c) => `\\${c}`);

/**
 * Generate a clickable version link to the appropriate GitHub page.
 * For tags: links to releases/tag/{tag}
 * For commits: links to commit/{sha}
 */
function getVersionLink(entry: Manifest["entries"][0]): string {
  const version = entry.source.tag ?? entry.source.commit?.slice(0, 8) ?? "";
  if (!version) return "";

  const repo = entry.source.repository;
  if (!repo) return version;

  // Extract owner/repo from GitHub URL
  const match = repo.match(/github\.com[:/]([^/]+\/[^/]+?)(\.git)?$/);
  if (!match) return version;

  const ownerRepo = match[1];

  if (entry.source.tag) {
    return `[${version}](https://github.com/${ownerRepo}/releases/tag/${entry.source.tag})`;
  } else if (entry.source.commit) {
    return `[${version}](https://github.com/${ownerRepo}/commit/${entry.source.commit})`;
  }

  return version;
}

const tableBlocks: string[] = [];
const sortedCategories = Array.from(groups.keys()).toSorted((a, b) => a.localeCompare(b));

for (const category of sortedCategories) {
  // Safe to use non-null coalescing since we iterate over keys that exist in the map
  const rows = (groups.get(category) ?? []).toSorted((a, b) => a.name.localeCompare(b.name));
  const lines: string[] = [];
  lines.push(`### ${category}`);
  lines.push("");
  lines.push(
    "| Extension | Version | Enabled by Default | Shared Preload | Documentation | Notes |"
  );
  lines.push(
    "|-----------|---------|--------------------|----------------|---------------|-------|"
  );
  for (const entry of rows) {
    const versionLink = getVersionLink(entry);
    const defaultEnable = entry.runtime?.defaultEnable ? "Yes" : "No";
    const sharedPreload = entry.runtime?.sharedPreload ? "Yes" : "No";
    // "Enabled by Default: No" also describes entries that are installed, so an absent one has to say it is absent.
    const absent =
      entry.enabled === false ? `**Not in the image.** ${entry.disabledReason ?? ""} ` : "";
    const notes = escape(absent + entry.description);

    // Create clickable extension name
    const displayText =
      entry.displayName && entry.displayName !== entry.name
        ? `${entry.name} (${escape(entry.displayName)})`
        : entry.name;
    const nameLink = entry.sourceUrl
      ? `[\`${escape(displayText)}\`](${entry.sourceUrl})`
      : `\`${escape(displayText)}\``;

    // Create documentation link
    const docsLink = entry.docsUrl
      ? `[Docs](${entry.docsUrl})`
      : entry.sourceUrl
        ? `[README](${entry.sourceUrl}#readme)`
        : "—";

    lines.push(
      `| ${nameLink} | ${versionLink} | ${defaultEnable} | ${sharedPreload} | ${docsLink} | ${notes} |`
    );
  }
  lines.push("");
  tableBlocks.push(lines.join("\n"));
}

const replacement = [START_MARK, "", ...tableBlocks, END_MARK].join("\n");

const docContent = await Bun.file(DOC_PATH).text();
const startIdx = docContent.indexOf(START_MARK);
const endIdx = docContent.indexOf(END_MARK);
if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
  error("Marker comments not found in docs/EXTENSIONS.md");
  process.exit(1);
}
const before = docContent.slice(0, startIdx);
const after = docContent.slice(endIdx + END_MARK.length);
const next = `${before}${replacement}${after}`;

await Bun.write(DOC_PATH, next);
info("Updated docs/EXTENSIONS.md tables.");

// Format with bun fmt (reads .prettierrc.json) for consistent output across platforms
info("Formatting generated Markdown with bun fmt...");
const fmtProcess = Bun.spawn(["bun", "fmt", "--no-script", DOC_PATH], {
  cwd: PROJECT_ROOT,
});

const fmtExit = await fmtProcess.exited;
if (fmtExit !== 0) {
  error(`bun fmt failed with exit code ${fmtExit}`);
  process.exit(1);
}

success(`Generated EXTENSIONS.md: ${DOC_PATH}`);
