import { describe, expect, test } from "bun:test";

import { runCheck, type ValidationCheck } from "./validate";

// Exercises the real classification in runCheck against REAL spawns (no mocks): a missing executable
// throws ENOENT, an exit code is a ran-and-failed result. bufferOutput=true keeps logs quiet.
const OVERRIDE = "ALLOW_MISSING_VALIDATE_TEST_TOOL";
Bun.env[OVERRIDE] = "1";

const base = (over: Partial<ValidationCheck>): ValidationCheck => ({
  name: "probe",
  command: ["true"],
  description: "",
  required: true,
  ...over,
});

describe("runCheck classification", () => {
  test("only the optional check declaring a skip code can report it as skipped", async () => {
    const command = ["sh", "-c", "exit 77"];
    const optional = base({ command, required: false, skipExitCode: 77 });
    expect(await runCheck(optional, true)).toMatchObject({ passed: false, skipped: true });
    expect((await runCheck(base({ command, required: false }), true)).skipped).toBeFalsy();
    expect(await runCheck({ ...optional, required: true }, true)).toMatchObject({
      passed: false,
      critical: true,
    });
  });

  // An OPTIONAL tool that is absent is a SKIP, never a failure: the missing executable throws in the
  // spawn, and that path must not report { passed: false } counted as "Failed".
  test("optional + missing binary → skipped, not failed", async () => {
    const r = await runCheck(
      base({ command: ["definitely-not-a-real-binary-xyz-123"], envOverride: OVERRIDE }),
      true
    );
    expect(r.skipped).toBe(true);
    expect(r.critical).toBe(false);
  });

  // The other half of the Docker-path mirror: a REQUIRED missing tool is a hard failure, never a skip.
  test("required + missing binary → critical failure, not skipped", async () => {
    const r = await runCheck(base({ command: ["definitely-not-a-real-binary-xyz-123"] }), true);
    expect(r.skipped).toBeFalsy();
    expect(r.passed).toBe(false);
    expect(r.critical).toBe(true);
  });

  // A real failure must NOT be laundered into a skip: the tool ran and exited non-zero.
  test("optional + non-zero exit → failed (non-critical), never skipped", async () => {
    const r = await runCheck(
      base({ command: ["sh", "-c", "exit 3"], envOverride: OVERRIDE }),
      true
    );
    expect(r.skipped).toBeFalsy();
    expect(r.passed).toBe(false);
    expect(r.critical).toBe(false);
  });

  test("exit 0 → passed", async () => {
    const r = await runCheck(base({ command: ["sh", "-c", "exit 0"] }), true);
    expect(r.passed).toBe(true);
  });
});
