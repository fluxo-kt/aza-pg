#!/usr/bin/env bun
/**
 * Check Extension Updates
 *
 * Queries upstream sources for all extensions to detect available updates.
 * - Checks GitHub Releases API for git-tag extensions and the
 *   container images pinned in stacks/ and deployments/
 * - Checks git-ref extensions against remote HEAD commit
 * - Outputs JSON report of available updates
 *
 * Usage:
 *   bun scripts/extensions/check-updates.ts [--format=json|table]
 *
 * Exit codes:
 *   0 - No ENABLED entry has an update (disabled entries can still report updateAvailable: true)
 *   1 - An enabled entry has an update (the normal "work to do" answer, not a failure)
 *   2 - Error occurred
 */

import { type } from "arktype";
import { MANIFEST_ENTRIES, MANIFEST_METADATA } from "./manifest-data";
import type { ManifestEntry } from "./manifest-data";
import { workingTreeTrackedFiles } from "../utils/git-files";
import { pinnedImages } from "../utils/stack-images";
import { inspectDigest } from "../utils/oci-metadata";
import { TOOLS, TOOL_NAMES, toolVersions } from "../nix/tools";

export interface UpdateInfo {
  name: string;
  current: string;
  latest: string | null;
  updateAvailable: boolean;
  source: string;
  sourceType: "git" | "git-ref";
  releaseUrl: string | null;
  notes: string;
  enabled: boolean;
  files?: string[];
}

