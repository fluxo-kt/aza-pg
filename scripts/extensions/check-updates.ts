#!/usr/bin/env bun
/**
 * Check Extension Updates
 *
 * Queries upstream sources for all extensions to detect available updates.
 * - Checks complete Git tag inventories and published registry tags
 * - Checks git-ref extensions against remote HEAD commit
 * - Outputs JSON report of available updates
 *
 * Usage:
 *   bun scripts/extensions/check-updates.ts [--release] [--format=json|table]
 *
 * Exit codes:
 *   0 - All selected pins are current
 *   1 - At least one selected pin needs an update
 *   2 - Error occurred
 */

import { type } from "arktype";
import { MANIFEST_ENTRIES, MANIFEST_METADATA } from "./manifest-data";
import type { SourceSpec } from "./manifest-data";
import { workingTreeTrackedFiles } from "../utils/git-files";
import { pinnedImages, type PinnedImage } from "../utils/stack-images";
import { inspectDigest } from "../utils/docker";
import { TOOLS, TOOL_NAMES, toolVersions } from "../nix/tools";

import { summarizeUpdates, type UpdateInfo } from "./update-report";
import { getErrorMessage } from "../utils/errors";
export type { UpdateInfo } from "./update-report";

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

interface ParsedTagVersion {
  prefix: string;
  segments: number[];
}

const MIN_COMMIT_PREFIX_LENGTH = 7;
const COMMIT_SHA_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

