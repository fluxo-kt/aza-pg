# Extension Regression Tests (Tier 2)

Run only on disposable servers. Compare the [CSV results](../../../docs/REGRESSION-TESTING.md#comparing-results) of each `{extension}/sql/basic.sql` with `{extension}/expected/basic.out`. SQL errors must fail generation before any reference changes.

`scripts/test/test-extension-regression.ts` runs every directory here whose manifest entry is not `enabled: false`; a directory whose name matches no manifest entry fails the run. Directories of disabled extensions stay so they run again when the extension is re-enabled.

## Run

```bash
bun scripts/test/test-extension-regression.ts --mode=production    # image defaults even with TEST_MODE set
bun scripts/test/test-extension-regression.ts --mode=regression    # comprehensive preload list
bun scripts/test/test-extension-regression.ts --extensions=hll,pg_partman
```

## Add or update a test

A file here earns its container only with behaviour no check in `scripts/docker/test-image-lib.ts` (the image suite, run on the same lanes) already asserts; a file that reads catalogs or repeats an image check catches nothing more.

1. Write `{extension}/sql/basic.sql` (directory name = manifest entry `name`). Assert behaviour with exact values; never select `extversion` or other version strings — `scripts/docker/extension-version-check.ts` owns versions, and a version in an expected file breaks on every bump.
2. From an independently verified image, run `bun scripts/test/test-extension-regression.ts --mode=production --extensions={extension} --generate-expected`.
3. Review the generated `expected/basic.out` diff line by line before committing: generation records whatever the image does, including a bug.

Each file runs in a transaction in `postgres`. Use unique object names and let the runner roll back. Never commit, reconnect or use nontransactional effects. Keep selected results deterministic.
