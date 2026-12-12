import { expect, test } from "bun:test";
import { countReusedLayers, previousRelease, sizeDelta } from "./image-comparison";

test("reuse follows blob identity across reordered layers, with no positional assumption", () => {
  expect(countReusedLayers(["c", "b", "a"], ["a", "b"])).toBe(2);
  expect(countReusedLayers(["c"], ["a", "b"])).toBe(0);
  expect(countReusedLayers(["b", "a"], ["a", "b"])).toBe(2);
});

test("size deltas preserve decreases, unit boundaries and missing measurements", () => {
  expect(sizeDelta("900MB", "1GB")).toBe("≈−100MB");
  expect(sizeDelta("1GB", "900MB")).toBe("≈+100MB");
  expect(sizeDelta("112MB", "112MB")).toBe("≈0MB");
  expect(sizeDelta("112MB", undefined)).toBe("unavailable");
  expect(sizeDelta("112MB", "garbage")).toBe("unavailable");
});

test("a rerun selects its own predecessor, never a newer release or itself", () => {
  const changelog = `## [Unreleased]
## [v18.7-202612122123] - 2026-12-12
Current
## [v18.7-202611261839] - 2026-11-26
Previous
## [v18.7-202611192045] - 2026-11-20
Oldest`;
  expect(previousRelease(changelog, "18.7-202612122123")).toBe("18.7-202611261839");
  expect(previousRelease(changelog, "18.7-202611261839")).toBe("18.7-202611192045");
  expect(previousRelease(changelog, "18.7-202611192045")).toBeUndefined();
  expect(previousRelease(changelog, "missing")).toBeUndefined();
});
