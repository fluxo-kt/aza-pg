import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { expect, test } from "bun:test";
import { isSeq, parseDocument } from "yaml";
import { generateUniqueContainerName, hasLocalImage } from "../utils/docker";

test("the CI loader selects the requested image and aliases only unambiguous archives", async () => {
  const action = parseDocument(
    await Bun.file(
      new URL("../../.github/actions/load-test-image/action.yml", import.meta.url)
    ).text()
  );
  const steps = action.getIn(["runs", "steps"], true);
  if (!isSeq(steps)) throw new Error("Load Test Image has no steps");
  const index = steps.items.findIndex(
    (_, i) => steps.getIn([i, "name"]) === "Load Docker image from tarball"
  );
  const command = steps.getIn([index, "run"]);
  if (typeof command !== "string") throw new Error("Load Test Image has no archive command");

  const dir = await mkdtemp(join(tmpdir(), "aza-pg-image-archive-"));
  const repo = generateUniqueContainerName("aza-pg-archive");
  const primary = `${repo}:primary`;
  const migration = `${repo}:migration`;
  const alias = `${repo}:alias`;
  const archive = join(dir, "image.tar");
  const emptyTar = new Uint8Array(1024); // Docker import only needs tar's two end-of-archive blocks.
  const load = (name: string, revision: string) =>
    $`bash -c ${command}`
      .env({ ...Bun.env, TARBALL: archive, IMAGE_NAME: name, EXPECTED_REVISION: revision })
      .nothrow()
      .quiet();

  try {
    await $`docker import --change ${"LABEL org.opencontainers.image.revision=primary"} - ${primary} < ${emptyTar}`.quiet();
    await $`docker import --change ${"LABEL org.opencontainers.image.revision=migration"} - ${migration} < ${emptyTar}`.quiet();
    await $`docker save -o ${archive} ${primary} ${migration}`.quiet();

    // Both tags are valid artifacts. With no requested tag, the release must fail before creating an alias.
    const ambiguous = await load(alias, "");
    expect(ambiguous.exitCode).toBe(1);
    expect(ambiguous.stdout.toString()).toContain(`Archive lacks ${alias}`);
    expect(await hasLocalImage(alias)).toBe(false);
    expect((await load(migration, "migration")).exitCode).toBe(0);

    await $`docker save -o ${archive} ${migration}`.quiet();
    expect((await load(alias, "primary")).exitCode).toBe(1);
    expect(await hasLocalImage(alias)).toBe(false);
    expect((await load(alias, "migration")).exitCode).toBe(0);
    const id = (image: string) => $`docker image inspect --format ${"{{.Id}}"} ${image}`.text();
    expect(await id(alias)).toBe(await id(migration));
  } finally {
    try {
      for (const image of [alias, migration, primary]) {
        if (await hasLocalImage(image)) await $`docker image rm ${image}`.quiet();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});
