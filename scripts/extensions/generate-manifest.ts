#!/usr/bin/env bun
/**
 * Generate docker/postgres/extensions.manifest.json from manifest-data.ts.
 * Resolves git commits for tagged sources to guarantee reproducible builds.
 */

import { join } from "node:path";
import { spawn } from "bun";
import type { Manifest, ResolvedEntry, ResolvedSource } from "../config-generator/manifest-loader";
import { MANIFEST_ENTRIES, MANIFEST_METADATA, type SourceSpec } from "./manifest-data";
import { getErrorMessage } from "../utils/errors";

async function resolveGitCommit(repo: string, tag: string): Promise<string> {
  const maxAttempts = 3;
  let lastError = "";
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const proc = spawn(["git", "ls-remote", repo, `refs/tags/${tag}^{}`, `refs/tags/${tag}`], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode === 0) {
      const lines = stdout
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      if (!lines.length) throw new Error(`No commits found for ${repo} tag ${tag}`);
      // Prefer peeled commit if available (^{}), otherwise first entry.
      const peeled = lines.find((line) => line.endsWith(`refs/tags/${tag}^{}`));
      const selected = peeled ?? lines[0];
      if (!selected)
        throw new Error(`No lines available from ls-remote output for ${repo} tag ${tag}`);
      const [commit] = selected.split(/\s+/);
      if (!commit)
        throw new Error(`Unable to parse commit from ls-remote output for ${repo} tag ${tag}`);
      return commit;
    }
    lastError = stderr || stdout;
    if (attempt < maxAttempts) {
      // Exponential backoff for transient proxy/network failures
      await Bun.sleep(1000 * attempt);
    }
  }
  throw new Error(
    `git ls-remote failed for ${repo} tag ${tag} after ${maxAttempts} attempts: ${lastError}`
  );
}

const outputPath = join("docker", "postgres", "extensions.manifest.json");

const lockKey = (repository: string, tag: string) => `${repository}#${tag}`;

/**
 * The generated manifest is the lock file for tagged sources, as bun.lock is for package.json: a tag is
 * resolved to a commit once, when an entry's repository or tag changes, and the commit is reused after
 * that. `generate` runs in the pre-commit hook and in the freshness checks, so re-resolving every tag
 * there cost a minute of network round trips per run and made the output depend on the network. The
 * build fetches this commit (nix/extensions.nix), so a tag moved upstream later changes nothing that is
 * built until someone edits the tag in manifest-data.ts.
 */
async function readLockedCommits(): Promise<Map<string, string>> {
  const file = Bun.file(outputPath);
  if (!(await file.exists())) return new Map();
  let previous: { entries: ResolvedEntry[] };
  try {
    previous = await file.json();
  } catch (err) {
    throw new Error(
      `${outputPath} is not valid JSON (${getErrorMessage(err)}); delete it and rerun \`bun run generate\` to resolve every tag again`
    );
  }
  return new Map(
    previous.entries.flatMap(({ source }) =>
      source.type === "git" ? [[lockKey(source.repository, source.tag), source.commit]] : []
    )
  );
}

async function resolveSource(
  source: SourceSpec,
  locked: Map<string, string>
): Promise<ResolvedSource> {
  if (source.type === "builtin") {
    return source;
  }
  if (source.type === "git") {
    const commit =
      locked.get(lockKey(source.repository, source.tag)) ??
      (await resolveGitCommit(source.repository, source.tag));
    return { ...source, commit };
  }
  // git-ref
  return { ...source, commit: source.ref };
}

async function main() {
  const locked = await readLockedCommits();
  const resolved: ResolvedEntry[] = await Promise.all(
    MANIFEST_ENTRIES.map(async (entry) => ({
      ...entry,
      source: await resolveSource(entry.source, locked),
    }))
  );

  resolved.sort((a, b) => a.name.localeCompare(b.name));

  const manifest: Manifest = {
    entries: resolved,
    metadata: MANIFEST_METADATA,
  };

  await Bun.write(outputPath, JSON.stringify(manifest, null, 2) + "\n");

  console.log(`Wrote ${outputPath} with ${resolved.length} entries.`);
}

await main();
