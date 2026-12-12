import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pinnedImages } from "./stack-images";

const root = await mkdtemp(path.join(tmpdir(), "aza-pg-pinned-"));
afterAll(() => rm(root, { recursive: true, force: true }));

const DIGEST = `@sha256:${"a".repeat(64)}`;
await Bun.write(
  path.join(root, "stacks/x/compose.yml"),
  [
    "services:",
    "  postgres:",
    "    image: ${POSTGRES_IMAGE:-ghcr.io/fluxo-kt/aza-pg:18}",
    "  pooler:",
    "    image: >-",
    `      \${POOLER_IMAGE:-ghcr.io/cloudnative-pg/pgbouncer:1.26.1-202611121015-trixie${DIGEST}}`,
    "  tool:",
    '    image: "registry.gitlab.com/group/tool:2.0"',
    "  floating:",
    "    image: floating/latest",
    "  dashboard:",
    "    image: >-",
    `      grafana/grafana:13.4.0-distroless-slim${DIGEST}`,
    "x-unused:",
    "  image: unused/example:1.0",
  ].join("\n")
);
await Bun.write(path.join(root, "scripts/a.ts"), `const T = "nixos/nix:2.35.6${DIGEST}";`);
// Not under stacks/, deployments/, scripts/ or .github/: never an image the repo pins.
await Bun.write(path.join(root, "docs/notes.md"), "    image: unrelated/thing:1.0");

const images = await pinnedImages(["stacks/x/compose.yml", "scripts/a.ts", "docs/notes.md"], root);
const byRepo = new Map(images.map((i) => [i.repo, i]));

test("scan and check separate digests even when tags match", async () => {
  const refs = ["a", "b"].map((char) => `org/tool:edge@sha256:${char.repeat(64)}`);
  const files: [string, string] = ["scripts/one.ts", "scripts/two.ts"];
  await Bun.write(path.join(root, files[0]), refs.join("\n"));
  await Bun.write(path.join(root, files[1]), refs[0]!);
  const pins = await pinnedImages(files, root);
  expect(pins.map((pin) => pin.ref)).toEqual(refs);
  expect(pins.map((pin) => pin.files)).toEqual([files, [files[0]]]);
});

test("splits the registry by Docker's rule, not a host list", () => {
  expect(byRepo.get("group/tool")?.host).toBe("registry.gitlab.com");
  expect(byRepo.get("cloudnative-pg/pgbouncer")?.host).toBe("ghcr.io");
  expect(byRepo.get("nixos/nix")?.host).toBe("docker.io");
});

// A tagless pin stays in (reported as uncheckable); our own image and files outside the pinning directories do not.
test("lists exactly the third-party pins", () => {
  expect([...byRepo.keys()].sort()).toEqual([
    "cloudnative-pg/pgbouncer",
    "floating/latest",
    "grafana/grafana",
    "group/tool",
    "nixos/nix",
  ]);
  expect(byRepo.get("grafana/grafana")?.ref).toBe(
    `grafana/grafana:13.4.0-distroless-slim${DIGEST}`
  );
});