// ANSI colors
const colors = {
  reset: "\x1b[0m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  cyan: "\x1b[36m",
  gray: "\x1b[90m",
};

function parseArgs() {
  const format = Bun.argv.find((arg) => arg.startsWith("--format="))?.split("=")[1] || "table";
  return { format };
}

interface GitHubRelease {
  tag_name: string;
  html_url: string;
}

interface GitHubTag {
  name: string;
}

interface ParsedTagVersion {
  prefix: string;
  segments: number[];
}

const MIN_COMMIT_PREFIX_LENGTH = 7;
const COMMIT_SHA_PATTERN = /^[a-f0-9]{40,64}$/i;

export function isPreReleaseTag(tag: string): boolean {
  return /(?:^|[^a-z])(alpha|beta|rc|preview|pre)(?:[^a-z]|$)/i.test(tag);
}

export function canUseCandidateTag(currentTag: string, candidateTag: string): boolean {
  if (isPreReleaseTag(currentTag)) {
    return true;
  }
  return !isPreReleaseTag(candidateTag);
}

/**
 * Whether a registry tag has the pinned tag's shape (digit runs abstracted): `0.35.27` accepts
 * `0.35.28` but not `8102820` or `amd64-0.35.27`. Registries carry build tags beside releases — a
 * bare commit tag of digits otherwise parses as a version far above every release.
 */
export function hasSameTagShape(currentTag: string, candidateTag: string): boolean {
  const shape = (tag: string) => tag.replace(/\d+/g, "N");
  return shape(currentTag) === shape(candidateTag);
}

function parseTagVersion(tag: string): ParsedTagVersion | null {
  const matches = Array.from(tag.matchAll(/(\d+(?:[._-]\d+)+|\d+)/g));
  if (matches.length === 0) {
    return null;
  }

  // Prefer version-like chunks with separators (e.g. 2.3.1, 2_6).
  // Fallback to the last numeric chunk when separators are unavailable.
  let selected = matches[matches.length - 1];
  if (!selected) {
    return null;
  }
  for (let i = matches.length - 1; i >= 0; i--) {
    const candidate = matches[i];
    if (!candidate) {
      continue;
    }

    const versionChunk = candidate[0];
    const index = candidate.index;
    if (!versionChunk || index === undefined) {
      continue;
    }

    const hasSeparator =
      versionChunk.includes(".") ||
      versionChunk.includes("_") ||
      (versionChunk.includes("-") && !versionChunk.startsWith("-"));
    const wholeTagNumeric = index === 0 && versionChunk.length === tag.length;
    if (hasSeparator || wholeTagNumeric) {
      selected = candidate;
      break;
    }
  }

  const versionChunk = selected[0];
  const index = selected.index;
  if (!versionChunk || index === undefined) {
    return null;
  }

  const segments = versionChunk
    .split(/[._-]/)
    .map((segment) => Number.parseInt(segment, 10))
    .filter((segment) => Number.isFinite(segment));

  if (segments.length === 0) {
    return null;
  }

  // Wrapper rebuilds can patch the image without changing its component version.
  const packagingRevision = /^-p(\d+)$/.exec(tag.slice(index + versionChunk.length))?.[1];
  if (packagingRevision !== undefined) segments.push(Number.parseInt(packagingRevision, 10));

  return {
    prefix: tag.slice(0, index),
    segments,
  };
}

function compareSegments(a: number[], b: number[]): number {
  const maxLength = Math.max(a.length, b.length);
  for (let i = 0; i < maxLength; i++) {
    const aValue = a[i] ?? 0;
    const bValue = b[i] ?? 0;
    if (aValue > bValue) {
      return 1;
    }
    if (aValue < bValue) {
      return -1;
    }
  }
  return 0;
}

/**
 * Compare tag versions using numeric segments with prefix-family matching.
 *
 * Returns:
 * - `1` when `candidateTag` is newer than `currentTag`
 * - `0` when equivalent
 * - `-1` when older
 * - `null` when tag families are not comparable
 */
export function compareTagVersions(currentTag: string, candidateTag: string): number | null {
  const currentParsed = parseTagVersion(currentTag);
  const candidateParsed = parseTagVersion(candidateTag);

  if (!currentParsed || !candidateParsed || currentParsed.prefix !== candidateParsed.prefix) {
    return null;
  }

  return compareSegments(candidateParsed.segments, currentParsed.segments);
}

export function parseLsRemoteHeadOutput(stdout: string): string | null {
  const lines = stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  for (const line of lines) {
    const [commit, ref] = line.split(/\s+/);
    if (ref !== "HEAD" || !commit || !COMMIT_SHA_PATTERN.test(commit)) {
      continue;
    }
    return commit.toLowerCase();
  }

  return null;
}

export function refsPointToSameCommit(currentRef: string, candidateRef: string): boolean {
  const normalizedCurrent = currentRef.trim().toLowerCase();
  const normalizedCandidate = candidateRef.trim().toLowerCase();

  if (normalizedCurrent.length === 0 || normalizedCandidate.length === 0) {
    return false;
  }

  if (normalizedCurrent === normalizedCandidate) {
    return true;
  }

  const minLength = Math.min(normalizedCurrent.length, normalizedCandidate.length);
  if (minLength < MIN_COMMIT_PREFIX_LENGTH) {
    return false;
  }

  return (
    normalizedCurrent.startsWith(normalizedCandidate) ||
    normalizedCandidate.startsWith(normalizedCurrent)
  );
}

async function checkGitRefHead(
  repository: string
): Promise<{ head: string | null; error: string | null }> {
  const proc = Bun.spawn(["git", "ls-remote", repository, "HEAD"], {
    stdout: "pipe",
    stderr: "pipe",
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  if (exitCode !== 0) {
    return { head: null, error: stderr.trim() || `git ls-remote exited with code ${exitCode}` };
  }

  const head = parseLsRemoteHeadOutput(stdout);
  if (head === null) {
    return { head: null, error: "Remote HEAD was not present in git ls-remote output" };
  }

  return { head, error: null };
}

export function isSameReleaseLine(
  currentTag: string,
  candidateTag: string,
  pgMajor?: number
): boolean {
  // Same tag family and, for an entry whose tags carry the PG major (`pgMajor` set, from the entry's
  // `pgMajorTags`), the same first version number as that major. Prefix families alone cannot tell
  // pgaudit's `18.1` from `19.0` (both bare numbers): without the major check the next PG major's
  // release wins and the update for ours is never reported.
  if (compareTagVersions(currentTag, candidateTag) === null) return false;
  return pgMajor === undefined || parseTagVersion(candidateTag)?.segments[0] === pgMajor;
}

async function checkGitHubRelease(
  repository: string,
  currentTag: string,
  pgMajor?: number
): Promise<{
  latest: string | null;
  url: string | null;
  usedTagsFallback: boolean;
  fallbackSource: "tags-api" | "git-ls-remote" | null;
}> {
  const match = repository.match(/github\.com\/([^/]+\/[^/]+)/);
  if (!match || !match[1]) {
    return { latest: null, url: null, usedTagsFallback: false, fallbackSource: null };
  }

  const repoPath = match[1].replace(/\.git$/, "");
  const fallbackToTagsApi = async (): Promise<{ latest: string | null; url: string | null }> => {
    const tagsResponse = await fetch(`https://api.github.com/repos/${repoPath}/tags`, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "aza-pg-version-checker",
      },
    });

    if (!tagsResponse.ok) {
      return { latest: null, url: null };
    }

    const tags = (await tagsResponse.json()) as GitHubTag[];
    const comparableTags = tags
      .map((tag) => tag.name)
      .filter((tag) => canUseCandidateTag(currentTag, tag))
      .filter((tag) => isSameReleaseLine(currentTag, tag, pgMajor));

    if (comparableTags.length === 0) {
      return { latest: null, url: null };
    }

    const latestComparable = comparableTags.reduce((best, candidate) => {
      const comparison = compareTagVersions(best, candidate);
      return comparison !== null && comparison > 0 ? candidate : best;
    });

    return {
      latest: latestComparable,
      url: `https://github.com/${repoPath}/releases/tag/${latestComparable}`,
    };
  };
  const fallbackToLsRemote = async (): Promise<{ latest: string | null; url: string | null }> => {
    const proc = Bun.spawn(["git", "ls-remote", "--tags", "--refs", repository], {
      stdout: "pipe",
      stderr: "pipe",
    });

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    if (exitCode !== 0) {
      console.error(
        `${colors.red}Error reading tags via git ls-remote (${repoPath}):${colors.reset} ${stderr.trim()}`
      );
      return { latest: null, url: null };
    }

    const comparableTags = stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => line.split(/\s+/)[1] ?? "")
      .map((ref) => ref.replace("refs/tags/", ""))
      .filter((tag) => tag.length > 0)
      .filter((tag) => canUseCandidateTag(currentTag, tag))
      .filter((tag) => isSameReleaseLine(currentTag, tag, pgMajor));

    if (comparableTags.length === 0) {
      return { latest: null, url: null };
    }

    const latestComparable = comparableTags.reduce((best, candidate) => {
      const comparison = compareTagVersions(best, candidate);
      return comparison !== null && comparison > 0 ? candidate : best;
    });

    return {
      latest: latestComparable,
      url: `https://github.com/${repoPath}/releases/tag/${latestComparable}`,
    };
  };
  const fallbackToComparableTags = async (): Promise<{
    latest: string | null;
    url: string | null;
    fallbackSource: "tags-api" | "git-ls-remote" | null;
  }> => {
    const tagsApiResult = await fallbackToTagsApi();
    if (tagsApiResult.latest !== null) {
      return { ...tagsApiResult, fallbackSource: "tags-api" };
    }

    const lsRemoteResult = await fallbackToLsRemote();
    if (lsRemoteResult.latest !== null) {
      return { ...lsRemoteResult, fallbackSource: "git-ls-remote" };
    }

    return { latest: null, url: null, fallbackSource: null };
  };

  try {
    const response = await fetch(`https://api.github.com/repos/${repoPath}/releases/latest`, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "aza-pg-version-checker",
      },
    });

    if (!response.ok) {
      // No releases published or API unavailable/rate-limited: use comparable tags.
      const tagsFallback = await fallbackToComparableTags();
      return {
        latest: tagsFallback.latest,
        url: tagsFallback.url,
        usedTagsFallback: tagsFallback.latest !== null,
        fallbackSource: tagsFallback.fallbackSource,
      };
    }

    const data = (await response.json()) as GitHubRelease;
    // Some monorepos publish release tags for other packages. If tag family
    // differs, prefer a comparable git tag for this extension.
    if (!isSameReleaseLine(currentTag, data.tag_name, pgMajor)) {
      const tagsFallback = await fallbackToComparableTags();
      if (tagsFallback.latest !== null) {
        return {
          latest: tagsFallback.latest,
          url: tagsFallback.url,
          usedTagsFallback: true,
          fallbackSource: tagsFallback.fallbackSource,
        };
      }
    }

    return {
      latest: data.tag_name,
      url: data.html_url,
      usedTagsFallback: false,
      fallbackSource: null,
    };
  } catch (err) {
    const tagsFallback = await fallbackToComparableTags();
    if (tagsFallback.latest !== null) {
      return {
        latest: tagsFallback.latest,
        url: tagsFallback.url,
        usedTagsFallback: true,
        fallbackSource: tagsFallback.fallbackSource,
      };
    }
    console.error(`${colors.red}Error fetching ${repoPath}:${colors.reset}`, err);
    return { latest: null, url: null, usedTagsFallback: false, fallbackSource: null };
  }
}

