# docker/postgres/: entrypoint, upgrade and container scripts

Rules for the shell that runs inside the image. Root `AGENTS.md` applies too; the entrypoint is generated from its `.template` (`bun run generate`), so edit the template.

Before changing generated settings, apply [major compatibility](../../docs/VERSION-MANAGEMENT.md#major-postgresql-compatibility). A helper can compute the expected value for a setting the server removed. When a new major removes or replaces a setting we generate, write down what our value protected, set the replacement to protect the same thing, and move its test expectation to the replacement. Never delete the expectation: that hides the lost protection, and the server falls back to a default nobody sized for small containers.

**Count memory as the container charges it.** Before adding or updating a preloaded library, or changing the memory budget, compare `shmem` and `anon` in an idle 512 MB container's `memory.stat` with what the budget assumes. A library can claim its whole limit at start, and a load test that still passes near the limit does not show it.

Keep [WAL storage defaults](../../docs/ENVIRONMENT-VARIABLES.md#postgresql-auto-configuration) independent of device speed and below operator configuration. Check the running server with and without overrides. A filesystem name cannot predict workload latency.

Before changing a shell helper, search its name from the repository root. Tests extract functions from the generated script by name. Run the matching unit files against regenerated output before building an image.

- **Branch on a tool's exit code, not its messages**: text matched from the one message you saw misses the tool's other messages for the same outcome. When only text carries the answer, read every message shape from the tool's source or a probe of each case, and treat an unknown shape as failure (`scripts/AGENTS.md` "Subprocess verdicts").
- **Select files by kind as well as name**: a name pattern written for directories (`pg_*`) also matches files (`pg_hba.conf`). Test `-d`/`-f` with the pattern.
- **Upgrade logic runs on both sides of a future upgrade**: what this image does beside another major's cluster also runs when the next major's release has upgraded the volume and the operator rolls back to this image. `test-major-upgrade.ts` runs only the already published previous release on that side, so a new check is never exercised there: place a newer-major cluster in the suite (as its major-99 case does) for any check that scans other clusters.
- **Fence the transfer until the new cluster is committed**: Reject startup while transfer state is ambiguous, even when the target has `PG_VERSION`. Persist completion before reclaiming old binaries. Exercise both interruption before completion and cleanup failure after it against a real volume.
- **Lock the directory PostgreSQL will serve before modifying cluster files.** Check both forms of `-D`, configuration redirects and a denied lock. A stale PID in one container can name a live server in another. Prove `postgres -C` leaves an empty volume empty even with initialization credentials.
