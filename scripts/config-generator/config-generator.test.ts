/**
 * The generated healthcheck must check each extension under the preload library it actually needs.
 *
 * Usage: bun test scripts/config-generator/config-generator.test.ts
 */

import { test, expect, describe } from "bun:test";
import { generateHealthcheckScript } from "./healthcheck-generator";
import type { ManifestEntry } from "../extensions/manifest-data";

const entry = (name: string, runtime?: ManifestEntry["runtime"]): ManifestEntry => ({
  name,
  kind: "extension",
  category: "test",
  description: name,
  source: { type: "builtin" },
  runtime,
});
const extensions = [
  entry("postgis"),
  entry("timescaledb", { sharedPreload: true, defaultEnable: true }),
  entry("pg_safeupdate", { sharedPreload: true, preloadLibraryName: "safeupdate" }),
];

const assignments = (script: string) =>
  script.split("\n").filter((line) => line.startsWith("EXPECTED_EXTENSIONS="));

describe("generateHealthcheckScript", () => {
  test("pairs each extension with the library it loads under, empty when it needs no preload", () => {
    // A wrong library name would skip the extension's check, or demand one the operator left out.
    expect(assignments(generateHealthcheckScript(extensions))).toEqual([
      'EXPECTED_EXTENSIONS=("postgis:" "timescaledb:timescaledb" "pg_safeupdate:safeupdate")',
    ]);
  });
});