async function checkExtensionUpdates(
  entry: Pick<ManifestEntry, "name" | "source" | "enabled" | "nix">
): Promise<UpdateInfo | null> {
  const { name, source } = entry;
  // An unshipped entry kept building (nix.buildUnshipped) is updated like a shipped one: its build runs every round,
  // and letting it fall behind defeats keeping it ready to ship. So its update counts as work (exit 1).
  const enabled = (entry.enabled ?? true) || entry.nix?.buildUnshipped === true;

  // Skip built-in extensions
  if (source.type === "builtin") {
    return null;
  }

  // Handle git-ref (commit-based) extensions
  if (source.type === "git-ref") {
    const { head, error } = await checkGitRefHead(source.repository);
    const updateAvailable = head !== null ? !refsPointToSameCommit(source.ref, head) : false;
    const notes =
      head === null
        ? `Could not resolve remote HEAD${error ? `: ${error}` : ""}`
        : updateAvailable
          ? "Update available: remote HEAD differs from pinned commit"
          : "Pinned commit matches remote HEAD";

    return {
      name,
      current: source.ref,
      latest: head,
      updateAvailable,
      source: source.repository,
      sourceType: "git-ref",
      releaseUrl: null,
      notes,
      enabled,
    };
  }

  // Handle git-tag extensions
  if (source.type === "git") {
    const { latest, url, usedTagsFallback, fallbackSource } = await checkGitHubRelease(
      source.repository,
      source.tag,
      source.pgMajorTags ? Number.parseInt(MANIFEST_METADATA.pgVersion, 10) : undefined
    );

    if (latest === null) {
      return {
        name,
        current: source.tag,
        latest: null,
        updateAvailable: false,
        source: source.repository,
        sourceType: "git",
        releaseUrl: null,
        notes: "Could not fetch latest release from GitHub",
        enabled,
      };
    }

    const comparison = compareTagVersions(source.tag, latest);
    const updateAvailable = comparison !== null ? comparison > 0 : latest !== source.tag;
    let notes = updateAvailable ? "Update available!" : "Up to date";

    if (!canUseCandidateTag(source.tag, latest) && latest !== source.tag) {
      notes = "Latest discovered tag is pre-release; current pin is stable";
    } else if (comparison !== null && comparison < 0) {
      notes = "Latest discovered tag is older than current pin";
    } else if (comparison === null && latest !== source.tag) {
      notes = "Latest tag family differs from current pin - manual review needed";
    } else if (comparison === 0 && latest !== source.tag) {
      notes = "Equivalent version via alternate tag format";
    }

    if (usedTagsFallback && !updateAvailable) {
      const fallbackLabel =
        fallbackSource === "git-ls-remote" ? "git ls-remote tags" : "GitHub tags API";
      notes = `${notes}; resolved using ${fallbackLabel}`;
    }

    return {
      name,
      current: source.tag,
      latest,
      updateAvailable,
      source: source.repository,
      sourceType: "git",
      releaseUrl: url,
      notes,
      enabled,
    };
  }

  return null;
}

