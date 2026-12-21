/**
 * Core PostgreSQL regression test execution logic.
 *
 * Executes SQL test files via psql, compares output against expected results,
 * and generates diffs for failures.
 */

import { $ } from "bun";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sqlScript } from "../../utils/psql";
import { getErrorMessage } from "../../utils/errors";

/**
 * Result of running a single regression test
 */
export interface TestResult {
  /** Test name */
  testName: string;

  /** With no expected file this records successful capture only. */
  passed: boolean;

  /** Actual output from psql execution */
  actualOutput: string;

  /** Expected output from official test file */
  expectedOutput: string;

  /** Diff between expected and actual (null if passed) */
  diff: string | null;

  /** Test execution duration in milliseconds */
  duration: number;

  /** Error message if execution failed (SQL error, connection error, etc.) */
  error: string | null;

  /** Host psql status, or -1 when no process status is available on failure. */
  exitCode: number;
}

/**
 * PostgreSQL connection configuration
 */
export interface ConnectionConfig {
  /** Connection string (postgresql://user:pass@host:port/database) */
  connectionString?: string;

  /** Alternative: individual connection parameters */
  host?: string;
  port?: number;
  database?: string;
  user?: string;
  password?: string;

  /**
   * Optional container name for running psql via docker exec.
   * When provided, psql runs inside the container instead of from the host.
   * This avoids the need for psql to be installed on the host machine.
   */
  containerName?: string;
}

/**
 * Run a single PostgreSQL regression test.
 *
 * Executes SQL file via psql, captures output, compares against expected results,
 * and generates diff if outputs don't match.
 *
 * @param testName Test name (e.g., "boolean", "int2")
 * @param sqlFile Path to SQL test file
 * @param expectedFile Omit only when capturing a new reference.
 * @param connection Connection configuration
 * @returns Test result
 */
export async function runRegressionTest(
  testName: string,
  sqlFile: string,
  expectedFile: string | undefined,
  connection: ConnectionConfig
): Promise<TestResult> {
  const startTime = performance.now();

  // Generation has no reference to read. A missing reference during comparison is an error.
  let expectedOutput = "";

  let actualOutput = "";
  let exitCode = 0;
  let executionError: string | null = null;
  try {
    if (expectedFile !== undefined) expectedOutput = await Bun.file(expectedFile).text();
    // Have psql encode rows. Editing echoed SQL or rewriting numbers in text must never decide a match.
    // These trusted scripts use transactional DDL only. Disconnect also rolls it back on the first SQL error.
    const script = [
      "\\pset format csv",
      "\\t off",
      "BEGIN;",
      await Bun.file(sqlFile).text(),
      "ROLLBACK;",
    ].join("\n");
    const env = {
      PGOPTIONS:
        "-c datestyle=Postgres,MDY -c timezone=PST8PDT -c intervalstyle=postgres_verbose -c lc_monetary=C",
    };
    if (connection.containerName) {
      actualOutput = await sqlScript(connection.containerName, script, {
        user: connection.user ?? "postgres",
        database: connection.database ?? "postgres",
        env,
      });
    } else {
      const conn = connection.connectionString ?? buildConnectionString(connection);
      const input = Buffer.from(script);
      const result = await $`psql -X -q -v ON_ERROR_STOP=1 -d ${conn} -f - < ${input}`
        .env({ ...Bun.env, ...env })
        .quiet()
        .nothrow();
      exitCode = result.exitCode;
      if (exitCode !== 0) throw new Error(result.stderr.toString() || `psql exited ${exitCode}`);
      actualOutput = result.stdout.toString();
    }
    if (!actualOutput.trim())
      throw new Error("No CSV output. Select a deterministic result to compare.");
  } catch (error) {
    executionError = error instanceof Error ? error.message : String(error);
    exitCode ||= -1;
  }

  const duration = performance.now() - startTime;

  // If execution failed, return error result
  if (executionError) {
    return {
      testName,
      passed: false,
      actualOutput,
      expectedOutput,
      diff: null,
      duration,
      error: executionError,
      exitCode,
    };
  }

  const passed = expectedFile === undefined || expectedOutput === actualOutput;
  const diff = passed ? null : await generateDiff(expectedOutput, actualOutput, testName);

  return {
    testName,
    passed,
    actualOutput,
    expectedOutput,
    diff,
    duration,
    error: null,
    exitCode,
  };
}

/**
 * Build PostgreSQL connection string from individual parameters.
 *
 * @param config Connection configuration
 * @returns PostgreSQL connection string
 */
function buildConnectionString(config: ConnectionConfig): string {
  const host = config.host || "localhost";
  const port = config.port || 5432;
  const database = config.database || "postgres";
  const user = config.user || "postgres";
  const password = config.password || "";

  if (password) {
    return `postgresql://${user}:${password}@${host}:${port}/${database}`;
  } else {
    return `postgresql://${user}@${host}:${port}/${database}`;
  }
}

/**
 * Generate a context diff between expected and actual output.
 *
 * Uses diff -c (context diff) format for readability.
 *
 * @param expected Expected output
 * @param actual Actual output
 * @param testName Test name (for diff header)
 * @returns Diff string or null if diff command fails
 */
async function generateDiff(
  expected: string,
  actual: string,
  testName: string
): Promise<string | null> {
  // A private directory: a fixed shared path let two runs on one host overwrite each other's files mid-diff
  const tmpDir = await mkdtemp(join(tmpdir(), "pg-regression-"));
  try {
    const expectedPath = `${tmpDir}/${testName}.expected`;
    const actualPath = `${tmpDir}/${testName}.actual`;

    await Bun.write(expectedPath, expected);
    await Bun.write(actualPath, actual);

    // Generate context diff (-c flag)
    // Use nothrow() because diff returns exit code 1 when files differ
    const result = await $`diff -c ${expectedPath} ${actualPath}`.nothrow().quiet();

    // diff exit codes:
    // 0 = files identical (shouldn't happen here)
    // 1 = files differ (expected)
    // 2 = error
    if (result.exitCode === 2) {
      return null; // Error generating diff
    }

    return result.stdout.toString();
  } catch (error) {
    // diff command not available or other error
    console.warn(`Warning: Could not generate diff for ${testName}: ${getErrorMessage(error)}`);
    return null;
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Generate regression.diffs file in PostgreSQL format.
 *
 * This matches the format used by PostgreSQL's official regression tests
 * for easier comparison and debugging.
 *
 * @param results Array of test results
 * @param outputPath Path to write regression.diffs file
 */
export async function generateRegressionDiffs(
  results: TestResult[],
  outputPath: string
): Promise<void> {
  const failedTests = results.filter((r) => !r.passed);

  if (failedTests.length === 0) {
    // No failures, don't create file
    return;
  }

  let content = "";

  for (const result of failedTests) {
    content += "==============================================\n";
    content += `REGRESSION: ${result.testName}\n`;
    content += "==============================================\n\n";

    if (result.error) {
      content += `ERROR: ${result.error}\n\n`;
    } else if (result.diff) {
      content += result.diff;
      content += "\n\n";
    } else {
      content += "Output mismatch (diff not available)\n\n";
    }
  }

  await Bun.write(outputPath, content);
}
