import { expect, test } from "bun:test";
import workflowConfig from "../../.github/workflow-config.json";

const production = `${workflowConfig.organization}/${workflowConfig.productionImageName}`;

test.each([
  { args: ["--list", "--older-than", "0"], diagnostic: "Choose exactly one mode" },
  { args: ["--older-than", "0oops"], diagnostic: "positive number of days" },
  { args: ["--older-than", "1e-999"], diagnostic: "positive number of days" },
  { args: ["--keep-last", "0.5"], diagnostic: "positive integer" },
  {
    args: ["--repository", production.toUpperCase(), "--older-than", "0"],
    diagnostic: "cannot target the production package",
  },
  { args: ["--older-than", "0", "--dry-run"], diagnostic: "Cannot list" },
])("cleanup CLI diagnoses $diagnostic", async ({ args, diagnostic }) => {
  // Keep the real argument parser and deny every remote effect, even if a guard regresses.
  const child = Bun.spawn(
    [process.execPath, `${import.meta.dir}/cleanup-testing-images.ts`, ...args],
    {
      env: { ...Bun.env, PATH: "/dev/null", GITHUB_ACTIONS: "false" },
      stdout: "pipe",
      stderr: "pipe",
    }
  );
  const [exit, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(exit).toBe(1);
  expect(stdout + stderr).toContain(diagnostic);
});
