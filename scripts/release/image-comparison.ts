import { $ } from "bun";
import { type } from "arktype";
import { newestRelease } from "./changelog";
import { decodeRegistryManifest } from "./registry-retention";
import { getUncompressedSize } from "../docker/image-metrics";
import { warning } from "../utils/logger";

function megabyteChange(delta: number): string {
  // Release sizes follow Docker's decimal MB, including changes smaller than one MB.
  return `${delta > 0 ? "+" : delta < 0 ? "−" : ""}${Number((Math.abs(delta) / 1_000_000).toPrecision(3))}MB`;
}

/** Use the dated predecessor, so rerunning an existing release never compares it with itself. */
export function previousRelease(changelog: string, version: string): string | undefined {
  const lines = changelog.split("\n");
  const current = lines.findIndex((line) => line.startsWith(`## [v${version}]`));
  return current < 0 ? undefined : newestRelease(lines.slice(current + 1).join("\n"))?.version;
}

/** Both inputs are rounded Docker display sizes, so their difference is approximate too. */
export function sizeDelta(current: string | undefined, previous: string | undefined): string {
  function bytes(value: string | undefined): number | undefined {
    const match = /^(\d+(?:\.\d+)?)\s*(B|kB|MB|GB|TB)$/.exec(value ?? "");
    if (!match) return undefined;
    return Number(match[1]) * 1000 ** ["B", "kB", "MB", "GB", "TB"].indexOf(match[2] ?? "");
  }
  const before = bytes(previous);
  const after = bytes(current);
  if (before === undefined || after === undefined) return "unavailable";
  const delta = after - before;
  return `≈${megabyteChange(delta)}`;
}

function countReusedLayers(current: readonly string[], previous: readonly string[]): number {
  // Blob identity, independent of layer position, determines whether a pull can reuse content.
  const available = new Set(previous);
  return current.filter((digest) => available.has(digest)).length;
}

async function platformLayers(reference: string) {
  const inspect = async (ref: string) =>
    decodeRegistryManifest(await $`docker buildx imagetools inspect --raw ${ref}`.quiet().json());
  const index = await inspect(reference);
  if (!("manifests" in index)) throw new Error(`Expected a platform index for ${reference}`);
  const repository = reference.split("@")[0];
  const platforms = index.manifests.filter(
    (entry) => entry.platform?.os === "linux" && entry.platform.architecture !== "unknown"
  );
  if (!platforms.length) throw new Error(`No runnable platforms in ${reference}`);
  return new Map(
    await Promise.all(
      platforms.map(async (entry) => {
        const platform = entry.platform;
        if (!platform) throw new Error(`Missing platform for ${entry.digest}`);
        const key = [platform.os, platform.architecture, platform.variant]
          .filter(Boolean)
          .join("/");
        const manifest = await inspect(`${repository}@${entry.digest}`);
        if (!("layers" in manifest) || !manifest.layers.length)
          throw new Error(`No image layers for ${key} in ${reference}`);
        const blobs = [manifest.config, ...manifest.layers];
        if (blobs.some((blob) => blob.size === undefined))
          throw new Error(`Missing compressed blob size for ${key} in ${reference}`);
        return [
          key,
          {
            layers: manifest.layers.map((layer) => layer.digest),
            compressedBytes: blobs.reduce((sum, blob) => sum + (blob.size ?? 0), 0),
          },
        ] as const;
      })
    )
  );
}

/** Preserve byte measurements in notes so later releases can compare without pulling old images. */
export async function imageComparison(
  repository: string,
  digest: string,
  previousVersion: string,
  sizes: { uncompressedSize?: string; uncompressedBytes?: number }
): Promise<string[]> {
  const release = type({ body: "string", url: "string" })(
    await $`gh release view ${`v${previousVersion}`} --repo fluxo-kt/aza-pg --json body,url`
      .quiet()
      .json()
  );
  if (release instanceof type.errors) throw new Error(release.summary);
  const previousDigest = /^- \*\*Digest\*\*: `(sha256:[a-f0-9]{64})`$/m.exec(release.body)?.[1];
  if (!previousDigest) throw new Error("Previous release has no immutable image digest");
  const [current, previous] = await Promise.all([
    platformLayers(`${repository}@${digest}`),
    platformLayers(`${repository}@${previousDigest}`),
  ]);
  const platforms = [...current].sort(([a], [b]) => a.localeCompare(b));
  const approximateSizeChange = () =>
    `${sizeDelta(sizes.uncompressedSize, /^- \*\*Uncompressed Size\*\*: ([0-9.]+(?:B|kB|MB|GB|TB))/m.exec(release.body)?.[1])} (rounded published sizes)`;
  let uncompressedDelta: string;
  if (sizes.uncompressedBytes !== undefined) {
    if (!Number.isSafeInteger(sizes.uncompressedBytes) || sizes.uncompressedBytes < 0)
      throw new Error("Uncompressed size must be a nonnegative integer byte count");
    const recorded = /^- \*\*Uncompressed Size\*\*: .+\(disk usage, (\d+) bytes\)$/m.exec(
      release.body
    )?.[1];
    let before = recorded === undefined ? undefined : Number(recorded);
    try {
      if (before === undefined) {
        // Older notes contain rounded sizes only. Measure the same amd64 du route once.
        const reference = `${repository}@${previousDigest}`;
        await $`docker pull --platform linux/amd64 ${reference}`.quiet();
        before = await getUncompressedSize(reference);
      }
      if (!Number.isSafeInteger(before) || before < 0)
        throw new Error("Previous release has an invalid uncompressed byte count");
      uncompressedDelta = megabyteChange(sizes.uncompressedBytes - before);
    } catch (cause) {
      // Filesystem metrics are independent of registry blob reuse. Keep the evidence already read.
      warning(
        `Using rounded published sizes because the previous image measurement failed (${String(cause)})`
      );
      uncompressedDelta = approximateSizeChange();
    }
  } else uncompressedDelta = approximateSizeChange();
  return [
    `- **Compared with**: [v${previousVersion}](${release.url})`,
    ...platforms.map(([platform, { layers }]) => {
      const before = previous.get(platform);
      return `- **Unchanged layers (${platform})**: ${before ? `${countReusedLayers(layers, before.layers)} of ${layers.length}` : "unavailable (platform absent from previous release)"}`;
    }),
    ...platforms.map(([platform, image]) => {
      const before = previous.get(platform);
      // Bytes come from the same manifest descriptors as promotion's compressed-size metric.
      const delta = before ? image.compressedBytes - before.compressedBytes : undefined;
      return `- **Compressed size change (${platform})**: ${delta === undefined ? "unavailable" : megabyteChange(delta)}`;
    }),
    `- **Uncompressed size change (linux/amd64)**: ${uncompressedDelta}`,
  ];
}
