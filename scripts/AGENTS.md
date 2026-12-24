# scripts/: Bun TS tooling and test suites

Rules for code under `scripts/`. Root `AGENTS.md` applies too.

When switching local build architectures, preserve the native image and store. Classic Docker can bind an index digest to one platform. Resolve the other platform from that exact index and verify the loaded architecture before running its tests. Emulation cannot qualify native performance.

**Before changing a suite or fixture:**

- Keep each startup's inputs separate. In upgrade tests, initialize the predecessor without other clusters present. Add competing clusters when testing selection, since their presence turns fresh startup into recovery.
- Treat generated expectations as writes. Reject failed or empty executions before replacing any reference. Prove a late failure preserves earlier files. Compare deterministic results directly so cosmetic source edits cannot change the verdict.

- Establish ownership first. A supplied container is borrowed. Run destructive cases only in a disposable target you own. Prove a colliding user object survives success, failure and interruption. Never infer ownership from a name.
- Identify the distinct failure each check catches. Delete assertions that repeat types, registration, implementation details or stronger behavior checks. Use the actual consumer to judge inputs. A local parser that disagrees with Docker can reject a valid image and approve an invalid one.
- Exercise shipped defaults without installing or repairing missing prerequisites. Pin each runner variant explicitly and try a conflicting environment. Reuse the production configuration builder for overrides. Fail setup errors immediately and require the intended cause of a negative result, since a dead server also returns failure.

**Bun APIs (ALWAYS prefer)**:

- `Bun.file()`, `Bun.write()` over fs/promises
- `Bun.$` or `Bun.spawn()` over child_process
- `Bun.env` over process.env
- Exception: `path` module (no Bun alternative), `stat()` from node:fs for directory checks (Bun.file.exists only works for files)

**`Bun.spawn()` pipe deadlock rule** — OS pipe buffer is ~64KB; exceeding it blocks the child writing, deadlocking `proc.exited`. **Three mandatory patterns**:

- **Exit-code only**: `stdout: "ignore", stderr: "ignore"` — no pipe, no risk
- **One stream needed**: unused stream → `"ignore"`, use `Promise.all([new Response(proc.stdout).text(), proc.exited])`
- **Both streams needed**: `Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])`
- **NEVER**: `await proc.exited` THEN read streams — guaranteed deadlock for large output (docker info, docker logs, git ls-remote, etc.)
- **Bun `$` throws on non-zero exit**: an `if (result.exitCode !== 0)` branch needs `.nothrow()` before `.quiet()`/`.text()`, or it is dead code and the command's output is lost
- **Bun `$` starts only when awaited or `.then`-ed**: `` void $`docker rm …` `` in a timer or cleanup never runs; fire-and-forget uses `Bun.spawn([...], { stdout: "ignore", stderr: "ignore" })`. A `` const side = $`…` `` meant to run beside other work runs only at its later `await`, i.e. after that work: start it with `.then((r) => r)`
- **DRY**: use `isDockerDaemonRunning()` from `utils/docker.ts` — NEVER reimplement local `isDockerAvailable()` variants

## Tests

Import fixed test inputs as data (use `with { type: "text" }` for source text) so `bun test --changed` sees the dependency. Include the input kind in staged unit selection in `validate.ts`. Prove changing only the data runs its readers and skips unrelated tests.

**Match file discovery to the bytes being checked.** A working-tree scan of tracked files must include staged additions and skip unstaged deletions. A scan of a committed revision must read both paths and bytes from that revision. Exercise an addition and a deletion before changing how either scan selects files. Use `workingTreeTrackedFiles` for the working tree. Include a filename Git quotes in the probe, since splitting lines can silently lose it. For the commit candidate use `stagedChanges`. Select checks from both sides of renames and deletions, but send only regular destination files to fixers. Use literal Git pathspecs when restaging.

**Read Compose image references through `utils/stack-images.ts`'s YAML reader.** Pass the actual reference from `services.*.image` to pin consumers. A line search can silently omit a quoted or folded scalar from the update and security inventories. Keep distinct digests separate for scanning. Compare each current tag with its registry digest to catch rebuilds between releases.

**Validate destructive CLI requests before any remote call.** Listing and mutation must be exclusive. Reject forbidden targets, ambiguous selection and numbers that can widen deletion through coercion. Before deleting, require a complete, validated inventory and show or reject every affected alias of a selected version. Retry transient failures within the operation's budget and report permission failures immediately.

**Protect OCI dependencies during partial cleanup.** Use tags and timestamps to select candidates. Use digest references to decide what may be deleted. Include index children and attestations, and fail before deletion when the retained graph cannot be read. Run partial cleanup with no competing package writer. A full disposable-package sweep has no retained graph to read.

