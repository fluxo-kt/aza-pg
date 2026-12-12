import { describe, expect, test } from "bun:test";

import {
  canUseCandidateTag,
  compareTagVersions,
  hasSameTagShape,
  isPreReleaseTag,
  isSameReleaseLine,
  parseLsRemoteHeadOutput,
  refsPointToSameCommit,
  withImageDigest,
} from "./check-updates";

describe("registry rebuilds", () => {
  const digest = "sha256:" + "a".repeat(64);
  const ref = "org/image:master@" + digest;
  const row = {
    name: "org/image",
    source: "repo",
    sourceType: "git" as const,
    releaseUrl: null,
    current: "master (after v1)",
    latest: "v1",
    enabled: true,
    updateAvailable: false,
    notes: "same release",
  };
  test("a branch rebuild is due even with no new release", () => {
    const changed = withImageDigest(row, ref, "sha256:" + "b".repeat(64));
    expect(changed.updateAvailable).toBeTrue();
    expect(changed.current).toBe(ref);
    expect(changed.latest).toContain(":master@sha256:b");
    expect(withImageDigest(row, ref, digest)).toEqual(row);
  });
  test("unknown digest is unresolved and a newer release takes priority", () => {
    for (const value of ["", "sha256:abc", "lookup failed"]) {
      const failed = withImageDigest(row, ref, value);
      expect(failed.latest).toBeNull();
      expect(failed.notes).toStartWith("Could not");
    }
    const due = { ...row, latest: "v2", updateAvailable: true };
    expect(withImageDigest(due, ref, "")).toEqual(due);
    const unknown = { ...row, latest: null };
    expect(withImageDigest(unknown, ref, digest)).toEqual(unknown);
  });
});

describe("compareTagVersions", () => {
  test("detects newer and older comparable tags", () => {
    expect(compareTagVersions("2.3.2", "2.3.3")).toBe(1);
    expect(compareTagVersions("2.3.2", "2.3.2")).toBe(0);
    expect(compareTagVersions("2.3.2", "2.3.1")).toBe(-1);
  });

  test("handles prefixed tag families", () => {
    expect(compareTagVersions("release/2.58.0", "release/2.59.0")).toBe(1);
    expect(compareTagVersions("wal2json_2_6", "wal2json_2_7")).toBe(1);
  });

  test("rejects mismatched tag families", () => {
    expect(compareTagVersions("pgflow@0.14.1", "@pgflow/edge-worker@0.14.1")).toBeNull();
  });

  test("compares image packaging revisions after the component version", () => {
    expect(compareTagVersions("v1.24.1-p0", "v1.24.1-p1")).toBe(1);
    expect(compareTagVersions("v1.24.1-p2", "v1.24.1-p10")).toBe(1);
    expect(compareTagVersions("v1.24.1-p99", "v1.25.0-p0")).toBe(1);
  });
});

describe("isSameReleaseLine", () => {
  test("a PG-major-tagged entry stays on the shipped major, so 19.0 cannot hide 18.1", () => {
    expect(isSameReleaseLine("18.0", "18.1", 18)).toBeTrue();
    expect(isSameReleaseLine("18.0", "19.0", 18)).toBeFalse();
  });

  test("other entries keep their own majors (pgvector 0.x -> 1.x is a real update)", () => {
    expect(isSameReleaseLine("0.8.1", "1.0.0")).toBeTrue();
    expect(isSameReleaseLine("pgflow@0.14.1", "@pgflow/edge-worker@0.14.2")).toBeFalse();
  });
});

describe("pre-release filtering", () => {
  test("detects common pre-release markers", () => {
    expect(isPreReleaseTag("2.0.0beta")).toBeTrue();
    expect(isPreReleaseTag("v1.0.0-rc1")).toBeTrue();
    expect(isPreReleaseTag("1.6.7")).toBeFalse();
  });

  test("rejects pre-release upgrades for stable current tags", () => {
    expect(canUseCandidateTag("1.4.2", "2.0.0beta")).toBeFalse();
    expect(canUseCandidateTag("1.4.2", "1.5.0")).toBeTrue();
    expect(canUseCandidateTag("2.0.0-rc1", "2.0.0beta")).toBeTrue();
  });
});

describe("registry tag shape", () => {
  test("accepts releases shaped like the pin", () => {
    expect(hasSameTagShape("0.35.27", "0.35.28")).toBeTrue();
    expect(hasSameTagShape("v1.26.1-p0", "v1.27.0-p12")).toBeTrue();
  });

  // Pipeline Components pushes bare short-commit tags such as 8102820 beside its releases.
  test("rejects build tags of another shape", () => {
    expect(hasSameTagShape("0.35.27", "8102820")).toBeFalse();
    expect(hasSameTagShape("0.35.27", "amd64-0.35.27")).toBeFalse();
    expect(hasSameTagShape("v1.26.1-p0", "1.22.1-p0")).toBeFalse();
  });
});

describe("git-ref helpers", () => {
  test("parses HEAD commit from ls-remote output", () => {
    const output = "cbe74b570d38aa0c4d42914e7a118bcb3adaee7a\tHEAD\n";
    expect(parseLsRemoteHeadOutput(output)).toBe("cbe74b570d38aa0c4d42914e7a118bcb3adaee7a");
  });

  test("ignores non-head refs and invalid hashes", () => {
    const output = [
      "notasha\tHEAD",
      "1234567890abcdef1234567890abcdef12345678\trefs/heads/main",
      "feedbeef\tHEAD",
    ].join("\n");
    expect(parseLsRemoteHeadOutput(output)).toBeNull();
  });

  test("treats matching full refs as equal", () => {
    expect(
      refsPointToSameCommit(
        "cbe74b570d38aa0c4d42914e7a118bcb3adaee7a",
        "cbe74b570d38aa0c4d42914e7a118bcb3adaee7a"
      )
    ).toBeTrue();
  });

  test("treats matching short/full refs as equal when prefix is long enough", () => {
    expect(refsPointToSameCommit("cbe74b570d38aa0c4d42914e7a118bcb3adaee7a", "cbe74b5")).toBeTrue();
  });

  test("does not match unrelated refs", () => {
    expect(
      refsPointToSameCommit(
        "cbe74b570d38aa0c4d42914e7a118bcb3adaee7a",
        "7c8603f14d8d20ea84435b0b8409a4e1a40147b0"
      )
    ).toBeFalse();
  });
});
