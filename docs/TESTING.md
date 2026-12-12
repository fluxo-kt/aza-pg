# Testing Guide

Start with the failure an operator would notice. Reuse an existing suite unless the case needs a different environment.

## Table of Contents

1. [Writing a Docker Suite](#writing-a-docker-suite)
2. [Regression Testing](#regression-testing)
3. [Session Isolation Pattern](#session-isolation-pattern)
4. [Testing Extension Functionality](#testing-extension-functionality)
5. [Common Pitfalls](#common-pitfalls)
6. [Coverage](#coverage)
7. [Running Tests](#running-tests)

## Writing a Docker Suite

Name and register a suite as [Adding a Test](#adding-a-test) says; never name a Docker suite `*.test.ts`, because the unit-test glob runs those without Docker. Image checks that share one container belong in `scripts/docker/test-image-lib.ts`, not a new suite.

Every suite must:

- [ ] Test behaviour an operator would notice (a wrong value, a refused connection, lost data). A check that an extension exists or loads is not a test: the `CREATE EXTENSION` a behaviour check runs already fails when it does not.
- [ ] Run what ships: the image's defaults, with the reason inline for any override that is the subject under test.
- [ ] Pass `POSTGRES_PASSWORD`, or the container exits at once.
- [ ] Observe readiness with `await waitForPostgres({ container, timeout })` (`scripts/utils/docker.ts`), never a fixed sleep.
- [ ] Name containers with `generateUniqueContainerName()` and remove them with `docker rm -f -v` in `finally`, never only on the success path.

Use the disposable server lifecycle in `scripts/test/test-extension-regression.ts` for one-shot tests. Reuse `TEST_SERVER` and the shared startup timeout. Diagnose a timeout from the logs before changing the limit.

## Regression Testing

Run `bun scripts/test-all.ts --group regression` for both preload modes. See [regression testing](REGRESSION-TESTING.md) for mode selection and [fixture guidance](../tests/regression/extensions/AGENTS.md) before generating expected rows.

For PGMQ, prefer `bun scripts/test-all.ts scripts/test/test-pgmq-functional.ts`. Direct `--container=NAME` runs require a test server where the postgres role can create and drop a private database and install the extensions. A hard kill can leave that database behind. Verify ownership before removing anything.

## Session Isolation Pattern

### Critical Concept

PostgreSQL session-local state (LOAD, SET, hypothetical indexes) does **not persist** across separate SQL invocations. Every test helper that spawns one `psql` process per call loses it between calls: `psql()`/`sqlOk()` in `scripts/docker/test-image-lib.ts` (pass an array to run several statements in one session) and the suites' local `runSQL()` helpers. The examples below use `runSQL()` for any such helper.

### The Problem

```typescript
// ❌ WRONG - Session state lost between calls
await runSQL("LOAD 'auto_explain'");
await runSQL("SET auto_explain.log_min_duration = 0");
await runSQL("SELECT count(*) FROM test_table"); // auto_explain NOT active
```

Each `runSQL()` creates a new session. The `LOAD` and `SET` commands execute in one session, then that session closes. The final SELECT runs in a completely different session where auto_explain was never loaded.

### The Solution

```typescript
// ✅ CORRECT - Single session preserves state
await runSQL(`
  LOAD 'auto_explain';
  SET auto_explain.log_min_duration = 0;
  SELECT count(*) FROM test_table;  -- auto_explain IS active
`);
```

Use multi-statement SQL blocks within a single `runSQL()` call. All commands execute in the same session, preserving state throughout.

### Real-World Examples

#### Example 1: auto_explain Plan Logging

```typescript
await test("auto_explain - Verify plan logging", "observability", async () => {
  // Execute query in same session where auto_explain is loaded
  const result = await runSQL(`
    LOAD 'auto_explain';
    SET auto_explain.log_min_duration = 0;
    SELECT count(*) FROM test_vectors;
  `);
  assert(result.success, "Query execution with auto_explain failed");
});
```

**Why**: `LOAD 'auto_explain'` and `SET` commands must be in same session as the SELECT query they affect.

#### Example 2: HypoPG Hypothetical Indexes

```typescript
await test(
  "hypopg - Create and verify hypothetical index",
  "performance",
  async () => {
    // Create and verify in same session (hypothetical indexes are session-local)
    const result = await runSQL(`
    SELECT * FROM hypopg_create_index('CREATE INDEX ON test_hypopg (val)');
    SELECT count(*) FROM hypopg_list_indexes;
  `);
    const lines = result.stdout.split("\n").filter((l) => l.trim());
    const count = parseInt(lines[lines.length - 1]);
    assert(result.success && count > 0, "Failed to create hypothetical index");
  }
);

await test(
  "hypopg - Verify planner uses hypothetical index",
  "performance",
  async () => {
    const result = await runSQL(`
    SELECT * FROM hypopg_create_index('CREATE INDEX ON test_hypopg (val)');
    EXPLAIN SELECT * FROM test_hypopg WHERE val = 500;
  `);
    assert(result.success, "EXPLAIN query failed with hypothetical index");
  }
);
```

**Why**: HypoPG indexes exist **only in the current session**. Creating an index in one `runSQL()` call means it's gone by the next call.

**Pattern**: Each test creates its own hypothetical index within the same session where it's used, since indexes don't persist.

#### Example 3: Session vs Persistent State

```typescript
// ✅ Persistent state - can split across calls
await runSQL("CREATE TABLE test_table (id int)");
await runSQL("INSERT INTO test_table VALUES (1)");
await runSQL("SELECT * FROM test_table"); // Table persists

// ❌ Session-local state - MUST be in one call
await runSQL(`
  CREATE TEMP TABLE session_table (id int);
  INSERT INTO session_table VALUES (1);
  SELECT * FROM session_table;  -- Must query in same session
`);
```

**Rule**: If it's session-local (TEMP tables, LOAD, SET, HypoPG), keep it in one `runSQL()` block.

## Testing Extension Functionality

Add image checks as `test<Name>(container)` functions returning a `TestResult` and register them in `scripts/docker/test-image.ts`. See [Reuse the test server](../scripts/AGENTS.md) for when a check needs its own startup. `psql(container, statements)` returns `{ ok, out, err }` and `sqlOk()` throws with psql's error. Statements passed as one array run in one session.

Each check asserts a value only a working extension produces (a ranked result, a decrypted plaintext, a row a scheduled job wrote). Never assert only that `CREATE EXTENSION` succeeded or that a version is set: the first already fails any behaviour check, and `scripts/docker/extension-version-check.ts` owns versions.

`docker/postgres/docker-entrypoint-initdb.d/01-extensions.sql` creates the precreated extensions in dependency order.

## Common Pitfalls

### 1. Session State Lost

**Symptom**: Extension works in manual testing but fails in automated tests.

**Cause**: Session-local state not preserved across `runSQL()` calls.

**Fix**: Use multi-statement SQL blocks in single `runSQL()` call.

### 2. HypoPG Indexes Disappear

**Symptom**: `hypopg_list_indexes` returns 0 rows after creating index.

**Cause**: Index created in different session than where it's queried.

**Fix**: Create and query hypothetical indexes in same `runSQL()` call.

```typescript
// ❌ WRONG
await runSQL("SELECT * FROM hypopg_create_index('...')");
const list = await runSQL("SELECT * FROM hypopg_list_indexes"); // Empty!

// ✅ CORRECT
const result = await runSQL(`
  SELECT * FROM hypopg_create_index('...');
  SELECT * FROM hypopg_list_indexes;
`);
```

### 3. Output Parsing Errors

**Symptom**: Test fails with `parseInt(NaN)` or "count is not a number".

**Cause**: Unexpected output format from query.

**Fix**: Filter empty lines, handle headers, parse last line:

```typescript
const lines = result.stdout.split("\n").filter((l) => l.trim());
const count = parseInt(lines[lines.length - 1]);
assert(!isNaN(count), "Failed to parse count");
```

### 4. LOAD Commands Not Active

**Symptom**: Hook-based extension (auto_explain, pg_plan_filter) has no effect.

**Cause**: `LOAD` executed in different session than query.

**Fix**: Load extension in same SQL block as query:

```typescript
await runSQL(`
  LOAD 'auto_explain';
  SELECT * FROM data;
`);
```

### 5. Replication Slot Already Exists

**Symptom**: `ERROR: replication slot "test_slot" already exists`

A collision does not establish ownership. Use a fresh disposable server and create a unique slot. Never reuse or drop a pre-existing slot. Clean up the slot you created in `finally` or remove its disposable server.

### 6. Temp Tables Not Found

**Symptom**: `ERROR: relation "temp_table" does not exist`

**Cause**: Temp table created in different session.

**Fix**: Create and use temp tables in same `runSQL()` call:

```typescript
await runSQL(`
  CREATE TEMP TABLE session_data (id int);
  INSERT INTO session_data VALUES (1);
  SELECT * FROM session_data;
`);
```

### 7. Hook Extensions Not Working

**Symptom**: pg_safeupdate doesn't block UPDATE without WHERE, or supautils GUC parameters not found.

**Cause**: The library is missing from `shared_preload_libraries`. `safeupdate` (pg_safeupdate) is in the image's default list, so it goes missing only when an override drops it; `supautils` and `plan_filter` are optional preloads.

**Fix**: Copy the [generated defaults](../docker/postgres/IMAGE-CONTENTS.txt) in order and omit spaces. Append `,plan_filter` or `,supautils` and set `POSTGRES_SHARED_PRELOAD_LIBRARIES` to the full result.

**Note**: Hook-based extensions don't use CREATE EXTENSION - they load via preload libraries.

### 8. Docker Credential Helper Not Found

**Symptom**: PgBouncer tests fail with error: `docker-credential-osxkeychain: executable file not found in $PATH`

Check the child process's `PATH` and `DOCKER_CONFIG`. Preserve the inherited environment when passing overrides. Never remove credential storage from a maintainer's Docker config to make tests pass.

Stack tests use `scripts/utils/docker-test-config.ts`. It selects isolated configuration when none of the helpers it probes responds. A different working helper can mask a missing configured one. Check the executable named by Docker.

### 9. Missing preloads

Leave `POSTGRES_SHARED_PRELOAD_LIBRARIES` unset when testing image defaults. An incomplete override can hide or cause a failure. Compare the running server's `SHOW shared_preload_libraries` with [the generated preload order](../docker/postgres/IMAGE-CONTENTS.txt). Use `preloadOverride` from `scripts/test/lib/test-mode.ts` for optional regression preloads.

## Coverage

The extension catalogue is the generated table in [EXTENSIONS.md](EXTENSIONS.md). What each suite proves is written in its header and its group in [Running Tests](#running-tests); no hand-kept count or matrix is kept here, because one goes stale with every added check.

**When to update tests:**

- Extension added or changed → its behaviour check in `scripts/docker/test-image-lib.ts`, and a regression directory if its SQL output is worth pinning ([fixture guidance](../tests/regression/extensions/AGENTS.md))
- Auto-config logic changed → `scripts/test/test-auto-config.ts` and `scripts/test/test-auto-config-units.test.ts`

## Running Tests

`SUITES` in `scripts/test-all.ts` is the only list of Docker suites; each suite belongs to one group. CI, publish and the manual build workflow run suites only as `bun scripts/test-all.ts --group <group> --image <ref>`.

When the local default image does not ship the major-upgrade machinery, the runner rebuilds a missing or stale migration image before starting suites that need it. A custom image selected with `--image` must provide its matching variant under the same tag with `-major-upgrade` appended.

```bash
bun run test                                  # every routine group against the local build (aza-pg:pg18)
bun run test:all                              # build + validate:all + every routine group
bun scripts/test-all.ts --group stacks        # one group; comma-separate several
bun scripts/test-all.ts --image ghcr.io/fluxo-kt/aza-pg:18
bun scripts/test-all.ts --shuffle             # random order; prints the seed, replay with --shuffle=<seed>
bun scripts/test-all.ts scripts/test/test-pgflow.ts   # one suite (bun:test suites need this runner)
```

| Group        | Proves                                                                                                                      |
| ------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `extensions` | every enabled extension and tool works in the image; disabled ones are absent                                               |
| `security`   | authentication, roles, pgAudit and network binding defaults                                                                 |
| `stacks`     | the compose stacks (PgBouncer, exporters, replica) in private staged copies                                                 |
| `features`   | auto-config, backup/restore, pgflow and its upgrade command, pg_cron, error handling                                        |
| `regression` | each enabled extension's SQL against its expected output, and extension interactions, also with the optional preloads added |

The runner sizes parallelism from Docker's CPUs. Each suite owns its process and resources. Use `--shuffle` to expose order dependencies. The runner reports each result on completion and exits nonzero on failure.

### Adding a Test

- **Docker-free unit test:** `scripts/**/<name>.test.ts`; `bun run validate` finds it by glob.
- **Docker suite:** `scripts/**/test-<name>.ts` plus one `{ path, group }` line in `SUITES`. `validate` fails while a `test-*.ts` file is neither in `SUITES` nor imported or run by a suite that is (`scripts/validate/check-suite-registry.ts`), and when a workflow starts a suite file itself. A file that imports `bun:test` is run with `bun test` automatically.
- **Image:** read it with `resolveImageTag()` from `scripts/test/image-resolver.ts` (argument, `--image=`, then `POSTGRES_IMAGE`); `test-all.ts` passes `POSTGRES_IMAGE`.
- **Docker names:** name every container, volume, network and compose project with `generateUniqueContainerName`/`generateUniqueProjectName` from `scripts/utils/docker.ts`, or a string built from one. They carry the suite's test-all scope, so test-all removes whatever a killed suite left and fails a passing suite that left anything; a hand-built name escapes both and collides across concurrent runs.

## References

- **Extension tests:** `scripts/docker/test-image-lib.ts` (run by `scripts/docker/test-image.ts`)
- **Auto-config tests:** `scripts/test/test-auto-config.ts`
- **PgBouncer tests:** `scripts/test/test-pgbouncer-healthcheck.ts` (happy path)
- **PgBouncer failure tests:** `scripts/test/test-pgbouncer-failures.ts` (PgBouncer entrypoint input rejections)
- **Hook extension tests:** `scripts/test/test-hook-extensions.ts`
- **Replica stack tests:** `scripts/test/test-replica-stack.ts` (replication validation)
- **Single stack tests:** `scripts/test/test-single-stack.ts` (standalone validation)
- **Image test harness:** `scripts/docker/test-image.ts` (comprehensive image validation)
- **Extension manifest:** `docker/postgres/extensions.manifest.json`
- **Auto-config entrypoint:** `docker/postgres/docker-auto-config-entrypoint.sh`
- **Init Order**: `docker/postgres/docker-entrypoint-initdb.d/` for extension creation sequence

---

**Key Takeaway**: When testing session-local PostgreSQL features (LOAD, SET, HypoPG, TEMP tables), always use multi-statement SQL blocks within a single `runSQL()` call. This preserves session state and prevents "feature not active" or "object not found" errors.
