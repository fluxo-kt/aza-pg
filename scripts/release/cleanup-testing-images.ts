#!/usr/bin/env bun
/**
 * Empties the testing package: every version, untagged platform images and attestations included.
 *
 * Nothing in it outlives its publish run, which holds the workflow's concurrency group from the first sweep to the
 * last. The target is fixed and there are no options, so no call can reach the production package.
 */

import { $ } from "bun";
import { error, info, success } from "../utils/logger";

const VERSIONS = "/orgs/fluxo-kt/packages/container/aza-pg-testing/versions";

const list = await $`gh api --paginate ${`${VERSIONS}?per_page=100`} --jq ${".[].id"}`
  .nothrow()
  .quiet();
if (list.exitCode !== 0) {
  error(`Cannot list the testing package: ${list.stderr.toString().trim()}`);
  process.exit(1);
}
const ids = list.stdout.toString().split("\n").filter(Boolean);

let failed = 0;
for (const id of ids) {
  const result = await $`gh api --method DELETE ${`${VERSIONS}/${id}`}`.nothrow().quiet();
  if (result.exitCode === 0) continue;
  const reason = result.stderr.toString().trim();
  // GHCR never deletes a package's last version or a public one downloaded more than 5000 times.
  if (/last (tagged )?version|5,?000 downloads/i.test(reason)) info(`Kept ${id}: ${reason}`);
  else {
    failed++;
    error(`Could not delete ${id}: ${reason}`);
  }
}
if (failed) process.exit(1);
success(`Swept ${ids.length} testing image versions`);
