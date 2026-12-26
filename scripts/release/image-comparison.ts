import { $ } from "bun";
import { formatDockerSize, warning } from "../utils/logger";
import { newestRelease } from "./changelog";
import { runnablePlatforms } from "./verify-sbom";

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

type Blob = { digest: string; size: number };

/** Compressed layers and download size of each platform image, keyed `linux/amd64`. */
async function platformImages(repository: string, digest: string) {
  const inspect = (ref: string) =>
    $`docker buildx imagetools inspect --raw ${`${repository}@${ref}`}`.quiet().json();
  return new Map(
    await Promise.all(
      runnablePlatforms(await inspect(digest)).map(async (entry) => {
        const { config, layers }: { config: Blob; layers: Blob[] } = await inspect(entry.digest);
        return [
          `${entry.platform?.os}/${entry.platform?.architecture}`,
          {
            digest: entry.digest,
            layers: layers.map((layer) => layer.digest),
            bytes: layers.reduce((sum, layer) => sum + layer.size, config.size),
          },
        ] as const;
      })
    )
  );
}

/**
 * Takes the platform image by its own digest: a Docker store holding the index for another platform refuses to run it.
 *
 * Unpacked size of the amd64 image's files, counted inside a throwaway container. `docker image inspect` .Size is the
 * compressed size under the containerd image store (Docker 29's default, as on the CI runners). `du` counts the files
 * whatever the store: root so no unreadable directory is skipped, `-x` so /proc, /sys and /dev are not counted.
 */
async function unpackedBytes(image: string): Promise<number> {
  const du =
    await $`docker run --rm --platform linux/amd64 --network none --user 0 --entrypoint du ${image} -sxb /`
      .quiet()
      .text();
  const bytes = Number.parseInt(du, 10);
  if (!Number.isFinite(bytes)) throw new Error(`du printed no size for ${image}: ${du}`);
  return bytes;
}

/**
 * Size lines for the release notes, compared with the previous release. The image is already public when they are
 * written, so a failed measurement is reported in them instead of stopping the release.
 */
export async function imageDetails(
  repository: string,
  digest: string,
  previousVersion: string | undefined
): Promise<string[]> {
  const lines: string[] = [];
  try {
    const current = await platformImages(repository, digest);
    const amd64 = current.get("linux/amd64");
    if (!amd64) throw new Error(`${digest} has no linux/amd64 image`);
    const unpacked = await unpackedBytes(`${repository}@${amd64.digest}`);
    lines.push(
      `- **Compressed Size**: ${formatDockerSize(amd64.bytes)} (wire transfer)`,
      // The next release reads this byte count back, so it can compare without pulling this image.
      `- **Uncompressed Size**: ${formatDockerSize(unpacked)} (disk usage, ${unpacked} bytes)`,
      `- **Layers**: ${amd64.layers.length}`
    );
    if (!previousVersion) return lines;

    const release: { body: string; url: string } =
      await $`gh release view ${`v${previousVersion}`} --repo fluxo-kt/aza-pg --json body,url`
        .quiet()
        .json();
    const previousDigest = /^- \*\*Digest\*\*: `(sha256:[a-f0-9]{64})`$/m.exec(release.body)?.[1];
    const previousBytes = /\(disk usage, (\d+) bytes\)$/m.exec(release.body)?.[1];
    if (!previousDigest || !previousBytes)
      throw new Error(`v${previousVersion}'s notes hold no image digest or byte count`);
    const previous = await platformImages(repository, previousDigest);
    const comparison = [`- **Compared with**: [v${previousVersion}](${release.url})`];
    for (const [platform, { layers, bytes }] of [...current].sort(([a], [b]) =>
      a.localeCompare(b)
    )) {
      const before = previous.get(platform);
      if (!before) continue;
      // A pull reuses a layer by its digest, wherever it sits in the image.
      const reused = layers.filter((layer) => before.layers.includes(layer)).length;
      comparison.push(
        `- **Unchanged layers (${platform})**: ${reused} of ${layers.length}`,
        `- **Compressed size change (${platform})**: ${megabyteChange(bytes - before.bytes)}`
      );
    }
    lines.push(
      "",
      ...comparison,
      `- **Uncompressed size change (linux/amd64)**: ${megabyteChange(unpacked - Number(previousBytes))}`
    );
  } catch (cause) {
    const reason = cause instanceof $.ShellError ? cause.stderr.toString() : String(cause);
    warning(`Image size details incomplete: ${reason}`);
    lines.push("- **Size comparison**: unavailable");
  }
  return lines;
}
