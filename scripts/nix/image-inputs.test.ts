import { expect, test } from "bun:test";
import { IMAGE_INPUTS } from "./image-inputs";
import ci from "../../.github/workflows/ci.yml" with { type: "text" };
import setup from "../../.github/actions/setup-nix/action.yml" with { type: "text" };

// The CI cache keys must hash exactly what the local stale-image check diffs: a path in one list only either reuses a
// stale cached image in CI or lets a stale local one pass.
test.each([
  ["ci", ci],
  ["setup-nix", setup],
] as const)("%s hashes IMAGE_INPUTS", (_, source: string) => {
  const call = /hashFiles\(([^)]*)\)/.exec(source)?.[1] ?? "";
  const paths = [...call.matchAll(/'([^']+)'/g)].map((m) => m[1]!.replace(/\/\*\*$/, ""));
  expect(paths.sort()).toEqual([...IMAGE_INPUTS].sort());
});