/**
 * Container images the stacks and deployments run or tell operators to run. An image's version lives only in the
 * files that pin it, so nothing else would ever report one as outdated; each is checked like an extension against
 * the GitHub repository whose release tags name its versions. Docker image names do not say which repository that
 * is, hence this table. Wrapper releases can lag published images: `tags` selects the registry in that case.
 * An image missing from it is reported as "could not check", never skipped. Use registry tags when a release has
 * several image variants. The pinned tag's shape keeps the check on the selected variant.
 */
/**
 * How to find each pinned image's upstream releases. `branch` and `base` cover a pin on upstream's own unreleased build
 * (/update §5.6 "Vulnerable companion": taken only when its release scans worse and the branch differs from it only in
 * dependencies). Such a tag names no version, so the pin is compared as if it were `base`, the release the build is
 * newer than: any later release reports an update, which is the cue to move back to a released tag. Set `base` when
 * pinning the branch; it stays true until the pin moves.
 */
const IMAGE_SOURCES: Record<
  string,
  { repository: string; tags?: "registry"; branch?: string; base?: string }
> = {
  // Local Nix: its tag must equal CI's (the nix_version in install-nix-action's install-nix.sh), see /update.
  "nixos/nix": { repository: "https://github.com/NixOS/nix", tags: "registry" },
  "oven/bun": { repository: "https://github.com/oven-sh/bun", tags: "registry" },
  // CloudNativePG rebuilds each PgBouncer release on patched Debian about weekly, as a new timestamped tag
  // (1.26.1-<UTC stamp>-trixie): only the registry's tags show those rebuilds, the GitHub releases do not.
  "cloudnative-pg/pgbouncer": {
    repository: "https://github.com/cloudnative-pg/pgbouncer-containers",
    tags: "registry",
  },
  // v0.12.1's Go dependencies carry fixable HIGH CVEs; master differs from it only in dependency and Go bumps.
  "prometheuscommunity/pgbouncer-exporter": {
    repository: "https://github.com/prometheus-community/pgbouncer_exporter",
    branch: "master",
    base: "v0.12.1",
  },
  "prometheuscommunity/postgres-exporter": {
    repository: "https://github.com/prometheus-community/postgres_exporter",
  },
  "prom/prometheus": { repository: "https://github.com/prometheus/prometheus" },
  "grafana/grafana": { repository: "https://github.com/grafana/grafana", tags: "registry" },
};

