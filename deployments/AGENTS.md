# deployments/ — hand-written VPS deployment examples

These compose files, scripts and runbooks copy the stacks' setup by hand, and no test suite boots them, so they drift from the image silently. Only `validate`'s `Image Runtime Contract` check and your own proof stand between a change here and an operator's broken deployment.

The single and dual VPS examples are alternatives. Before changing backup or failover checks, trace the selected configuration to its consumer. Missing optional software is no failure. Report untested recovery explicitly. See [recovery design](../docs/ARCHITECTURE.md#backup-strategy).

Keep phase1 standalone. Its Grafana dashboard needs its exporter queries and dedicated monitoring login with database auto-discovery. Including the primary stack would also split settings across two `.env` files because its `env_file` resolves in `stacks/primary/`.

Keep phase1 pooled sessions under each client's own role. Allow only the configured administrator and monitoring login. Store only the lookup credential in PgBouncer's auth file. An entry there bypasses live PostgreSQL checks even after password expiry. Test expiry and renewal with a warm pool and compare direct and pooled logins. Use the same credential setup for Coolify and bare VPS.

Rerun setup against a working pool. The lookup file, existing login passwords and pooled connections must survive unchanged inputs. Check that failed provisioning leaves a retryable credential before changing any database password.

- **Prove a change by booting it and connecting the way its consumers do**: from a sibling container on the compose network, over TCP, with a password — that is how pgbouncer, the exporters and a phase2 replica reach PostgreSQL. A query through `docker exec <postgres> psql` uses the container's Unix socket and proves nothing about them (the image listens on 127.0.0.1 unless `POSTGRES_BIND_IP` is set).
- **Use the image's `/usr/local/bin/healthcheck.sh` as the Compose probe and wait on Compose health in setup.** A socket probe can accept the temporary initdb server. Run the changed setup command with an empty volume, then connect from a sibling over TCP. A manual boot that seeds credentials itself cannot prove setup order or failure reporting.
- **A runbook command is proven only by running it** against a real primary/replica, substituting only IPs, names and the image. Before/after controls read the pre-fix file from a commit hash, never `HEAD` (after your commit, `HEAD` is the fix).
- **Commands that run inside the container use `"$PGDATA"`**, single-quoted so the container expands it; pgBackRest config names no `pg1-path`: the image sets `PGBACKREST_PG1_PATH` to its PGDATA (the environment overrides the file), so backups follow the automatic major upgrade. Mount the data volume at `/var/lib/postgresql`: PG18 refuses to start on the pre-18 `/var/lib/postgresql/data` mount.
- **A fix here belongs in `stacks/` and `docs/` too, and the reverse**: `rg` the setting across all three before committing.
