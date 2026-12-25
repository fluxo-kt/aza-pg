#!/usr/bin/env bun
/**
 * Keeps `bun install`'s CVE gate armed: the scanner stays configured, and a CVE is ignored only in `.bun-osv.json`,
 * with a reason and an end date. The scanner itself accepts ignores without either and then hides the CVE for good,
 * so nothing else would notice (docs/TOOLING.md "Bun OSV install gate").
 */

import path from "node:path";
import { type } from "arktype";
import { workingTreeTrackedFiles } from "../utils/git-files";
import { error, success } from "../utils/logger";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
// The stock @bun-security-scanner/osv has no expiring ignores.
const SCANNER = "bun-osv-scanner-extended";
// Each hands the scanner ignore rules from outside .bun-osv.json. Split so this file does not match itself.
const BYPASS_ENV = new RegExp(`\\b(BUN_)?OSV_${"IGNORE"}_(FILE|PKG|ADVISORY)\\b`);

const read = (file: string) => Bun.file(path.join(REPO_ROOT, file));
const problems: string[] = [];

const bunfig = Bun.TOML.parse(await read("bunfig.toml").text()) as {
  install?: { security?: { scanner?: string } };
};
const packageJson = await read("package.json").json();
if (bunfig.install?.security?.scanner !== SCANNER || !packageJson.devDependencies?.[SCANNER])
  problems.push(`bunfig.toml [install.security] and devDependencies must both name ${SCANNER}`);

const Ignores = type({
  "+": "reject",
  ignore: type({
    "advisory?": "string > 0",
    "package?": "string > 0",
    "range?": "string",
    reason: "string > 0",
    expires: "string.date.iso",
  })
    .narrow((entry, ctx) =>
      entry.advisory || entry.package ? true : ctx.mustBe("matched by advisory or package")
    )
    .array(),
});
const ignores = Ignores(await read(".bun-osv.json").json());
if (ignores instanceof type.errors)
  problems.push(
    `.bun-osv.json: ${ignores.summary}. Prefer a package.json override to a patched version.`
  );
else
  for (const { advisory, package: name, expires } of ignores.ignore)
    if (Date.parse(expires) <= Date.now())
      problems.push(
        `.bun-osv.json: the ignore for ${advisory ?? name} ended on ${expires}. Fix the CVE or justify it again.`
      );
if (packageJson.bunOsv) problems.push("package.json bunOsv: move its ignores to .bun-osv.json");

for (const file of await workingTreeTrackedFiles())
  if (
    /^(\.github|\.1code|scripts)\/|^package\.json$/.test(file) &&
    BYPASS_ENV.test(await read(file).text())
  )
    problems.push(
      `${file} sets an OSV ignore variable, which hides CVEs with no reason or end date`
    );

for (const problem of problems) error(problem);
if (problems.length > 0) process.exit(1);
success("CVE gate armed: scanner pinned, every ignore justified and dated");