// A newer release takes priority. For a current tag, compare what Docker actually pulls.
export function withImageDigest(row: UpdateInfo, ref: string, digest: string): UpdateInfo {
  if (row.updateAvailable || row.latest === null) return row;
  const [tag, pinned] = ref.split("@");
  if (!/^sha256:[a-f0-9]{64}$/.test(digest))
    return {
      ...row,
      latest: null,
      notes: `Could not resolve the index digest for ${tag}: ${digest || "empty result"}`,
    };
  if (digest === pinned) return row;
  return {
    ...row,
    current: ref,
    latest: `${tag}@${digest}`,
    updateAvailable: true,
    notes: "Review and scan the registry build before pinning its digest",
  };
}

async function checkImagePin(row: UpdateInfo, ref: string, files: string[]): Promise<UpdateInfo> {
  if (!row.updateAvailable && row.latest !== null) {
    // Supplying the digest here would inspect the old build even after a tag moves.
    const result = await inspectDigest(ref.split("@")[0]!);
    row = withImageDigest(
      row,
      ref,
      result.exitCode === 0
        ? result.text().trim()
        : `inspect exited ${result.exitCode}: ${result.stderr.toString().trim()}`
    );
  }
  return { ...row, files, notes: `${row.notes} (pinned in ${files.join(", ")})` };
}

