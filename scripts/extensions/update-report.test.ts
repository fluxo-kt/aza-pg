import { expect, test } from "bun:test";
import { readUpdateReport, summarizeUpdates } from "./update-report";
import { trackingIssue } from "../ci/report-updates";

const current = {
  name: "pgaudit",
  source: "repo",
  sourceType: "git" as const,
  releaseUrl: null,
  current: "18.0",
  latest: "18.0",
  updateAvailable: false,
  enabled: true,
  notes: "stable",
};
const due = { ...current, latest: "18.1", updateAvailable: true };
const failed = { ...current, name: "vector", latest: null, notes: "lookup failed" };

test("the weekly issue stays open for disabled updates and failed lookups", () => {
  for (const [rows, code] of [
    [[current], 0],
    [[due], 1],
    [[{ ...due, enabled: false }], 1],
    [[failed], 2],
    [[due, failed], 2],
    [[{ ...failed, enabled: false }], 2],
  ] as const) {
    const report = readUpdateReport(JSON.stringify(rows), code);
    const issue = trackingIssue(report);
    expect(report.exitCode).toBe(code);
    expect(issue.verdict).toBe((["current", "due", "failed"] as const)[code]);
    expect(() => readUpdateReport(JSON.stringify(rows), (code + 1) % 3)).toThrow();
  }
});

test("show known updates alongside failures without publishing raw diagnostics", () => {
  const issue = trackingIssue(summarizeUpdates([due, failed]));
  expect(issue.body).toContain("18.1");
  expect(issue.body).toContain("vector");
  expect(issue.body).not.toContain(failed.notes);
});

test("empty, malformed and contradictory reports cannot be current", () => {
  for (const rows of [
    [],
    [{}],
    [{ ...current, latest: "" }],
    [{ ...failed, updateAvailable: true }],
  ])
    expect(() => readUpdateReport(JSON.stringify(rows), 0)).toThrow();
  expect(() => readUpdateReport("[", 1)).toThrow();
  expect(() => summarizeUpdates([])).toThrow();
});
