import { MANIFEST_ENTRIES } from "../extensions/manifest-data";
import { sqlOk } from "../utils/psql";
import { check } from "./test-image-lib";

/**
 * The MAJOR.MINOR of a version string. Upstream tags carry prefixes (`v0.8.7`, `ver_1.2`), and the
 * SQL version in the control file is not the tag: pg_cron v1.6.8 ships `1.6`, and pg_net v0.20.5
 * still ships `0.20.4` (its Makefile pins EXTVERSION separately). MAJOR.MINOR is the finest grain
 * both agree on, and it still catches a build of the wrong release line.
 */
function majorMinor(version: string): string | null {
  return version.match(/(\d+\.\d+)/)?.[1] ?? null;
}

async function compareVersions(container: string): Promise<string> {
  const failures: string[] = [];

  const rows = (s: string) =>
    new Map(
      s
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split("|") as [string, string])
    );
  const available = rows(
    await sqlOk(container, "SELECT name, default_version FROM pg_available_extensions")
  );
  const installed = rows(await sqlOk(container, "SELECT extname, extversion FROM pg_extension"));

  let checked = 0;
  for (const entry of MANIFEST_ENTRIES) {
    if (entry.kind !== "extension" || entry.enabled === false || entry.runtime?.preloadOnly) {
      continue;
    }
    const tag = "tag" in entry.source ? entry.source.tag : undefined;
    const expected = tag ? majorMinor(tag) : null;
    if (!expected) continue; // commit-pinned sources declare no version to compare
    checked++;
    const shipped = available.get(entry.name);
    if (shipped === undefined) {
      failures.push(`${entry.name}: not in pg_available_extensions (manifest ${expected})`);
      continue;
    }
    if (majorMinor(shipped) !== expected) {
      failures.push(`${entry.name}: default_version ${shipped} != manifest ${expected}`);
    }
    const created = installed.get(entry.name);
    if (created !== undefined && majorMinor(created) !== expected) {
      failures.push(`${entry.name}: extversion ${created} != manifest ${expected}`);
    }
  }
  if (checked === 0) failures.push("no manifest extension had a comparable version");
  if (failures.length > 0) throw new Error(failures.join("\n"));
  return `${checked} extensions`;
}

export function testExtensionVersions(container: string) {
  // Run before creation checks so installed versions describe what initdb actually shipped.
  return check("Shipped extension versions match the manifest", () => compareVersions(container));
}