const RegistryTagList = type({ tags: "string[] | null" });
const RegistryToken = type({ "token?": "string", "access_token?": "string" });

/**
 * Every tag of `host/repo`, read through the OCI distribution API (`GET /v2/<repo>/tags/list`), which Docker Hub,
 * GHCR and Quay all serve behind the same anonymous Bearer handshake: a 401 names the token realm in
 * WWW-Authenticate. One reader covers every registry, so moving a companion to another registry needs no new code.
 * Returns an error string instead of a partial list: a truncated enumeration would report a stale pin as current.
 */
async function registryTags(host: string, repo: string): Promise<string[] | string> {
  const api = host === "docker.io" ? "registry-1.docker.io" : host;
  const name = host === "docker.io" && !repo.includes("/") ? `library/${repo}` : repo;
  const get = (url: string, token?: string) =>
    fetch(url, {
      signal: AbortSignal.timeout(15_000),
      headers: token === undefined ? {} : { Authorization: `Bearer ${token}` },
    });
  let url = `https://${api}/v2/${name}/tags/list?n=1000`;
  let token: string | undefined;
  const tags: string[] = [];
  try {
    for (let page = 1; page <= 20; page++) {
      let response = await get(url, token);
      if (response.status === 401 && token === undefined) {
        const challenge = response.headers.get("www-authenticate") ?? "";
        const field = (k: string) => new RegExp(`${k}="([^"]*)"`).exec(challenge)?.[1];
        const realm = field("realm");
        if (realm === undefined) return `no token realm in 401 challenge: ${challenge}`;
        const tokenUrl = new URL(realm);
        const service = field("service");
        if (service !== undefined) tokenUrl.searchParams.set("service", service);
        tokenUrl.searchParams.set("scope", field("scope") ?? `repository:${name}:pull`);
        const t = RegistryToken(await (await get(tokenUrl.href)).json());
        if (t instanceof type.errors) return `token response: ${t.summary}`;
        token = t.token ?? t.access_token;
        if (token === undefined) return "token response carried no token";
        response = await get(url, token);
      }
      if (!response.ok) return `registry returned HTTP ${response.status}`;
      const data = RegistryTagList(await response.json());
      if (data instanceof type.errors) return data.summary;
      tags.push(...(data.tags ?? []));
      // Distribution-spec pagination: a Link header names the next page, relative to the registry.
      const next = /<([^>]+)>;\s*rel="next"/.exec(response.headers.get("link") ?? "")?.[1];
      if (next === undefined) return tags;
      url = new URL(next, `https://${api}`).href;
    }
    return "registry exceeded 20 pages of tags; inspect the catalog before raising the bound";
  } catch (error) {
    return String(error);
  }
}

async function checkRegistryImage(
  host: string,
  repo: string,
  current: string,
  repository: string
): Promise<UpdateInfo> {
  // Registry publication and wrapper releases are independent; only published image tags establish what operators
  // can pull, and a rebuild that patches the base without a new component version appears only as a new tag.
  const base = {
    name: repo,
    current,
    source: `${host}/${repo}`,
    sourceType: "git" as const,
    enabled: true,
  };
  const unavailable = (reason: string): UpdateInfo => ({
    ...base,
    latest: null,
    updateAvailable: false,
    releaseUrl: null,
    notes: `Could not check published image tags: ${reason}`,
  });
  const tags = await registryTags(host, repo);
  if (typeof tags === "string") return unavailable(tags);
  let latest: string | null = null;
  for (const name of tags) {
    if (
      !hasSameTagShape(current, name) ||
      !canUseCandidateTag(current, name) ||
      compareTagVersions(current, name) === null
    )
      continue;
    if (latest === null || (compareTagVersions(latest, name) ?? 0) > 0) latest = name;
  }
  if (latest === null) return unavailable(`no tags comparable with ${current}`);
  return {
    ...base,
    latest,
    updateAvailable: (compareTagVersions(current, latest) ?? 0) > 0,
    releaseUrl: repository,
    notes: "Latest compatible published image tag; verify the bundled binary separately",
  };
}

