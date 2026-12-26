# Testing

Start with the failure an operator would notice, and reuse an existing suite unless the case needs a different environment. `scripts/AGENTS.md` holds the rules for writing test code.

## Running tests

`SUITES` in `scripts/test-all.ts` is the only list of Docker suites. CI and publish run them only through it.

```bash
bun run test                                  # every routine group against the local build (aza-pg:pg19)
bun run test:all                              # build + validate:all + every routine group
bun scripts/test-all.ts --group stacks        # one group; comma-separate several
bun scripts/test-all.ts --image ghcr.io/fluxo-kt/aza-pg:19
bun scripts/test-all.ts --shuffle             # random order; prints the seed, replay with --shuffle=<seed>
bun scripts/test-all.ts scripts/test/test-pgflow.ts   # one suite (bun:test suites need this runner)
```

| Group        | Proves                                                                                                      |
| ------------ | ----------------------------------------------------------------------------------------------------------- |
| `extensions` | every enabled extension and tool works in the image, alone and preloaded together; disabled ones are absent |
| `security`   | authentication, roles, pgAudit and network binding defaults                                                 |
| `stacks`     | the compose stacks (PgBouncer, exporters, replica) in private staged copies                                 |
| `features`   | auto-config, backup/restore, pgflow and its upgrade command, pg_cron, error handling                        |

Each suite's header says what it proves. The runner sizes parallelism from Docker's CPUs, reports each result on completion and exits nonzero on failure. Extensions we patch also run their upstream's own suite, fetched from the upstream repository (`tests/upstream/extension-upstream-tests.nix`).

## Adding a test

- **Without Docker:** `scripts/**/<name>.test.ts`; `bun run validate` finds it by glob.
- **A check of the image that fits the shared server:** a `test<Name>(container)` function in `scripts/docker/test-image-lib.ts`, registered in `scripts/docker/test-image.ts`. When it needs its own server: [Reuse the test server](../scripts/AGENTS.md).
- **A Docker suite:** `scripts/**/test-<name>.ts` plus one `{ path, group }` line in `SUITES`. `validate` fails while the file is neither listed nor used by a listed suite, and when a workflow starts a suite file itself. A file that imports `bun:test` runs with `bun test` automatically.

Every suite must:

- Assert a value only working software produces (a ranked result, a decrypted text, a row a scheduled job wrote). That an extension exists or loads is not a test, since any behaviour check already fails without it; `scripts/docker/extension-version-check.ts` owns versions. Do not retest upstream functions we ship unpatched.
- Run what ships: the image's defaults, with the reason inline for any override. Leave `POSTGRES_SHARED_PRELOAD_LIBRARIES` unset; to add an optional library, append it to `defaultPreloads` (`scripts/test/lib/default-preloads.ts`).
- Take the image from `resolveImageTag()` (`scripts/test/image-resolver.ts`) and start it with `TEST_SERVER` and a `POSTGRES_PASSWORD`.
- Wait with `waitForPostgres({ container, timeout })`, never a fixed sleep. Read the logs before raising a timeout.
- Name containers, volumes, networks and Compose projects with `generateUniqueContainerName` or `generateUniqueProjectName`, and remove them in `finally`. The names carry the suite's scope, so test-all removes what a killed suite left and fails a passing suite that left anything.

## One session per call

Every call of `psql()` or `sqlOk()` opens a new session. `LOAD`, `SET`, temporary tables and HypoPG indexes exist only in the session that made them, so a check that splits them over two calls sees "relation does not exist", an empty `hypopg_list_indexes` or a hook with no effect. Pass the statements as one array:

```typescript
await sqlOk(container, [
  "SELECT * FROM hypopg_create_index('CREATE INDEX ON t (val)')",
  "EXPLAIN SELECT * FROM t WHERE val = 500", // same session: the planner sees the index
]);
```

## When a suite fails for another reason

- **`replication slot … already exists`:** the slot is not yours. Use a fresh server and a unique name; never drop or reuse it.
- **A hook extension has no effect:** compare `SHOW shared_preload_libraries` with [the shipped order](../docker/postgres/IMAGE-CONTENTS.txt). Hook libraries need no `CREATE EXTENSION`.
- **`docker-credential-…: executable file not found`:** the child process lost `PATH` or `DOCKER_CONFIG`; pass the inherited environment along with your overrides. Never remove credential storage from a maintainer's Docker config. The stack suites use `scripts/utils/docker-test-config.ts`, which only helps when no credential helper responds.
