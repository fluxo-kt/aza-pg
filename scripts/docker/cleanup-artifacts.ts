#!/usr/bin/env bun
/**
 * Reclaims aza-pg-attributable Docker artifacts left by builds/tests — and NOTHING else.
 *
 * Safe on a shared, multi-project host because attribution uses aza-pg's OWN identity markers;
 * another project's images/volumes can never match:
 *   - images:  dangling images whose OCI label `org.opencontainers.image.title` starts with "aza-pg"
 *              (set in nix/image.nix).
 *   - test leftovers: containers, volumes, networks and labelled archive tags named by a test whose creating process has exited
 *              (sweepOrphanedTestResources in utils/docker.ts; the name carries that pid).
 *
 * Volumes are only REPORTED, never removed: dangling anonymous volumes whose PGDATA `postgresql.auto.conf` contains
 * `app.aza_pg_custom` (ALTER SYSTEM-set by docker-entrypoint-initdb.d/00-aza-pg-settings.sh). That marker proves the
 * aza-pg image made the volume, not that a test did: an operator who ran the image with `docker run` and later
 * `docker rm` without -v leaves an identical volume holding a real database. Tests create no such volumes (they put
 * PGDATA on tmpfs — TEST_SERVER in utils/docker.ts — or use named volumes they remove), so a reported volume is
 * either an old leak or someone's data, and only a person can tell which.
 *
 * NEVER prunes by type (no `docker image/volume/system prune`): a blunt prune would also delete
 * other projects' orphaned artifacts. Every removal here is positively attributed to aza-pg.
 *
 * This script reclaims artifacts the build inherently leaves behind
 * (superseded images when a tag is rebuilt; `bun run build` already removes those itself).
 *
 * Usage: bun scripts/docker/cleanup-artifacts.ts [--dry-run]
 */

import { dockerRun, isDockerDaemonRunning, sweepOrphanedTestResources } from "../utils/docker";
import { formatSize, info, section, success, warning } from "../utils/logger";

const AZA_IMAGE_TITLE_PREFIX = "aza-pg";
const AZA_VOLUME_MARKER = "app.aza_pg_custom";
const VOLUME_PROBE_BATCH = 30;

const DRY_RUN = Bun.argv.includes("--dry-run");