function printTable(updates: UpdateInfo[]) {
  console.log("");
  console.log("============================================================");
  console.log("  Extension Update Check Results");
  console.log("============================================================");
  console.log("");

  // Group by update status
  const withUpdates = updates.filter((u) => u.updateAvailable && u.enabled);
  const gitRefs = updates.filter((u) => u.sourceType === "git-ref");
  const upToDate = updates.filter(
    (u) => u.sourceType === "git" && !u.updateAvailable && u.latest !== null && u.enabled
  );
  const disabled = updates.filter((u) => !u.enabled);
  const errors = updates.filter(
    (u) =>
      (u.sourceType === "git" || u.sourceType === "git-ref") &&
      u.latest === null &&
      u.notes.startsWith("Could not")
  );

  if (withUpdates.length > 0) {
    console.log(`${colors.yellow}📦 Updates Available (${withUpdates.length}):${colors.reset}`);
    console.log("");
    for (const update of withUpdates) {
      console.log(`  ${colors.cyan}${update.name.padEnd(25)}${colors.reset}`);
      console.log(
        `    Current:  ${colors.gray}${update.current}${colors.reset}   →   Latest: ${colors.green}${update.latest}${colors.reset}`
      );
      if (update.releaseUrl) {
        console.log(`    Release:  ${colors.blue}${update.releaseUrl}${colors.reset}`);
      }
      if (update.files) console.log(`    Pins:     ${update.files.join(", ")}`);
      console.log("");
    }
  }

  if (gitRefs.length > 0) {
    console.log(`${colors.blue}ℹ️  Commit-Based Extensions (${gitRefs.length}):${colors.reset}`);
    console.log("");
    for (const ref of gitRefs) {
      console.log(`  ${colors.cyan}${ref.name.padEnd(25)}${colors.reset}`);
      const statusColor = ref.updateAvailable ? colors.yellow : colors.gray;
      console.log(`    Pinned:   ${colors.gray}${ref.current}${colors.reset}`);
      if (ref.latest !== null) {
        console.log(`    HEAD:     ${statusColor}${ref.latest}${colors.reset}`);
      }
      console.log(`    ${colors.gray}${ref.notes}${colors.reset}`);
      console.log("");
    }
  }

  if (upToDate.length > 0) {
    console.log(`${colors.green}✅ Up to Date (${upToDate.length}):${colors.reset}`);
    console.log(
      "  " +
        upToDate
          .map((u) => u.name)
          .join(", ")
          .match(/.{1,70}(\s|$)/g)
          ?.join("\n  ")
    );
    console.log("");
  }

  if (disabled.length > 0) {
    console.log(`${colors.gray}⏸️  Disabled (${disabled.length}):${colors.reset}`);
    console.log(
      "  " +
        disabled
          .map((u) => u.name)
          .join(", ")
          .match(/.{1,70}(\s|$)/g)
          ?.join("\n  ")
    );
    console.log("");
  }

  if (errors.length > 0) {
    console.log(`${colors.red}❌ Could Not Check (${errors.length}):${colors.reset}`);
    for (const err of errors) {
      console.log(`  ${colors.cyan}${err.name.padEnd(25)}${colors.reset} - ${err.notes}`);
    }
    console.log("");
  }

  console.log("============================================================");
  console.log("");

  if (withUpdates.length > 0) {
    console.log(`${colors.yellow}Action Required:${colors.reset}`);
    console.log(`  1. Review available updates above`);
    console.log(
      `  2. Edit extension versions in scripts/extensions/manifest-data.ts; image pins at the listed paths`
    );
    console.log(`  3. Run: bun run generate`);
    console.log(`  4. Test and commit changes`);
    console.log("");
  } else if (errors.length === 0) {
    console.log(`${colors.green}All extensions are up to date!${colors.reset}`);
    console.log("");
  } else {
    console.log(
      `${colors.red}Update checks are incomplete; resolve the reported source errors.${colors.reset}`
    );
  }
}