export function isPreReleaseTag(tag: string): boolean {
  return /(?:^|[^a-z])(alpha|beta|rc|preview|pre|dev|nightly|snapshot)(?:[^a-z]|$)/i.test(tag);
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
  // Prefer the last dotted, underscored or hyphenated version over isolated
  // digits in a package name (wal2json) or packaging suffix (-p10).
  let last: RegExpExecArray | undefined;
  let version: RegExpExecArray | undefined;
  for (const match of tag.matchAll(/\d+(?:[._-]\d+)*/g)) {
    last = match;
    if (/[._-]/.test(match[0])) version = match;
  }
  const selected = version ?? last;
  if (!selected) return null;
  const { 0: versionChunk, index } = selected;
  const segments = versionChunk.split(/[._-]/).map(Number);

  // Wrapper rebuilds can patch the image without changing its component version.
  const packagingRevision = /^-p(\d+)$/.exec(tag.slice(index + versionChunk.length))?.[1];
  if (packagingRevision !== undefined) segments.push(Number.parseInt(packagingRevision, 10));
  if (!segments.every(Number.isSafeInteger)) return null;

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
  const [commit, ref, extra] = stdout.trim().split(/\s+/);
  return ref === "HEAD" && extra === undefined && commit && COMMIT_SHA_PATTERN.test(commit)
    ? commit.toLowerCase()
    : null;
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

async function readRemote(command: string[], signal: AbortSignal) {
  const proc = Bun.spawn(command, {
    stdout: "pipe",
    stderr: "pipe",
    signal,
    env: { ...Bun.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" },
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exit !== 0) throw new Error(stderr.trim() || `${command[0]} exited ${exit}`);
  return stdout;
}

export function latestCompatibleTag(
  current: string,
  tags: Iterable<string>,
  { pgMajor, registry }: { pgMajor?: number; registry?: boolean } = {}
): string | null {
  // A monorepo's newest tag may describe a different package or PostgreSQL major.
  // Rank only eligible tags, with no ordering assumption about the source.
  const pin = parseTagVersion(current);
  if (!pin) return null;
  let latest: string | null = null;
  let best: number[] | undefined;
  const stable = !isPreReleaseTag(current);
  for (const tag of tags) {
    if (registry && !hasSameTagShape(current, tag)) continue;
    if (stable && isPreReleaseTag(tag)) continue;
    const candidate = parseTagVersion(tag);
    if (!candidate || candidate.prefix !== pin.prefix) continue;
    // pgaudit publishes a distinct line per server major. A higher major
    // must not hide a patch for the server we actually ship.
    if (pgMajor !== undefined && candidate.segments[0] !== pgMajor) continue;
    const order = best ? compareSegments(candidate.segments, best) : 1;
    if (order > 0 || (order === 0 && tag === current)) {
      latest = tag;
      best = candidate.segments;
    }
  }
  return latest;
}

const GitHubTags = type({ name: "string > 0" }).array();

export async function gitTags(repository: string): Promise<string[]> {
  // The releases/latest endpoint can lag a stable tag. One Git advertisement
  // covers every release line without spending a GitHub API request per page.
  try {
    const refs = await readRemote(
      ["git", "ls-remote", "--tags", "--refs", repository],
      AbortSignal.timeout(20_000)
    );
    if (!refs.trim()) return [];
    return refs
      .trimEnd()
      .split("\n")
      .map((line) => {
        const [sha, ref, extra] = line.split("\t");
        if (
          !sha ||
          !COMMIT_SHA_PATTERN.test(sha) ||
          !ref?.startsWith("refs/tags/") ||
          extra !== undefined
        )
          throw new Error("Invalid git ls-remote tag");
        return ref.slice("refs/tags/".length);
      });
  } catch (gitError) {
    // Networks may allow REST but block Git. A partial page set cannot establish currency.
    const path = repository
      .match(/^https:\/\/github\.com\/([^/]+\/[^/]+)$/)?.[1]
      ?.replace(/\.git$/, "");
    if (!path) throw gitError;
    const tags: string[] = [];
    const signal = AbortSignal.timeout(20_000);
    for (let page = 1; ; page++) {
      const response = await fetch(
        `https://api.github.com/repos/${path}/tags?per_page=100&page=${page}`,
        { signal }
      );
      // The anonymous quota is shared by the host. Let gh handle credentials
      // and pagination, discarding the partial anonymous snapshot on retry.
      if ((response.status === 403 || response.status === 429) && Bun.which("gh")) {
        const output = await readRemote(
          [
            "gh",
            "api",
            "--hostname",
            "github.com",
            "--paginate",
            "--slurp",
            `repos/${path}/tags?per_page=100`,
          ],
          signal
        );
        return GitHubTags.array()
          .assert(JSON.parse(output))
          .flatMap((chunk) => chunk.map((tag) => tag.name));
      }
      if (!response.ok)
        throw new Error(
          `${getErrorMessage(gitError)}. GitHub tags page ${page}: HTTP ${response.status}`
        );
      for (const tag of GitHubTags.assert(await response.json())) tags.push(tag.name);
      if (!response.headers.get("link")?.includes('rel="next"')) return tags;
      signal.throwIfAborted();
    }
  }
}

function unavailable(name: string, current: string, source: string, reason: string): UpdateInfo {
  return {
    name,
    current,
    source,
    sourceType: "git",
    enabled: true,
    latest: null,
    updateAvailable: false,
    releaseUrl: null,
    notes: `Could not check: ${reason}`,
  };
}

async function checkGit(
  name: string,
  source: Exclude<SourceSpec, { type: "builtin" }>,
  enabled = true
): Promise<UpdateInfo> {
  const { repository } = source;
  const current = source.type === "git" ? source.tag : source.ref;
  const base = { name, current, source: repository, sourceType: source.type, enabled };
  try {
    if (source.type === "git-ref") {
      const latest = parseLsRemoteHeadOutput(
        await readRemote(["git", "ls-remote", repository, "HEAD"], AbortSignal.timeout(20_000))
      );
      if (!latest) throw new Error("Missing or invalid remote HEAD");
      const updateAvailable = !refsPointToSameCommit(current, latest);
      return {
        ...base,
        latest,
        updateAvailable,
        releaseUrl: null,
        notes: updateAvailable
          ? "Remote HEAD differs from pinned commit"
          : "Pinned commit matches remote HEAD",
      };
    }
    const latest = latestCompatibleTag(current, await gitTags(repository), {
      pgMajor: source.pgMajorTags ? Number.parseInt(MANIFEST_METADATA.pgVersion, 10) : undefined,
    });
    if (!latest) throw new Error(`No compatible tags for ${current}`);
    const order = compareTagVersions(current, latest)!;
    return {
      ...base,
      latest,
      updateAvailable: order > 0,
      releaseUrl: `${repository.replace(/\.git$/, "")}/releases/tag/${latest}`,
      notes:
        order > 0
          ? "New compatible tag"
          : order < 0
            ? "Latest compatible tag is older than the pin"
            : "Up to date",
    };
  } catch (error) {
    return { ...unavailable(name, current, repository, String(error)), ...base };
  }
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
  { repository: string; tags?: "registry"; branch?: { tag: string; base: string } }
> = {
  // Local Nix: its tag must equal CI's (the nix_version in install-nix-action's install-nix.sh), see /update.
  "nixos/nix": { repository: "https://github.com/NixOS/nix", tags: "registry" },
  "oven/bun": { repository: "https://github.com/oven-sh/bun", tags: "registry" },
  // Follow published versions and base rebuilds under the same PgBouncer tag. CloudNativePG's Debian build of the same
  // version also has every tool our entrypoint and health check call, but runs as uid 998: moving there locks existing
  // single-VPS operators out of the lookup.txt they own as uid 70. Move only for a finding PgBouncer itself can reach.
  "icoretech/pgbouncer-docker": {
    repository: "https://github.com/icoretech/pgbouncer-docker",
    tags: "registry",
  },
  // v0.12.1's Go dependencies carry fixable HIGH CVEs. Review the branch diff for runtime changes before repinning.
  "prometheuscommunity/pgbouncer-exporter": {
    repository: "https://github.com/prometheus-community/pgbouncer_exporter",
    branch: { tag: "master", base: "v0.12.1" },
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
      const target = new URL(next, url);
      // The token belongs to this registry. Never forward it to a pagination target elsewhere.
      if (target.origin !== `https://${api}`) return "registry changed origin during pagination";
      url = target.href;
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
  const tags = await registryTags(host, repo);
  const latest =
    typeof tags === "string" ? null : latestCompatibleTag(current, tags, { registry: true });
  if (!latest)
    return unavailable(
      repo,
      current,
      base.source,
      typeof tags === "string" ? tags : `No published tags comparable with ${current}`
    );
  return {
    ...base,
    latest,
    updateAvailable: (compareTagVersions(current, latest) ?? 0) > 0,
    releaseUrl: repository,
    notes: "Latest compatible published image tag; verify the bundled binary separately",
  };
}

function printTable({
  rows: updates,
  due: withUpdates,
  failed: errors,
}: ReturnType<typeof summarizeUpdates>) {
  console.log("");
  console.log("============================================================");
  console.log("  Extension Update Check Results");
  console.log("============================================================");
  console.log("");

  // Group by update status
  const gitRefs = updates.filter((u) => u.sourceType === "git-ref");
  const upToDate = updates.filter(
    (u) => u.sourceType === "git" && !u.updateAvailable && u.latest !== null && u.enabled
  );
  const disabled = updates.filter((u) => !u.enabled);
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
    console.log(`${colors.green}All selected pins are current.${colors.reset}`);
    console.log("");
  } else {
    console.log(
      `${colors.red}Update checks are incomplete; resolve the reported source errors.${colors.reset}`
    );
  }
}

async function checkImage({ repo, host, tag, ref, files }: PinnedImage): Promise<UpdateInfo> {
  const upstream = IMAGE_SOURCES[repo];
  try {
    if (!tag) throw new Error("Write the image as repo:tag@sha256:…");
    if (!upstream)
      throw new Error(
        "Add the upstream repository to IMAGE_SOURCES in scripts/extensions/check-updates.ts"
      );
    // A branch build supersedes its base release until a newer release is published.
    const base = upstream.branch?.tag === tag ? upstream.branch.base : undefined;
    const row =
      upstream.tags === "registry"
        ? await checkRegistryImage(host, repo, tag, upstream.repository)
        : await checkGit(repo, { type: "git", repository: upstream.repository, tag: base ?? tag });
    if (base) {
      row.current = tag;
      if (row.latest === base) row.latest = tag;
      row.notes += ` (branch after ${base})`;
    }
    return await checkImagePin(row, ref, files);
  } catch (error) {
    return {
      ...unavailable(
        repo,
        tag || "(no tag)",
        repo,
        `${getErrorMessage(error)} (pinned in ${files.join(", ")})`
      ),
      files,
    };
  }
}

export function* extensionPins(scope: "maintenance" | "release") {
  // Exclude before dispatch so an unavailable disabled source cannot block publication.
  for (const { name, source, enabled = true } of MANIFEST_ENTRIES) {
    if (source.type === "builtin" || (scope === "release" && !enabled)) continue;
    yield { name, source, enabled };
  }
}

export async function collectUpdates(
  scope: "maintenance" | "release" = "maintenance"
): Promise<UpdateInfo[]> {
  // Start independent inventories together. A failed flake evaluation affects
  // only the tools, while a failed file inventory leaves the image set unknown.
  const versions = toolVersions().catch((error: unknown) => String(error));
  const images = await pinnedImages(await workingTreeTrackedFiles());
  if (!images.length) throw new Error("No pinned images found. Check the tracked image inventory.");
  const jobs: (() => Promise<UpdateInfo>)[] = [];
  for (const { name, source, enabled } of extensionPins(scope)) {
    jobs.push(() => checkGit(name, source, enabled));
  }
  for (const image of images) jobs.push(() => checkImage(image));
  for (const tool of TOOL_NAMES) {
    jobs.push(async () => {
      const pins = await versions;
      if (typeof pins === "string") return unavailable(tool, "(unknown)", "flake.nix", pins);
      const { repository, tagPrefix } = TOOLS[tool];
      const row = await checkGit(tool, { type: "git", repository, tag: tagPrefix + pins[tool] });
      return { ...row, current: pins[tool], notes: `${row.notes} (flake.nix)` };
    });
  }

  // Bound simultaneous Git and Docker children as in registry retention. Assign
  // slots before awaiting so slow sources cannot reorder or drop report rows.
  const results: UpdateInfo[] = [];
  const pending = jobs.entries();
  console.error(`Checking ${jobs.length} extension, image and tool pins...`);
  await Promise.all(
    Array.from({ length: Math.min(4, jobs.length) }, async () => {
      for (const [index, check] of pending) {
        const row = await check();
        results[index] = row;
        if (row.latest === null || row.updateAvailable)
          console.error(`${row.name}: ${row.latest ?? row.notes}`);
      }
    })
  );
  return results;
}

async function main() {
  const args = Bun.argv.slice(2);
  const release = args[0] === "--release";
  if (release) args.shift();
  const [format = "--format=table", ...rest] = args;
  if (rest.length || (format !== "--format=table" && format !== "--format=json"))
    throw new Error(
      "Usage: bun scripts/extensions/check-updates.ts [--release] [--format=json|table]"
    );
  const report = summarizeUpdates(await collectUpdates(release ? "release" : "maintenance"));
  if (format === "--format=json") {
    console.log(JSON.stringify(report.rows, null, 2));
  } else {
    printTable(report);
  }
  process.exitCode = report.exitCode;
}

if (import.meta.main) {
  await main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 2;
  });
}
