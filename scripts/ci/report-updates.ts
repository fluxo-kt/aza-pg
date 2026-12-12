import { collectUpdates } from "../extensions/check-updates";
import { summarizeUpdates } from "../extensions/update-report";
import { setGitHubOutput } from "../utils/github";

export function trackingIssue({ verdict, due, failed }: ReturnType<typeof summarizeUpdates>) {
  // Keep subprocess diagnostics in the run log. Registry errors can contain
  // credential-helper output and local paths that do not belong in a public issue.
  const title = failed.length
    ? `Dependency check incomplete (${failed.length} unresolved, ${due.length} updates)`
    : `${due.length} dependency update(s) available`;
  const body = [
    ...failed.map((r) => `- Could not check **${r.name}** at \`${r.current}\` (${r.source})`),
    ...due.map((r) =>
      [
        `### ${r.name}`,
        `\`${r.current}\` → \`${r.latest}\``,
        r.releaseUrl ? `[Release](${r.releaseUrl}) · ${r.source}` : r.source,
        r.notes,
      ].join("\n\n")
    ),
    "Run `bun scripts/check-current.ts` and follow `.claude/commands/update.md` for compatibility, image pins, regeneration and tests.",
  ].join("\n\n");
  return { verdict, title, body };
}

if (import.meta.main) {
  const report = summarizeUpdates(await collectUpdates());
  for (const row of report.failed) console.error(row.name, row.notes);
  await setGitHubOutput("issue", JSON.stringify(trackingIssue(report)));
  // A known update is a successful check. An incomplete one must still turn the job red.
  if (report.failed.length) process.exitCode = 2;
}
