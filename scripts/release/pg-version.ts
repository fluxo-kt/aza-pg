#!/usr/bin/env bun
/**
 * Writes the release's PostgreSQL version and whether its test job needs a separate migration image:
 * `bun scripts/release/pg-version.ts`
 *
 * MANIFEST_METADATA.pgVersion is the one source: flake.nix refuses to build when nixpkgs' server is another version,
 * so tags and labels taken from it always name the PostgreSQL inside the image.
 */

import { MANIFEST_METADATA } from "../extensions/manifest-data";

const full = MANIFEST_METADATA.pgVersion;
const major = full.split(".")[0];
if (!/^\d+\.\d+$/.test(full) || !major) {
  console.error(`MANIFEST_METADATA.pgVersion is "${full}", expected <major>.<minor> such as 18.6`);
  process.exit(1);
}
const output = Bun.env.GITHUB_OUTPUT;
const metadata = `full=${full}\nmajor=${major}\nneeds_migration_image=${!MANIFEST_METADATA.shipMajorUpgrade}\n`;
if (!output) {
  process.stdout.write(metadata);
} else {
  const file = Bun.file(output);
  await Bun.write(output, ((await file.exists()) ? await file.text() : "") + metadata);
}
