#!/usr/bin/env bun
/**
 * Refuses a shipped postgresql.conf that sets something the entrypoint auto-tunes. The tuned value outranks every config
 * file (docs/ARCHITECTURE.md "Configuration Hierarchy"), so the line would never apply and mislead its reader.
 * Malformed lines and unknown settings need no check here: the server refuses them when a suite starts the stack.
 */

import { join } from "node:path";
import { error, success } from "../utils/logger";

const REPO_ROOT = join(import.meta.dir, "../..");
const ENTRYPOINT = "docker/postgres/docker-auto-config-entrypoint.sh";
const CONFIGS = [
  "docker/postgres/configs/postgresql-base.conf",
  "stacks/primary/configs/postgresql-primary.conf",
  "stacks/replica/configs/postgresql-replica.conf",
  "stacks/single/configs/postgresql.conf",
];

// Its unconditional AUTO_SETTINGS=( … ) list. Names it adds only under a condition (max_wal_senders=0 with
// wal_level=minimal) still apply from a config file otherwise.
const script = await Bun.file(join(REPO_ROOT, ENTRYPOINT)).text();
const list = /AUTO_SETTINGS=\(([\s\S]*?)\n\)\n/.exec(script)?.[1] ?? "";
const tuned = new Set([...list.matchAll(/"([a-z_][a-z0-9_.]*)=/g)].map((match) => match[1]));
// An empty or partial list would pass every config; shared_buffers is always tuned.
const problems = tuned.has("shared_buffers")
  ? []
  : [`Cannot read AUTO_SETTINGS from ${ENTRYPOINT}`];

for (const file of CONFIGS) {
  const text = await Bun.file(join(REPO_ROOT, file)).text();
  const names = [...text.matchAll(/^([a-z_][a-z0-9_.]*)\s*=/gm)].map((match) => match[1]);
  if (names.length === 0) problems.push(`${file} sets nothing`);
  for (const name of names)
    if (tuned.has(name))
      problems.push(
        `${file}: remove ${name}. The entrypoint tunes it, so this value never applies.`
      );
}

for (const problem of problems) error(problem);
if (problems.length > 0) process.exit(1);
success(`${CONFIGS.length} shipped configs set nothing the entrypoint tunes`);
