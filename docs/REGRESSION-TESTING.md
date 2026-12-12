# Regression Testing

How the extension regression suites run and how to maintain their expected outputs.

## Overview

Two suites check extension behaviour against the image:

- **Tier 2** (`scripts/test/test-extension-regression.ts`): each extension's SQL against its expected output.
- **Tier 3** (`scripts/test/test-extension-interactions.ts`): the executor-hook preloads all see the same statement.

Both suites run only extensions whose manifest entry is enabled; an `enabled: false` extension never runs, in either mode.

- **Production mode**: the image's own default preload list.
- **Regression mode**: the server starts with optional preload libraries added (each suite's header names its list).

## Quick Start

```bash
# Both suites in parallel, in production and regression mode (CI's regression lane)
bun scripts/test-all.ts --group regression

# One suite
bun scripts/test/test-extension-regression.ts    # Tier 2: extension SQL vs expected output
bun scripts/test/test-extension-interactions.ts  # Tier 3: extension interactions
```

Each suite takes `--mode=production|regression`; see [Test Mode Selection](#test-mode-selection).

## Test Modes

### Production Mode

Tests exact release image behavior: the container starts with the image's default preload list.

- Image: `aza-pg:pg18` by default (`DEFAULT_TEST_IMAGE` in `scripts/test/image-resolver.ts`); pass another as the first argument

**Use cases:**

- Pre-release validation
- CI/CD fast feedback
- Release candidate testing

**Activation:**

```bash
bun scripts/test-all.ts --group regression
```

### Regression Mode

Adds optional preload libraries to the default list; the set of extensions tested is the same as in production mode. It runs on the release image: the suite starts the server with `POSTGRES_SHARED_PRELOAD_LIBRARIES` set to the longer list.

**Activation:** the `regression` group runs both suites in this mode too; one suite alone: `bun scripts/test/test-extension-regression.ts --mode=regression`.

## Test Tiers

PostgreSQL's own regression suite is not run here: the Nix build already runs it (`make check-world`, nixpkgs' install check) on the exact server the image ships.

### Tier 2: Extension Regression

Extension-specific functionality tests.

**Coverage:** every directory under `tests/regression/extensions/` whose manifest entry is not `enabled: false`; a directory matching no manifest entry fails the run. Writing and updating a test: [tests/regression/extensions/README.md](../tests/regression/extensions/README.md).

**Runner:** `scripts/test/test-extension-regression.ts`

**Usage:**

```bash
# Run all extension tests
bun scripts/test/test-extension-regression.ts

# Run specific extensions
bun scripts/test/test-extension-regression.ts --extensions=hll,pg_partman

# Generate expected outputs
bun scripts/test/test-extension-regression.ts --generate-expected

# Verbose mode
bun scripts/test/test-extension-regression.ts --verbose
```

**Test Structure:**

```
tests/regression/extensions/{extension}/
├── sql/
│   └── basic.sql           # Extension test SQL
└── expected/
    └── basic.out           # Expected output
```

### Tier 3: Extension Interaction Tests

pgaudit, pg_stat_statements and pg_stat_monitor each hook the executor and must call the previous hook; one that breaks the chain silently starves the others while every extension still loads. One tagged statement must therefore produce a pgaudit log line, a pg_stat_statements row and a pg_stat_monitor row in a server running the mode's full preload list.

**Runner:** `scripts/test/test-extension-interactions.ts`

**Usage:**

```bash
bun scripts/test/test-extension-interactions.ts [image] [--mode=production|regression]
```

## CI/CD Integration

The runner is `scripts/test-all.ts`, which owns which suites each group holds.

- **`regression` group** (both modes, release image): `ci.yml` on every push and PR, `publish.yml` before every release, and `regression-tests.yml` on demand against any image reference.

## Test Mode Selection

The runner passes both modes explicitly so an inherited `TEST_MODE` cannot skip the image defaults. For a direct suite invocation, `--mode=production|regression` overrides `TEST_MODE`, which defaults to production.

## Comparing results

Use ordered SELECTs with meaningful column names. Compare psql CSV output exactly, including empty fields, quoted text and numeric precision. SQL text, comments and aligned terminal padding are not results. Run transaction-safe SQL only. The runner rolls back each file and stops on SQL errors. Check expected failures in SQL by their SQLSTATE.

## Generating Expected Outputs

Extension tests require expected output files for comparison.

**Generate for all extensions:**

```bash
bun scripts/test/test-extension-regression.ts --generate-expected
```

**Generate for specific extensions:**

```bash
bun scripts/test/test-extension-regression.ts --extensions=hll,pg_partman --generate-expected
```

Generate only from a known-good image. Any execution failure or empty result must leave the references untouched. Review the changed rows against the intended behavior before committing. A generated answer alone cannot establish correctness.

## Debugging Test Failures

### View Detailed Output

```bash
# Verbose mode
bun scripts/test/test-extension-regression.ts --verbose
```

For one extension, run `bun scripts/test/test-extension-regression.ts --extensions=hll --verbose`. Let the suite start and remove its own server. Reserve `--container` for an already initialized, disposable test server. The SQL files create and drop named objects in `postgres`, and the mode cannot change a running server's preload list.

### Common Issues

**Extension not available:**

- Verify extension enabled in manifest
- Regenerate and rebuild: `bun run generate`, then `bun run build`

**Output mismatch:**

Inspect the differing rows, session settings and extension behavior. Regenerate only for a separately verified change in expected results.

**Container startup failure:**

- Check Docker resources (memory, CPU)
- Review container logs: `docker logs <container>`
- Verify image built correctly: `docker images | grep aza-pg`

## Best Practices

### Test Development

1. **Isolation**: use unique object names in a disposable server. Never commit, reconnect or write outside the transaction.
2. **Deterministic data**: Use fixed timestamps, sorted results
3. **No versions in expected output**: `scripts/docker/extension-version-check.ts` owns versions

### Maintenance

Investigate failures before regenerating. Reuse an existing check unless a distinct behavior would otherwise go untested.

## References

- [PostgreSQL Regression Tests](https://www.postgresql.org/docs/current/regress.html)
- [Testing Best Practices](https://wiki.postgresql.org/wiki/Testing)

## Architecture Decisions

### One Image for Both Modes

**Decision:** Regression mode runs on the release image; there is no separate regression image.

**Rationale:**

- The modes differ only in the preload list, which the suite sets when it starts the container
- A second image definition copies the build and drifts from it, so it fails on its own defects instead of the release image's

### Dual-Mode Testing

**Decision:** Single test codebase adapts to production/regression modes.

**Rationale:**

- The mode changes only the preload list, so one suite covers both without duplicated assertions

### Two Test Tiers

**Decision:** Tier 2 (each extension's SQL against its expected output) and Tier 3 (extension interactions); no Tier 1, because the Nix build already runs PostgreSQL's own suite (`make check-world`) on the server the image ships.