/** Lines of `docker ... -q` output, trimmed and empties dropped. */
export function ids(output: string): string[] {
  return output
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

// --- Pure attribution decisions (no IO) — these decide what gets DELETED, so they are unit-tested
// in cleanup-artifacts.test.ts against the "never match a foreign project" safety property. ---

/**
 * True iff an image's OCI title marks it as an aza-pg build. Uses startsWith (anchored), NOT
 * includes: a foreign project whose name merely contains "aza-pg" (e.g. "my-aza-pg-fork") must NOT
 * match. aza-pg's own title is "aza-pg PostgreSQL <ver>" (nix/image.nix).
 */
export function isAzaImageTitle(title: string | undefined): boolean {
  return !!title && title.startsWith(AZA_IMAGE_TITLE_PREFIX);
}

/** Parse the `title|size` line emitted by `docker image inspect --format`. */
// tagged: some name still refers to the image. Unmeasured: on a containerd image store the untagged record a moved tag
// leaves shares its ID with images other names still hold, so rmi by that ID deletes them too (CI lost aza-pg-ci:test so).
// Anything but a literal 0 counts as tagged, so a malformed line never selects an image.
export function parseImageInspectLine(output: string): {
  title: string | undefined;
  size: number;
  tagged: boolean;
} {
  const [title, sizeStr, tagCount] = output.trim().split("|");
  return { title: title || undefined, size: Number(sizeStr) || 0, tagged: tagCount !== "0" };
}

/**
 * Map the volume-probe output (one batch index per line, for volumes carrying the marker) back to
 * volume ids. Guards against malformed/out-of-range indices so a parsing glitch can never select a
 * volume the probe did not positively mark.
 */
export function parseVolumeProbeMatches(probeOutput: string, batch: string[]): string[] {
  const matched: string[] = [];
  for (const idx of ids(probeOutput)) {
    const n = Number(idx);
    if (Number.isInteger(n) && batch[n]) matched.push(batch[n]);
  }
  return matched;
}

/**
 * True iff Docker generated the volume's name, i.e. no one named it. `dangling=true` also lists NAMED volumes no
 * container uses — an operator's `postgres_data` after `docker compose down` — and those carry the aza-pg marker
 * too, and the warning tells the reader to `docker volume rm` every listed volume. Docker names anonymous volumes with
 * 64 random hex characters.
 */
export function isAnonymousVolume(name: string): boolean {
  return /^[0-9a-f]{64}$/.test(name);
}

/** Dangling images whose OCI title marks them as aza-pg builds. Returns [id, sizeBytes]. */
async function azaDanglingImages(): Promise<Array<{ id: string; size: number }>> {
  const list = await dockerRun(["images", "-f", "dangling=true", "-q"]);
  if (!list.success) return [];
  const matched: Array<{ id: string; size: number }> = [];
  for (const id of ids(list.output)) {
    const insp = await dockerRun([
      "image",
      "inspect",
      id,
      "--format",
      '{{index .Config.Labels "org.opencontainers.image.title"}}|{{.Size}}|{{len .RepoTags}}',
    ]);
    if (!insp.success) continue;
    const { title, size, tagged } = parseImageInspectLine(insp.output);
    if (isAzaImageTitle(title) && !tagged) {
      matched.push({ id, size });
    }
  }
  return matched;
}

/**
 * Dangling anonymous volumes whose PGDATA carries the aza-pg marker (named volumes are never candidates:
 * `isAnonymousVolume`).
 *
 * Probes by mounting batches of volumes read-only into a throwaway alpine container and grepping
 * each volume's `postgresql.auto.conf` for the marker. Read-only mounts are safe even if a volume
 * were in use; dangling volumes are by definition unused.
 */
async function azaDanglingVolumes(): Promise<string[]> {
  const list = await dockerRun(["volume", "ls", "-f", "dangling=true", "-q"]);
  if (!list.success) return [];
  const all = ids(list.output).filter(isAnonymousVolume);
  const matched: string[] = [];

  for (let start = 0; start < all.length; start += VOLUME_PROBE_BATCH) {
    const batch = all.slice(start, start + VOLUME_PROBE_BATCH);
    const mountArgs = batch.flatMap((id, i) => ["-v", `${id}:/m/${i}:ro`]);
    // For each mounted volume dir, locate PGDATA's postgresql.auto.conf and report the index if it
    // contains the aza-pg marker. PG18's image nests PGDATA under /<major>/docker, hence -maxdepth 3.
    // grep -F (fixed string): the marker is a literal and contains a `.`, which as a regex would
    // match any char — this match drives DELETION, so it must be exact, not a pattern.
    const probe =
      'for d in /m/*; do i=$(basename "$d"); ' +
      'f=$(find "$d" -maxdepth 3 -name postgresql.auto.conf 2>/dev/null | head -1); ' +
      `if [ -n "$f" ] && grep -qF ${AZA_VOLUME_MARKER} "$f" 2>/dev/null; then echo "$i"; fi; done`;
    const res = await dockerRun(["run", "--rm", ...mountArgs, "alpine", "sh", "-c", probe]);
    if (!res.success) {
      warning(`Volume probe batch ${start}-${start + batch.length} failed; skipping it`);
      continue;
    }
    matched.push(...parseVolumeProbeMatches(res.output, batch));
  }
  return matched;
}

// No -f: Docker then refuses an image a container still uses, so an operator's stopped container keeps its image.
async function removeImages(images: Array<{ id: string }>): Promise<number> {
  let removed = 0;
  for (const im of images) if ((await dockerRun(["rmi", im.id])).success) removed++;
  return removed;
}

/**
 * Removes the dangling aza-pg images only, leaving volumes alone. `bun run build` calls it
 * after loading a new image: retagging untags the previous build (~1 GB), which nothing else would ever remove.
 */
export async function reclaimDanglingAzaImages(): Promise<string> {
  const images = await azaDanglingImages();
  const removed = await removeImages(images);
  return `${removed}/${images.length} superseded aza-pg image(s), ${formatSize(images.reduce((s, im) => s + im.size, 0))}`;
}

async function main(): Promise<void> {
  section(`aza-pg artifact cleanup${DRY_RUN ? " (dry-run)" : ""}`);

  if (!(await isDockerDaemonRunning())) {
    warning("Docker daemon not running — nothing to clean");
    return;
  }

  const [images, volumes, orphans] = await Promise.all([
    azaDanglingImages(),
    azaDanglingVolumes(),
    sweepOrphanedTestResources(DRY_RUN),
  ]);
  if (orphans.found.length > 0)
    info(
      `${DRY_RUN ? "Would remove" : "Removed"} leftovers of killed test runs: ${orphans.found.join(", ")}`
    );
  if (orphans.remaining.length > 0)
    warning(`Could not remove test leftovers: ${orphans.remaining.join(", ")}`);

  const imageBytes = images.reduce((sum, im) => sum + im.size, 0);
  info(
    `Found: ${images.length} dangling aza-pg image(s) (${formatSize(imageBytes)}), ` +
      `${volumes.length} aza-pg PGDATA volume(s)`
  );

  if (volumes.length > 0)
    warning(
      `Not removed: ${volumes.length} unattached aza-pg data volume(s), each an old test leak or a real database ` +
        `whose container was removed without -v. Inspect one with\n  docker run --rm -v <volume>:/v:ro alpine ls -la /v\n` +
        `and remove the ones you do not need with\n  docker volume rm ${volumes.join(" ")}`
    );

  if (DRY_RUN) {
    for (const im of images) info(`  would remove image  ${im.id} (${formatSize(im.size)})`);
    success("Dry-run complete — no changes made");
    return;
  }

  const removedImages = await removeImages(images);

  success(`Removed ${removedImages}/${images.length} image(s) (${formatSize(imageBytes)})`);
}

// Only run when invoked directly (`bun run cleanup`), not when imported by tests.
if (import.meta.main) await main();
