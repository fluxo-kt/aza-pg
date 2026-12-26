#!/usr/bin/env bun
/**
 * Formats our SQL with .sql-formatter.json: `bun scripts/format-sql.ts [--write] [files…]`. Without `--write` it only
 * checks, and exits 1 when a file would change. Named files limit it to those; the pre-commit hook names the staged
 * ones, because other people may be editing the rest.
 */

import { format } from "sql-formatter";
import config from "../.sql-formatter.json";
import { workingTreeTrackedFiles } from "./utils/git-files";

const [write, named] = [
  Bun.argv.includes("--write"),
  Bun.argv.slice(2).filter((a) => a !== "--write"),
];
// pgflow's own SQL stays byte for byte as upstream ships it.
const files = (named.length > 0 ? named : await workingTreeTrackedFiles()).filter(
  (file) => file.endsWith(".sql") && !file.includes("tests/fixtures/pgflow/")
);

let unformatted = 0;
for (const file of files) {
  const text = await Bun.file(file).text();
  const formatted = format(text, config as Parameters<typeof format>[1]);
  if (formatted === text) continue;
  if (write) await Bun.write(file, formatted);
  else unformatted++;
  console.log(`${file}: ${write ? "formatted" : "not formatted; run `bun run validate:fix`"}`);
}
if (unformatted > 0) process.exit(1);
