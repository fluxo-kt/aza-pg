import { type } from "arktype";

// Preflight runs another revision's checker. Derive the local type from the contract
// we can actually verify across that process boundary.
const Row = type({
  name: "string > 0",
  current: "string > 0",
  latest: "string > 0 | null",
  updateAvailable: "boolean",
  source: "string > 0",
  sourceType: "'git' | 'git-ref'",
  releaseUrl: "string | null",
  notes: "string",
  enabled: "boolean",
  "files?": "string[]",
});
const Rows = Row.array();
export type UpdateInfo = typeof Row.infer;

export function summarizeUpdates(rows: UpdateInfo[]) {
  // Partial results still carry actionable updates. Never let a change to the
  // human explanation decide whether a failed lookup counts.
  if (!rows.length) throw new Error("No update checks returned results");
  const failed = rows.filter((r) => r.latest === null);
  if (failed.some((r) => r.updateAvailable))
    throw new Error("An unresolved lookup cannot establish an update");
  // Scope is chosen before network access. Every requested pin counts, including maintenance-only ones.
  const due = rows.filter((r) => r.updateAvailable);
  const exitCode = failed.length ? 2 : due.length ? 1 : 0;
  return {
    rows,
    due,
    failed,
    exitCode,
    verdict: (["current", "due", "failed"] as const)[exitCode],
  };
}

export function readUpdateReport(json: string, exit: number) {
  // An uncaught exception also exits 1. Accept a finding only if the rows agree.
  const report = summarizeUpdates(Rows.assert(JSON.parse(json)));
  if (report.exitCode !== exit)
    throw new Error(`check-updates exited ${exit} but its report says ${report.verdict}`);
  return report;
}
