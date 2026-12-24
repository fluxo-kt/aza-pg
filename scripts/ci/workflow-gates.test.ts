import { expect, test } from "bun:test";
import { parseDocument, isSeq } from "yaml";
import ci from "../../.github/workflows/ci.yml" with { type: "text" };

const workflow = parseDocument(ci);
const steps = workflow.getIn(["jobs", "ci-complete", "steps"], true);
if (!isSeq(steps)) throw new Error("CI Complete has no steps");
const gate = steps.items
  .map((_, index) => steps.getIn([index, "run"]))
  .find((run) => typeof run === "string");
if (typeof gate !== "string") throw new Error("CI Complete has no verdict command");

const prerequisites = {
  VALIDATE: "success",
  BUILD: "success",
  TEST: "success",
  UPSTREAM: "success",
};

const runGate = (overrides: Partial<typeof prerequisites> = {}) => {
  return Bun.spawnSync(["bash", "-c", gate], {
    env: { ...Bun.env, ...prerequisites, ...overrides, GITHUB_STEP_SUMMARY: "/dev/null" },
  });
};

test("CI Complete accepts a fully verified candidate", () => {
  expect(runGate().exitCode).toBe(0);
});

test.each(Object.keys(prerequisites))("CI Complete rejects a skipped %s prerequisite", (job) => {
  const result = runGate({ [job]: "skipped" });
  expect(result.stdout.toString()).toContain(`${job} ended with: skipped`);
  expect(result.exitCode).toBe(1);
});
