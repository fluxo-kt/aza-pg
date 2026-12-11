/**
 * Single source of truth for all generated files
 *
 * Used by:
 * - pre-commit.ts: Auto-stage these files when manifest changes
 * - generate-all.ts: Formats JSON whose writer leaves it unformatted
 * - verify-generated.ts: Fails when `bun run generate` would change any of them
 *
 * When adding a new generator, add its output file(s) here: a file missing from this list is neither
 * auto-staged nor checked for staleness.
 */

// The docs writers format their own outputs so they can be run on their own.
export const GENERATED_JSON_TO_FORMAT = [
  "docker/postgres/extensions.manifest.json",
  "docker/postgres/previous-image.json",
  ".github/workflow-config.json",
] as const;

export const GENERATED_FILES = [
  ...GENERATED_JSON_TO_FORMAT,
  // Docker artifacts
  "docker/postgres/healthcheck.sh",
  "docker/postgres/docker-auto-config-entrypoint.sh",
  "docker/postgres/docker-entrypoint-initdb.d/01-extensions.sql",
  "docker/postgres/IMAGE-CONTENTS.txt",

  // Documentation
  "docs/.generated/docs-data.json",
  "docs/EXTENSIONS.md",

  // PostgreSQL configs - base
  "docker/postgres/configs/postgresql-base.conf",

  // PostgreSQL configs - primary stack
  "stacks/primary/configs/postgresql-primary.conf",
  "stacks/primary/configs/pg_hba.conf",
  "stacks/primary/configs/pg_ident.conf",

  // PostgreSQL configs - replica stack
  "stacks/replica/configs/postgresql-replica.conf",
  "stacks/replica/configs/pg_hba.conf",
  "stacks/replica/configs/pg_ident.conf",

  // PostgreSQL configs - single stack
  "stacks/single/configs/postgresql.conf",
  "stacks/single/configs/pg_hba.conf",
  "stacks/single/configs/pg_ident.conf",
] as const;

export type GeneratedFile = (typeof GENERATED_FILES)[number];