- **A test that needs Docker MUST be named `test-*.ts`, never `*.test.ts`**: the unit-test glob runs every `*.test.ts` without Docker, so it fails there. Every `*.test.ts` must pass without Docker. Add each `test-*.ts` to `SUITES` in `scripts/test-all.ts` with its group (`validate` fails until you do).
- **Every test server of the image runs under `TEST_SERVER` (tmpfs PGDATA) or `TEST_SERVER_MEMORY` (volume PGDATA)** from `utils/docker.ts`: 1 GB without swap, the low end of what PostgreSQL gets on the 2 GB VPS most deployments use. Without a limit auto-config tunes from the whole Docker VM, so suites prove nothing about production and parallel ones OOM-kill each other's backends; `--memory` without `--memory-swap` doubles the limit with swap. `Subprocess Calls` in `validate` refuses both. A memory measurement reads the container's own cgroup (`memory.events` `oom_kill`, `memory.stat` `anon` + `shmem`; shmem holds shared_buffers and each parallel query's segment): `memory.peak` includes reclaimable page cache, so reaching the limit proves nothing, and the Docker VM's kernel log can rotate past an event before it is read. Measure under load with PGDATA on a volume: on tmpfs, sorts and hashes spilling to temp files are charged to the memory limit.
- **Memory tests**: Sample through client and maintenance exit. A timed pgbench run can still have active queries past its requested duration. Require successful completion of each load generator, sampler and cgroup read before reporting a pass.
- **`$.env()` REPLACES the whole subprocess env**: `$.env({ COMPOSE_PROJECT_NAME: name })` drops PATH, HOME and DOCKER_CONFIG, so pulling an uncached image fails with `docker-credential-osxkeychain: executable file not found`. ALWAYS spread it: `$.env({ ...Bun.env, COMPOSE_PROJECT_NAME: name })`.

**Bun shell `rm -rf` fails on deep trees** with "Directory not empty" (e.g. pgroonga regression trees 7+ levels deep, like `expected/full-text-search/text/single/compatibility/v2`). For any directory that may be deep, do NOT use `` $`rm -rf dir` ``; use `import { rm } from "node:fs/promises"; await rm(dir, { recursive: true, force: true })`.

**Tool checks**: `testToolsPresent` finds each enabled tool by its manifest entry's `binaryPath` (executable) or `soFileName` (library under `pg_config --pkglibdir`); `validate-manifest.ts` rejects a tool naming neither, so a new tool cannot ship unchecked. Paths containing the PG major come from the running server (`pg_config`, `SHOW server_version_num`) — NEVER hardcode `postgresql/18/`.

**Reuse the test server**: Register image checks in `scripts/docker/test-image.ts` and reuse its server whenever the checks need the same image, settings and database state. Run fresh-state checks before mutations and exclude operator-supplied containers when initdb state matters. Start a separate server only when the check requires different settings, state or lifecycle.

**One deadline per local lane**: Stop dispatching and terminate active suite process groups before the lane ceiling. Reserve time for failure logs and the final Docker sweep. A queued suite left unrun or an unread cleanup scope fails the lane. Exercise the real hung-child path and check both queued work and resource removal before changing the deadline.

**All checks in `test-image.ts` share one container**: wrap `ALTER EVENT TRIGGER ... DISABLE` in try/finally with `ENABLE` in `finally`; a missed re-enable breaks every later check in the suite.

**INSERT Idempotency**: Tests using `CREATE TABLE IF NOT EXISTS` + unconditional `INSERT` produce wrong counts when a container is reused (`test-image.ts --container=<name>`). ALWAYS add `TRUNCATE tablename RESTART IDENTITY` before INSERTs when the test asserts exact row counts or id values.

**Custom index types with external storage (PGroonga keeps Groonga files)**: `TRUNCATE` does NOT reliably clear that storage. A check MUST: (1) `DROP INDEX IF EXISTS`, which purges it; (2) insert all rows; (3) then run `CREATE INDEX` without `IF NOT EXISTS`. `IF NOT EXISTS` skips the rebuild, so stale data piles up. DROP may come before or after TRUNCATE. RUM uses normal PostgreSQL pages (no external storage) but follows the same pattern for consistency.

**psql Session Isolation**: Docker suites run SQL only through `scripts/utils/psql.ts`, never a local `docker exec … psql` wrapper. Select user, database, host, port and env there. Keep each `SET` and the query it affects in one call because each call opens a new session. Use `psql` or `sqlOk` for one command or an array of commands. Use `sqlScript` for trusted scripts needing separate commits or exact rows. A single `-c` around several statements can put `CREATE DATABASE` inside a transaction, and trimming can hide an empty first row.

**pgflow upgrades**: Check the task identity and status at each handoff. A worker can claim the same task twice after stalled-task recovery. When testing an operator pause, apply it before claiming work and verify it survives the upgrade.

**Postgres Entrypoint Readiness**: Use `waitForPostgres({ container })` from `utils/docker.ts` for fresh and reused data directories, including published images. It waits for the current start's initialization marker and final server message, then executes `SELECT 1`. A socket readiness probe can reach the temporary initdb server, and a published image may have no Docker health check. When testing the health check itself, inspect Docker health explicitly.

**Disposable resources**: Register each resource as soon as it is created. Clean up whatever exists after a partial start, then verify those exact resources are gone. An absent later resource must never stop cleanup of an earlier one. Use `tmpdir()` for suite scratch so the parent can remove it after killing a child. Test interruption after file creation as well as a normal exit. For disposable image imports, declare `importsImages` in `SUITES` and use the label, repository prefix and tags in `ARCHIVE_FIXTURE`. Prove cleanup removes the interrupted import by tag and preserves other aliases of the same image.

**Extension size probes**: Take one inventory from the candidate's `pg_config --pkglibdir` and follow library symlinks to measure the shipped files. Fail an unreadable or empty inventory. A size warning needs a measured file.

**Subprocess verdicts**: Read exit meanings from the tool and the flags passed. Before mapping nonzero codes, exercise a completed adverse result and an execution failure through the real entry point. If they share a code, give completed findings a distinct code at the tool boundary and preserve the caller's public contract. Never infer a completed check from an error, a missing report or a run that executed no tests: count what ran and fail on none. Parsing a tool's text: FAIL CLOSED (unknown shape = "check failed", never clean); no unit test on pasted output: it stays green when the tool changes.

**`DROP TABLE x CASCADE` keeps functions**: it drops the table's triggers, indexes, constraints and sequences, but NOT the functions its triggers call (a function can serve many tables). Drop every function a check creates explicitly (as `testPlpgsqlCheck` does), or it stays until the container is removed.

**Proving auto-config set a GUC**: `SELECT name FROM pg_settings WHERE name IN (...) AND sourcefile IS DISTINCT FROM '/var/run/postgresql/aza-auto-config.conf'` — any row means auto-config did not set it (default, a config file, or an operator `-c`/`ALTER SYSTEM`, which outrank auto-config). Never use `SHOW`: it always returns a value (the default if nothing set it), so it cannot tell "configured" from "default".

**`enabled: false` ≠ `runtime.defaultEnable: false`**: `enabled: false` means the extension is not in the image, so CREATE EXTENSION fails; select entries with `enabled !== false` first (`enabledEntries()` in `test-image-lib.ts`). `defaultEnable: false` means installed but not precreated in `public`; CREATE EXTENSION works, so it needs no guard. Mixing them up either runs checks on absent extensions or guards installed ones for nothing.

**Precreated extensions**: `testPrecreatedExtensions` reads the expected list from the `v_expected_exts` array in `01-extensions.sql` (plus pg_cron, created by `01b-pg_cron.sh`); edit that file, never a copy in a test — the manifest cannot derive it (`runtime.defaultEnable` covers preload libraries only).

**Membership checks go both ways**: a check of "expected ⊆ actual" must also check "actual ⊆ allowable", or unexpected entries pass unseen. The reverse uses the **allowable** set, not the required one. Example: `testPreloadedExtensions` checks every `defaultEnable:true` lib is in `shared_preload_libraries`, and every lib there is `sharedPreload:true`; checking the reverse against the required set would flag legitimate optional preloads.

**Assert prerequisites first**: `testPostgresConfiguration` (the "Startup state" batch of `test-image.ts`) checks the settings later behaviour checks need, so a failure names the cause. Example: with `wal_level != logical`, `testWal2jsonReplication` fails only with "slot creation failed". Any GUC whose wrong value would make a later check fail obscurely belongs there.

**`cleanupTestData` MUST drop every resource ANY test can create**, even ones the test drops itself: a test that fails early skips its own cleanup, so its resources pile up across failed runs. Example: `testPgmqQueue` creates `test_queue`, so `cleanupTestData` drops it too.

**Proving a volume-leak fix**: get the name of the anonymous volume each container mounted (`docker inspect <c> --format '{{range .Mounts}}{{.Name}}{{end}}'`) and check that exact volume is gone. Never compare total volume counts: a step that leaks on purpose (to show the bug) changes the next step's starting count.