async function main() {
  const args = parseArgs();

  // Progress goes to stderr so stdout carries only the report: with --format=json, stdout must
  // be a bare JSON array that jq and the weekly workflow can parse.
  console.error(
    `${colors.blue}ℹ️  Checking ${MANIFEST_ENTRIES.length} extensions for updates...${colors.reset}`
  );
  console.error("");

  const results: UpdateInfo[] = [];

  for (const entry of MANIFEST_ENTRIES) {
    const update = await checkExtensionUpdates(entry);
    if (update) {
      results.push(update);
    }
  }

  for (const image of await pinnedImages(await workingTreeTrackedFiles())) {
    const upstream = IMAGE_SOURCES[image.repo];
    const pinnedIn = `pinned in ${image.files.join(", ")}`;
    if (image.tag === "") {
      results.push({
        name: image.repo,
        current: "(no tag)",
        latest: null,
        updateAvailable: false,
        source: image.repo,
        sourceType: "git",
        releaseUrl: null,
        notes: `Could not check: image reference has no tag; write it as repo:tag@sha256:… (${pinnedIn})`,
        enabled: true,
        files: image.files,
      });
      continue;
    }
    if (!upstream) {
      results.push({
        name: image.repo,
        current: image.tag,
        latest: null,
        updateAvailable: false,
        source: image.repo,
        sourceType: "git",
        releaseUrl: null,
        notes: `Could not check: no upstream repository for this image; add it to IMAGE_SOURCES in scripts/extensions/check-updates.ts (${pinnedIn})`,
        enabled: true,
        files: image.files,
      });
      continue;
    }
    if (upstream.tags === "registry") {
      const update = await checkRegistryImage(
        image.host,
        image.repo,
        image.tag,
        upstream.repository
      );
      results.push(await checkImagePin(update, image.ref, image.files));
      continue;
    }
    const onBranch = upstream.branch !== undefined && image.tag === upstream.branch;
    if (onBranch && upstream.base === undefined)
      throw new Error(
        `IMAGE_SOURCES["${image.repo}"]: a branch pin needs base (the release it is newer than)`
      );
    const compared = onBranch ? upstream.base! : image.tag;
    const update = await checkExtensionUpdates({
      name: image.repo,
      source: { type: "git", repository: upstream.repository, tag: compared },
      enabled: true,
    });
    if (update)
      results.push(
        await checkImagePin(
          {
            ...update,
            current: onBranch ? `${image.tag} (after ${upstream.base})` : image.tag,
          },
          image.ref,
          image.files
        )
      );
  }

  // The checkers come from flake.nix (scripts/nix/tools.ts), so their versions follow nixpkgs, which can trail an
  // upstream release; an outdated row means bump nixpkgs or override the output in flake.nix.
  const versions = await toolVersions();
  for (const tool of TOOL_NAMES) {
    const { repository, tagPrefix } = TOOLS[tool];
    if (typeof versions === "string") {
      results.push({
        name: tool,
        current: "(unknown)",
        latest: null,
        updateAvailable: false,
        source: "flake.nix",
        sourceType: "git",
        releaseUrl: null,
        notes: `Could not read the flake's tool versions: ${versions}`,
        enabled: true,
      });
      continue;
    }
    const update = await checkExtensionUpdates({
      name: tool,
      source: { type: "git", repository, tag: `${tagPrefix}${versions[tool]}` },
      enabled: true,
    });
    if (update)
      results.push({ ...update, current: versions[tool], notes: `${update.notes} (flake.nix)` });
  }

  if (args.format === "json") {
    console.log(JSON.stringify(results, null, 2));
  } else {
    printTable(results);
  }

  // Exit with 1 if any enabled extensions have updates
  if (results.some((r) => r.latest === null && r.notes.startsWith("Could not"))) process.exit(2);
  const hasUpdates = results.some((r) => r.updateAvailable && r.enabled);
  process.exit(hasUpdates ? 1 : 0);
}

if (import.meta.main) {
  await main();
}
