#!/usr/bin/env bun
/**
 * Size-gate decisions and library selection without a Docker image.
 */

import { describe, expect, test } from "bun:test";
import {
  classifySize,
  selectSharedObjectSize,
  type SizeBaseline,
  type SharedObjectFile,
} from "./check-size-regression";

const baseline: SizeBaseline = { min: 1.0, max: 2.0, description: "test extension" };
const mb = 1024 * 1024;

function so(name: string, sizeMb: number): SharedObjectFile {
  return { name, sizeBytes: sizeMb * mb };
}

describe("selectSharedObjectSize", () => {
  test("measures the versioned library, not a plain-named file beside it", () => {
    const files = [so("vectorscale.so", 1.1), so("vectorscale-0.9.0.so", 0.93)];
    expect(selectSharedObjectSize(files, "vectorscale", "vectorscale-0.9.0.so")).toBeCloseTo(0.93);
  });

  test("measures TimescaleDB's versioned library, not its loader named by soFileName", () => {
    const files = [so("timescaledb.so", 0.04), so("timescaledb-2.32.1.so", 0.85)];
    expect(selectSharedObjectSize(files, "timescaledb", "timescaledb.so")).toBeCloseTo(0.85);
  });

  test("falls back to exact extensionName.so", () => {
    const files = [so("pg_jsonschema.so", 3.07)];
    expect(selectSharedObjectSize(files, "pg_jsonschema")).toBeCloseTo(3.07);
  });

  test("falls back to versioned source-build library names", () => {
    const files = [so("wrappers-0.6.1.so", 0.32)];
    expect(selectSharedObjectSize(files, "wrappers")).toBeCloseTo(0.32);
  });

  test("does not match unrelated similarly-prefixed libraries", () => {
    const files = [
      so("timescaledb-tsl-2.26.4.so", 5.85),
      so("timescaledb_toolkit-1.22.0.so", 12.32),
    ];
    expect(selectSharedObjectSize(files, "timescaledb", "timescaledb.so")).toBeNull();
  });
});

describe("classifySize — branch coverage", () => {
  test("null size → not-found advisory (warn, not fail)", () => {
    const result = classifySize("myext", null, baseline);
    expect(result.passed).toBe(true);
    expect(result.warn).toBe(true);
    expect(result.category).toBe("not-found");
    expect(result.message).toContain("size-baselines.json");
  });

  test("size below baseline.min → below-min advisory (warn, not fail)", () => {
    const result = classifySize("myext", 0.5, baseline); // < min=1.0
    expect(result.passed).toBe(true);
    expect(result.warn).toBe(true);
    expect(result.category).toBe("below-min");
  });
});

describe("classifySize — boundary conditions", () => {
  test("size exactly at baseline.min → ok (inclusive lower bound)", () => {
    const result = classifySize("myext", 1.0, baseline);
    expect(result.passed).toBe(true);
    expect(result.category).toBe("ok");
  });

  test("size exactly at baseline.max → ok (inclusive upper bound)", () => {
    const result = classifySize("myext", 2.0, baseline);
    expect(result.passed).toBe(true);
    expect(result.category).toBe("ok");
  });

  test("a 5 MB baseline allows 6 MB with an advisory", () => {
    const result = classifySize("myext", 6, { ...baseline, max: 5 });
    expect(result.passed).toBe(true);
    expect(result.warn).toBe(true);
    expect(result.category).toBe("tolerance");
  });

  test("one byte beyond the 6 MB allowance exceeds the baseline", () => {
    const result = classifySize("myext", 6 + 1 / mb, { ...baseline, max: 5 });
    expect(result.passed).toBe(false);
    expect(result.warn).toBeUndefined();
    expect(result.category).toBe("exceeded");
  });
});

describe("classifySize — precision display (toFixed(2) not toFixed(1))", () => {
  test("small baseline values display with 2 decimal places (regression: 0.05 must not show as 0.1)", () => {
    // pg_stat_monitor has min=0.05, max=0.12 — toFixed(1) renders both as "0.1"
    const precisionBaseline: SizeBaseline = { min: 0.05, max: 0.12, description: "precision test" };
    const result = classifySize("myext", 0.08, precisionBaseline);
    expect(result.category).toBe("ok");
    expect(result.message).toContain("0.05"); // must not collapse to "0.1"
    expect(result.message).toContain("0.12"); // must not collapse to "0.1"
  });

  test("timescaledb max=0.35 must display as 0.35 not 0.3 (IEEE754 regression)", () => {
    // 0.35 in IEEE754 is 0.34999... so toFixed(1) rounds DOWN to "0.3" — wrong
    const tsBaseline: SizeBaseline = { min: 0.2, max: 0.35, description: "timescaledb test" };
    const result = classifySize("timescaledb", 0.29, tsBaseline);
    expect(result.category).toBe("ok");
    expect(result.message).toContain("0.35"); // must not show as "0.3"
    expect(result.message).toContain("0.20"); // must not show as "0.2" ambiguously
  });
});
