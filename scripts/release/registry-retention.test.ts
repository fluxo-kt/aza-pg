import { expect, test } from "bun:test";
import { decodeRegistryManifest, protectedVersions } from "./registry-retention";

const name = (id: number) => `sha256:${id.toString(16).padStart(64, "0")}`;
const image = (subject?: string) =>
  decodeRegistryManifest({
    schemaVersion: 2,
    config: { digest: name(99) },
    layers: [],
    ...(subject && { subject: { digest: subject } }),
  });
const index = (...children: Array<{ digest: string; annotations?: Record<string, string> }>) =>
  decodeRegistryManifest({ schemaVersion: 2, manifests: children });

test("partial cleanup keeps nested image dependencies and both attestation formats", () => {
  const [retained, nested, platform, sbom, legacy, formerIndex, unrelated] = [
    name(1),
    name(2),
    name(3),
    name(4),
    name(5),
    name(6),
    name(7),
  ];
  const documents = new Map([
    [retained, index({ digest: nested })],
    [nested, index({ digest: platform })],
    [platform, image()],
    [sbom, image(platform)],
    [legacy, image()],
    [
      formerIndex,
      index({ digest: legacy, annotations: { "vnd.docker.reference.digest": platform } }),
    ],
    [unrelated, image()],
  ]);
  const candidates = new Set([nested, platform, sbom, legacy, formerIndex, unrelated]);
  const referrersIndex = name(8);
  documents.set(referrersIndex, index({ digest: sbom }));
  candidates.add(referrersIndex);
  const aliases = new Map([[referrersIndex, [platform.replace(":", "-")]]]);
  expect(protectedVersions(documents, candidates, aliases)).toEqual(
    new Set([retained, nested, platform, sbom, legacy, referrersIndex])
  );
});

test("partial cleanup aborts when a retained index has an unreadable child", () => {
  const documents = new Map([
    [name(1), index({ digest: name(2) })],
    [name(3), image()],
  ]);
  expect(() => protectedVersions(documents, new Set([name(3)]), new Map())).toThrow(
    "missing from the package inventory"
  );
});
