# Changelog

All notable changes to the aza-pg Docker image will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

**Focus**: This changelog tracks operator-visible changes to the release Docker image. Changes to shipped Compose files go under **Compose deployments** within the same release.

## [Unreleased]

## [v19.0-202612262106] - 2026-12-26

### Breaking

- **curl 8.23.0 → 8.24.0** no longer checks the certificate Common Name when a Subject Alternative Name is missing. Before upgrading, reissue Common Name-only certificates for HTTPS endpoints used by `http` or `pg_net` with a matching DNS name or IP address in the Subject Alternative Name. The HTTP/2 library nghttp2 moves from 1.70.0 to 1.71.0.

### Changed

- **plpgsql_check 2.12.1 → 2.12.2** stops suggesting an assignment in place of `SELECT INTO` with a common table expression. That rewrite is invalid when the expression modifies rows.
- **vectorscale 0.9.1** uses upstream's AVX2 and FMA distance calculations directly on amd64. The image already requires both instructions.
- **Groonga 16.1.5 → 16.2.0** fixes parallel offline index construction, a generated-column crash and excessive memory use when highlighting with different arguments per row. PGroonga stays at 4.1.1.
- **glibc 2.44-79 → 2.44-94** fixes a double free in `glob` after allocation failure and corrects robust mutex handling. The two builds sorted the same 1,601,999 test strings identically under `en_US.utf8`.
- **Runtime libraries and tools** update LZ4 from 1.10.0 to 1.11.1, the libsodium 1.0.22 snapshot from 2026-11-07 to 2026-11-26 and gawk from 5.4.1 to 5.4.2. Docker reports 448MB for both arm64 images.

### Compose deployments

- **Two-server example:** a standby is no longer reported as unhealthy, which kept PgBouncer on it from starting. Add `POSTGRES_ROLE=replica` to its `.env` with the new Compose file.
- **Single-VPS example:** `scripts/setup-coolify.sh` is gone; it only repeated the checks of `scripts/setup.sh --credentials-only` and printed the steps now in [DEPLOYMENT.md](docs/DEPLOYMENT.md#start-with-coolify). The `S3_*`, `GRAFANA_DOMAIN` and `POSTGRESUS_DOMAIN` values in `.env` were never read and are gone from the example.
- **All stacks:** the files in `configs/` are plain configuration files that you can edit. The settings are the same.

## [v19.0-202612250140] - 2026-12-25

### Breaking

- **PostgreSQL 18.7 → 19.0.** The first start on this image upgrades an existing PostgreSQL 18 data directory in place, whichever aza-pg 18 release made it. Back up first, plan downtime and read [UPGRADING.md](docs/UPGRADING.md#postgresql-18-to-19): the log reports each step, and replicas must be re-cloned from the upgraded primary. The first start downloads the 18 server from `ghcr.io`; without network access it stops and prints the command that copies it from the 18 image. To roll back, start the 18 release the log names, unless it reports `--link`, where the old copy stops being usable. Review the [PostgreSQL 19 release notes](https://www.postgresql.org/docs/19/release-19.html) for changes to your own SQL.
- **`standard_conforming_strings = off` is gone.** The upgrade stops, leaving the cluster on 18, when a role or database sets it. Adapt that SQL first.
- **`io_workers` is gone.** PostgreSQL 19 replaces it with a pool; auto-config limits that pool with `io_max_workers`, by CPU count as before. Remove the setting from the container's own arguments, or the server refuses to start. One set with `ALTER SYSTEM` or in `postgresql.conf` is switched off for you.
- **Backups made from outside the container need PostgreSQL 19 client tools.** `pg_dump` 18 refuses to dump a 19 server, so update the client on every host or backup service that dumps this database, then check that its next backup succeeds. The `pg_dump` inside the image is already 19.
- A custom key script now mounts at `/usr/share/postgresql/19/extension/pgsodium_getkey`.
- **The licence changes from MIT to [MITNC 1.1](LICENSE) (MIT + No Capture).** Use, change, ship and sell aza-pg as before, unless you are an AI lab that section 2(a) excludes. Copies you pass on must keep the licence text. PostgreSQL and the extensions keep their own licences; earlier aza-pg releases stay MIT.

### Changed

- **pgaudit 18.1 → 19.0** follows the server version. With `pgaudit.log_rows` it now reports rows affected by `COPY`, and it no longer logs inserted or updated columns against a `SELECT` grant. It also fixes a memory leak and a use after free.
- **timescaledb 2.32.3** carries our patches for PostgreSQL 19, because no upstream release supports it yet; upstream does not support this combination. TimescaleDB's own test suite passes on this build.
- **vectorscale 0.9.1** carries upstream's unreleased PostgreSQL 19 port.
- **pg_jsonschema 0.3.4** is built with pgrx 0.19.5 for PostgreSQL 19.
- **pg_plan_filter 1.0.0** carries an unmerged upstream pull request for PostgreSQL 19.
- The ARM64 image grows from 441 MB to 448 MB (`docker images`). It now includes `curl` and `tar`, which fetch and unpack the 18 server for the upgrade; the rest is PostgreSQL 19 and a larger pgvectorscale library.

### Compose deployments

- **All stacks and the single-VPS example** now default to `ghcr.io/fluxo-kt/aza-pg:19`. Applying the new files without setting `POSTGRES_IMAGE` starts the major upgrade. To stay on PostgreSQL 18, set `POSTGRES_IMAGE=ghcr.io/fluxo-kt/aza-pg:18` first.

## [v18.7-202612242154] - 2026-12-24

### Changed

- **`pg_stat_monitor` takes 1% of RAM, between 10 MB and 256 MB, instead of always 256 MB.** It claims this memory at start, so a 512 MB container lost half of its limit to query statistics and had almost none left under full load. Each 10 MB holds about 320 different queries a minute. Beyond that, new ones go unrecorded for a few minutes, clients see a warning, and very fast queries can run slower. If the log says `Hash table is out of memory`, raise `pg_stat_monitor.pgsm_max` with `-c` or `ALTER SYSTEM` and restart. From about 1.1 GB of RAM, `max_connections` or `work_mem` drops by up to about 5%.

### Fixed

- **The container health check** no longer reports healthy when initialization failed and `public` is missing from the administrator's search path, when a client setting such as `PGSERVICE` points it at another server, or when a preloaded library's extension is missing but the library is listed in quotes or by path. While a maintenance lock blocks it, it fails within its time limit and no longer keeps an administrator connection occupied.
- Servers with 132 or more CPUs start again: auto-config asked for more `io_workers` than PostgreSQL accepts.
- **rum 1.3.15 → 1.3.15 plus upstream fixes** (commit [`c341a57a`](https://github.com/postgrespro/rum/compare/1.3.15...c341a57a188fc2d6a6c44c55fc03fd0f3e43373b)): queries on an index created with `order_by_attach` could silently miss matching rows when they also filter on another indexed column. Existing indexes need no rebuild. Upstream also fixed a crash when a scan runs beside a concurrent `VACUUM`. The extension version stays 1.3.

### Compose deployments

- **Grafana 13.4.0 → 13.4.1** in the single-VPS example [fixes seven vulnerabilities](https://github.com/grafana/grafana/releases/tag/v13.4.1). Copy the updated `docker-compose.yml` and run `docker compose up -d grafana`.

## [v18.7-202612211729] - 2026-12-21

### Added

- For WAL on ZFS, set [`POSTGRES_WAL_PROFILE=zfs`](docs/ENVIRONMENT-VARIABLES.md) to disable WAL segment zeroing and recycling and enable Zstd WAL compression. Explicit settings take precedence. Unset the variable and restart to restore ordinary defaults.

### Changed

- The image updates glibc from 2.44-57 to 2.44-79 and Zstd from 1.5.7 to 1.6.0. Check [collation versions](https://www.postgresql.org/docs/18/sql-altercollation.html) on existing clusters that use libc locales.

### Fixed

- Fresh clusters start the temporary initialization server with WAL archiving disabled until normal startup. Existing clusters keep their archive settings.
- **pgBackRest 2.60.2** fixes backup history expiry across repositories and a check timeout during concurrent WAL switches.
- **Custom PostgreSQL administrators** can restart a populated cluster when image migrations run. Keep `POSTGRES_USER` or `POSTGRES_USER_FILE` set to the cluster's administrator. Previously migration could fail with `role "postgres" does not exist`.

### Compose deployments

- The primary and single-VPS stacks pin a newer upstream PgBouncer exporter build. The collector code is unchanged.
- **PgBouncer 1.26.1 → 1.26.2** in the primary stack and single-VPS example prevents transaction pooling from forwarding part of a query to another user's connection. The [security release](https://www.pgbouncer.org/changelog) also rejects empty SCRAM credentials and null password lookups, fixes crashes during login and database removal, and handles malformed SCRAM replies and memory exhaustion during prepared statement parsing safely.
- **Primary and single-VPS deployments** check PostgreSQL password expiry (`VALID UNTIL`) for each new pooled client. Renew expired passwords before rollout.
- **Single-VPS verification** requires fresh scrapes and connected exporters during setup. Run `scripts/verify.sh --benchmark` to include the read-only throughput benchmark. The default still checks 50 pooled clients.
- **Single-VPS setup** creates an IPv4-only network to prevent PgBouncer from retrying unreachable IPv6 addresses. Existing networks stay unchanged. Startup health checks now run every second until the services become healthy or their startup periods end.
- **Single-VPS migration** replaces static client hashes with a private lookup login. Only the configured administrator and monitoring login are admitted, each as itself. Review custom user lists before switching. With PostgreSQL running, copy the updated deployment files, keep your `.env` and run `sudo ./scripts/setup.sh --credentials-only postgres` using the actual container name. Mount the generated `pgbouncer/lookup.txt` as shown in Compose. Remove the old `pgbouncer/userlist.txt` after verification.
- **Single-VPS reruns** reuse the lookup file and preserve existing monitoring passwords. Match `MONITORING_PASSWORD` to the database before setup. See [credential recovery](docs/DEPLOYMENT.md#61-monitoring-access).

- **Primary networks** now use IPv4 because PostgreSQL listens on IPv4 and failed IPv6 attempts can block fresh pooled connections. Changing the network definition makes Compose replace the bridge, even with `--no-deps`.

For a **pooler-only update**, keep the existing primary network definition. Apply just the new PgBouncer image pin and `configs/pgbouncer.ini.template` together. Remove any `PGBOUNCER_IMAGE` override or update it to 1.26.2 or later. Older builds mishandle null passwords (CVE-2026-145678). Drain pooled clients, then run `docker compose up -d --no-deps --force-recreate --wait pgbouncer` in the deployment directory.

Adopt the new primary bridge separately during downtime. Stop and detach replicas and other users of that network first. Run `docker compose down` **without `-v`**, keep the same data volume, then apply the new Compose file and run `docker compose up -d --wait` before reconnecting dependants. With a custom administrator use an image containing the migration fix above before restarting.

## [v18.7-202612122123] - 2026-12-12

### Breaking

- **Use a volume that supports `flock` on directories.** Startup stops if locking fails or `data_directory` differs from the locked directory. Set `PGDATA` or pass `-D` for the actual cluster and use `--config-file` for a separate configuration. A second container on the same host logs `another container runs a server on …` and waits for the first to stop before reading the cluster or starting PostgreSQL. This prevents two servers from writing the same files across container PID namespaces. Locking across different hosts sharing a network disk is untested. The image adds util-linux’s `flock` binary (76,960 bytes on arm64).

- **vector 0.8.7 → 1.0.0** enables iterative HNSW scans by default and changes the default IVFFlat probes to `sqrt(lists)`. Before upgrading, move distance filters outside a materialized nearest-neighbor query or set `hnsw.iterative_scan = off` if those filters need the previous behavior. Set `ivfflat.probes = 1` to restore the previous IVFFlat default. The release adds asynchronous index reads, index vacuum progress, sparse-vector dimensions and scan settings in `EXPLAIN (SETTINGS)`. It fixes parallel index builds on broken HOT chains, approximate index ordering for NaN distances, scans without a limit, and HNSW scan errors during vacuuming. See [the upstream upgrade notes](https://github.com/pgvector/pgvector/tree/v1.0.0#10).

### Security

- **hypopg 1.4.5 → 1.4.6** prevents hypothetical indexes from exposing protected data, fixes use after close in index size estimation, and clears hypothetical indexes on `DISCARD ALL`.
- **timescaledb 2.32.1 → 2.32.3** checks ownership before hypertable creation and checks ownership or privileges before chunk operations, hypertable `TRUNCATE`, and continuous aggregate DDL. It blocks background jobs owned by a superuser in databases owned by a non-superuser. It also fixes snapshot races, job cancellation and update races, scheduler interference with database rename, tablespace changes and template copies, inserts with row triggers, missing constraints on continuous aggregates, nested subqueries, vectorized queries, gapfill duplicates under nondeterministic collations, histogram bucket validation and telemetry descriptor and memory handling.
- **OpenSSL 3.5.9 → 3.5.10** fixes TLS 1.3 key-share bounds checks, X.509 certificate and revocation-list handling, and defects in QUIC, DANE, CMS, and the AES-SIV and AES-GCM-SIV ciphers.
- **zlib 1.3.2 → 1.4** fixes additional bounds-checking and uninitialized-memory bugs in compression and decompression. PostgreSQL, pgBackRest and Groonga link the new library. Gzip reads now return any data decoded before a read error, then report that error.

### Changed

- **Groonga 16.1.4 → 16.1.5** prevents large indexes from overwriting an in-use buffer segment beyond 65,536 segments. It also corrects segment statistics in `check` and MessagePack output for index columns.
- **pgroonga 4.1.0 → 4.1.1** adds the superuser setting `pgroonga.enable_plugins` to restrict the index `plugins` option. It improves generic-plan costing for plain comparisons and supports `pg_rewind` with its WAL resource manager. It fixes crashes, hangs, shutdown delays, interrupted rebuilds, WAL growth and recovery for crash-safe or replicated indexes, and invalid index-name reads in keyword extraction.
- **plpgsql_check 2.11.1 → 2.12.1** keeps the executor's cached plans intact, checks dynamic SQL before execution, and extends injection checks to `COALESCE`, `CASE`, `NULLIF`, `GREATEST`, and `LEAST`. Passive checks roll back pragma-created objects and accept transaction control in inline code blocks. The profiler exposes branch coverage through `plpgsql_profiler_function_branches_tb` and reports raised errors as `int8[]`. Diagnostics point to malformed format strings, pragmas and options more accurately.
- **timescaledb_toolkit 1.29.0 → 1.30.0** adopts pgrx 0.19.5 and adds `toolkit_experimental.get_toolkit_git_commit()`.
- **xxHash 0.8.3 → 0.8.4** fixes unaligned reads under GCC strict aliasing and changes arm64 XXH3 to prefer NEON. Groonga links the new library.
- **libsodium 1.0.22 stable-branch snapshot** moves from `dc7ca09` to `1e1fcb9`. This includes x86-64 assembly updates for control-flow enforcement. pgsodium links the new library.
- **pgBackRest's `pg1-path` follows the image's data directory.** The image sets `PGBACKREST_PG1_PATH` to its PGDATA and the entrypoint to the data directory the server runs; the environment overrides a `pg1-path` in `pgbackrest.conf`, which is now ignored. Backups and `archive_command` then follow the next PostgreSQL major instead of the old cluster's path. With a custom `PGDATA`, also set `PGBACKREST_PG1_PATH` to it for `docker exec … pgbackrest` commands.
- **The first start on a new image also analyses missing statistics and runs `pgbackrest stanza-upgrade` for each configured stanza**, before clients connect (both do nothing when nothing changed). Cost: where pgBackRest is configured, that start needs its repository reachable; otherwise the container stops, naming the error, and the next start retries.

### Fixed

- **`postgres -D` now selects the same directory for initialization, encryption keys and the running server.** Both `-D path` and `-Dpath` work. Inspecting a setting with `postgres -C` no longer initializes an empty volume.
- **A direct server start refuses an interrupted replica backup** marked by `.aza-replica-pending` on the volume. A waiting server reads the finished clone after taking the lock.
- **Startup and health probes read their producer's full output.** A pattern match can no longer close the pipe early and turn a successful check into a failure under `pipefail`.
- **Startup stops if the volume contains an interrupted major upgrade.** Keep both clusters and recover before clearing the pending marker named in the startup error. This image does not perform major upgrades.
- **An empty PGDATA beside another major's cluster no longer starts a new, empty database.** Starting an image of one major on a volume holding another major's cluster (`/var/lib/postgresql/<major>/docker`) ran initdb and served an empty database while the data sat unused beside it. The container now stops, naming the cluster it found; replicas stop the same way.

- **`docker stop` uses PostgreSQL's fast shutdown again (`StopSignal` SIGINT).** The image declared no stop signal, so Docker sent SIGTERM, PostgreSQL's smart shutdown, which waits for every client to disconnect: with a pooler or any open session the stop ran into Docker's timeout, the server was killed, and the next start replayed WAL. Open transactions are now rolled back and the server stops cleanly.

### Compose deployments

- **PgBouncer 1.26.1** in the primary stack and Phase 1 example moves from CloudNativePG’s Debian build to [iCoreTech’s Alpine build](https://github.com/icoretech/pgbouncer-docker) with OpenSSL 3.5.10. DNS resolution changes from c-ares to evdns2. The primary pooler runs as UID 70 instead of 998. Check permissions on custom mounts. Phase 1 keeps UID 70. A primary `PGBOUNCER_IMAGE` override keeps its own build.
- **Update the replica stack together with the image** to check CPU support and hold the server’s data-directory lock throughout cloning. Replica startup requires a volume that supports `flock`. An interrupted clone can retry on an empty target. If a partial copy remains, preserve the volume and clone onto a fresh one.
- **Phase 1 operators can run `scripts/verify.sh` without losing existing `verify_test` or pgbench tables.** The daily health check returns a failure status when the pool or either exporter is disconnected.
- **Phase 1 monitoring** uses the provisioned Prometheus datasource and waits for its plugin on first Grafana startup, which requires outbound access. The dashboard reads current PgBouncer counters, weights query time by query count, counts database size once, and reports active sessions, exclusive locks and index scans even when some tables have no indexes.
- **Prometheus 3.16.0 → 3.17.0** in the Phase 1 example fixes an open redirect at `/graph` and updates Go and `x/net` for security fixes. It prevents sample loss during WAL replay for recreated and concurrently added series, corrects out-of-order handling after restart, and fixes duplicate sample statistics and overlapping compactions. It also updates scrape metadata handling, the query editor and PromQL support for dotted and Unicode names and bitwise operations.
- **Phase 1 setup prepares credentials before starting dependent services.** Compose waits for the image healthcheck to accept the final PostgreSQL server, then setup creates the monitoring login and writes PgBouncer's credentials. An unhealthy pooler now fails setup. Setup requires curl on the host and waits for fresh Prometheus scrapes of all four targets, including Grafana.
- **The Phase 1 PostgreSQL exporter accepts base64 monitoring passwords containing `/`.** Compose passes the password outside the connection URI.
- **Grafana 13.3.2 → 13.4.0-distroless-slim** in `deployments/phase1-single-vps` fixes CVE-2026-88965 and adds an optional series limit for the Prometheus datasource. The slim image omits bundled add-on plugins and shell utilities. If you use an add-on plugin, declare it with `GF_PLUGINS_PREINSTALL`.
- **`examples/backup/compose.yml` and the phase1 `pgbackrest.conf.example` no longer set `pg1-path`** (`/var/lib/postgresql/18/docker`): the image supplies it. A `PGBACKREST_PG1_PATH` left in your Compose environment overrides the image's and keeps pointing at the 18 path after a major upgrade: remove it.

## [v18.7-202611261839] - 2026-11-26

### Breaking

- **pgflow 0.17.2 → 0.18.0: run `docker exec <container> pgflow-upgrade` on each pgflow database, then deploy `@pgflow/client`/workers 0.18.0.** Stop pgflow workers first: 0.18.0 workers start through a new invocation handshake (`ensure_workers()` reserves one `invocation_id` per function; duplicate cron starts and manual requests share it), which needs the migration applied first. New: tasks marked permanently stalled are terminalized through the step's `whenExhausted` policy by `pgflow.escalate_permanently_stalled()`, scheduled as its own `pgflow_escalate_permanently_stalled` cron job beside `pgflow_requeue_stalled_tasks` (the upgrade gives it the recovery job's interval and paused state). Workers keep handler results when logging or settlement fails, and store falsy outputs (`0`, `false`, `""`) as given and null outputs as JSON null.

### Security

- **msgpack-c 7.0.2** (used by PGroonga through Groonga 16.1.4): patched for CVE-2026-130065, a missing destination-capacity check in `msgpack_vrefbuffer_migrate`. Versions are unchanged; Groonga and PGroonga are rebuilt against the fixed library. No other library in the image changed (PostgreSQL stays 18.7, glibc 2.44).

### Fixed

- **pgflow-upgrade (pgflow)** no longer re-activates a paused `pgflow_requeue_stalled_tasks` job or resets its interval: it re-scheduled the job at the default 15 seconds after every upgrade. The upgrade's pg_cron steps are also skipped in databases without pg_cron instead of failing.

### Changed

- **plpgsql_check 2.11.0 → 2.11.1**: checks stack depth while walking deeply nested PL/pgSQL statements (was a possible backend crash), checks `FETCH` from a dynamic cursor as a dynamic query, keeps the dynamic SQL parser hook state alive as long as its plan, releases the error copies kept by the debugger API at the end of each call, and initializes all checker state fields. No SQL changes.

- **timescaledb_toolkit 1.28.0 → 1.29.0** (updated automatically at first start): built on pgrx 0.19.1 (was 0.18.1). Upstream's changes otherwise add PostgreSQL 19 support and drop Debian 11 packages, neither of which reaches this image. pgrx 0.19.1 is still below 0.19.4, so PostgreSQL 18.7's composite-value check does not yet apply inside this extension.

### Compose deployments

- **PgBouncer image ghcr.io/cloudnative-pg/pgbouncer 1.26.1, rebuild 202611121015 → 202611251233** (primary stack and `deployments/phase1-single-vps`): same PgBouncer, rebuilt on current Debian packages.
- **pgbouncer-exporter v0.12.1 → upstream's master build** (primary stack and `deployments/phase1-single-vps`): v0.12.1, the newest release, carries 29 fixable HIGH findings in its Go dependencies; master is the same exporter (no source changes since v0.12.1, only dependency and Go updates) with 2 left. Same flags, metrics, user and settings. A `PGBOUNCER_EXPORTER_IMAGE` override keeps whatever image it names.
- **Grafana 13.3.1 → 13.3.2** (`deployments/phase1-single-vps`): fixes CVE-2026-107561 and CVE-2026-88960; provisioning keeps existing folder identities when it creates child folders.

## [v18.7-202611192045] - 2026-11-19

### Breaking

- **PostgreSQL 18.6 → 18.7: do not roll back to an older image after running DDL on this one.** 18.7 versions composite values and records the version in `pg_attribute.attoptions` (`pg_attver`); a server older than 18.7 reading data written after DDL here can raise errors, and a `pg_dump` from this image restores only into 18.7 or later. Take a backup before upgrading if you may need to go back. If you use PostgreSQL's own incremental backups (`pg_basebackup --incremental`), take a new full backup after upgrading: 18.7 found several ways existing incremental backups could be corrupt (pgBackRest's backups are not affected).
- **Phase 1 example (`deployments/phase1-single-vps`): PgBouncer reads its settings from `pgbouncer.ini` in `docker-compose.yml`**, not from the old image's environment variables (`DB_HOST`, `POOL_MODE`, `MAX_DB_CONNECTIONS`, …), which the new image ignores. The `.env` knobs (`POSTGRES_DB`, `POSTGRES_USER`, `PGBOUNCER_POOL_MODE`, `PGBOUNCER_DEFAULT_POOL_SIZE`, `PGBOUNCER_MAX_CLIENT_CONN`) work as before. A PgBouncer setting you added as an environment variable must move into that `configs:` block. Needs Docker Compose 2.23.1 or later. PgBouncer keeps running as uid 70, so the existing `pgbouncer/userlist.txt` stays readable.

### Security

- **PostgreSQL 18.6 → 18.7**: fixes more than 25 CVEs, among them composite-type confusion that could be exploited through concurrent `ALTER TYPE`/`ALTER COLUMN TYPE` (CVE-2026-6460), corruption of a new extension by renaming its schema during `CREATE EXTENSION` (CVE-2026-6467) and unsafe names in extension script substitutions (CVE-2026-120153); see the release notes for the full list. It also fixes two index corruptions without repairing existing indexes, so the first start on this image rebuilds the affected ones once: btree indexes on `bpchar` columns without a length (`CHAR(n)` is not affected) and pg_trgm `gist_trgm_ops` indexes. The pgrx-based extensions (pg_jsonschema, vectorscale, timescaledb_toolkit) do not get 18.7's composite-value check until their upstreams release on pgrx 0.19.4 or later; the server's own checks still apply to everything else.

- **set_user 4.2.0 → 4.3.0**: fixes ways a session escalated with `set_user()` could return to its original role without the reset token or crash the backend; group entries in allowlists now match, and role names match case-sensitively; reset tokens are compared in constant time.
- **pgaudit 18.0 → 18.1**: fixes a use-after-free reading an object's name and type after an event trigger, and a memory leak when logging functions with query parameters. Inserted or updated columns are no longer logged against the SELECT grant, only a statement's own permission checks are audited, and rows affected by `COPY` are reported with `pgaudit.log_rows`. No SQL changes: existing databases need no action.
- **TimescaleDB 2.31.0 → 2.32.1** (updated automatically at first start): upstream calls this a larger-than-usual security release. Background workers and telemetry run as the database owner instead of a superuser; chunk operations require owning the chunk; creating a continuous aggregate checks schema `CREATE`; the columnstore policy resets `search_path` after each commit; telemetry verifies the server certificate. Fixes concurrent `UPDATE`/`DELETE` on hypertables silently skipping rows under `READ COMMITTED` (since 2.28.1), continuous aggregate refreshes skipping the last invalidated bucket, "repalloc called with invalid pointer" when compressing batches over 992 rows, and several crashes in policy and continuous aggregate functions. Adaptive Integer Compression is now on by default. `bloom1_contains` is removed. On PostgreSQL 18.7, scheduled jobs run again. The scheduler preserves the wait after a crash when it reloads jobs, and procedures can commit inside `run_job`. The release tightens identity and ownership checks for indexing chunks and continuous aggregates, analyzing continuous aggregate expressions, adding foreign keys to chunks, dropping constraints, updating views, creating internal tables, validating compressed-chunk unique indexes, and setting chunk replica identity. Upgrades also handle leftover materialization ranges from dropped continuous aggregates.

- **PgBouncer image edoburu/pgbouncer v1.26.1-p0 → ghcr.io/cloudnative-pg/pgbouncer 1.26.1** (primary stack and `deployments/phase1-single-vps`; PgBouncer itself stays 1.26.1). edoburu had not rebuilt since libpq 18.6 and carried 79 fixable HIGH/CRITICAL findings (musl, libpq, zlib); CloudNativePG rebuilds each release on patched Debian about weekly, and its current build has 3 (c-ares, awaiting its next rebuild). Cost: the image is Debian-based, 169MB instead of 19.1MB. A `PGBOUNCER_IMAGE` override keeps whatever image it names.

- **Grafana 13.3.0 → 13.3.1** (`deployments/phase1-single-vps`): fixes CVE-2026-102589, CVE-2026-107509, CVE-2026-110992, CVE-2026-111024, CVE-2026-13721 and CVE-2026-14242.

### Fixed

- Health checks wait for the final PostgreSQL server. They reject the temporary server that runs during database initialization and let the final server become healthy.

### Changed

- **Every extension is updated automatically** at the first start after an image upgrade (was TimescaleDB only): each extension created in a database is brought to the version the image ships before clients connect, so no `ALTER EXTENSION … UPDATE` is left to run by hand. An extension upstream ships without an update path is dropped and recreated in the same schema, which resets grants on its functions; one that owns tables, or that other objects depend on, stops the container with the fix named instead. A failed update stops the container naming the database.
- **plpgsql_check 2.10.16 → 2.11.0** (recreated at first start: upstream ships no 2.10 → 2.11 update path): warns when a pure expression uses a label, checks that assigned `search_path` values are safe, and removes many false alarms.
- **pg_partman 5.5.0 → 5.5.1**: fixes `partition_data_time()`/`partition_data_proc()` moving rows on a range's first day into the wrong child when the control column is `date`, `show_partition_info()` reporting the interval end equal to its start, child tables getting a template's `INCLUDE` index columns as key columns, and the background worker's portal handling. `uuid7_time_encoder()`/`uuid7_time_decoder()` become `IMMUTABLE`, so UUIDv7 partition sets prune again.
- **pgmq 1.13.1 → 1.13.2**: `pgmq.create()` on an existing queue no longer waits for transactions using it.
- **TimescaleDB Toolkit (timescaledb_toolkit) 1.26.0 → 1.28.0**: adds equality operators for `statssummary1d`/`statssummary2d`; fixes sparse `hyperloglog` sketches never becoming dense in `rollup`/`hyperloglog_union`, `counter_agg` counting a reset for an ignored point, and a missing ACL check in pipeline `map`; rejects invalid UTF-8 `StateAgg` state names, oversized lambdas and mismatched frequency aggregates. Adds equality operators for `timeweightsummary` and returns NULL instead of raising an error when `interpolated_delta` or `interpolated_rate` receives a NULL counter summary.
- **pg_stat_monitor 2.4.0 → 2.4.1**: statements without a query id are no longer tracked, and with `pg_stat_monitor.pgsm_enable_query_plan` on, the plan text is built only for statements whose plan is stored. No SQL change; the extension version stays 2.4.
- **HypoPG 1.4.4 → 1.4.5**: fixes a crash in hypothetical index relid handling and an estimate error in `hypo_estimate_index`.
- **supautils 4.0.0 → 4.0.1**: fixes role checks on statements that name no role, extension authorization, and running dependent custom scripts when there is no cycle.
- **pgBackRest 2.60.0 → 2.60.1**: fixes `annotate` saving `backup.info` to the default repository, block-incremental restore and file-handle reuse after a reconnect on SFTP, excessive memory use, and lowering a minimum TLS version set in the OpenSSL config.
- **postgres-exporter 0.20.1 → 0.21.1** (all stacks and `deployments/phase1-single-vps`). Counters above 2^53 now wrap so single-unit changes stay exact; the first scrape after the upgrade reads such a counter as a reset, so `rate()`/`increase()` over that window can show one large false spike (alerts on rates of very large counters may fire once). Add `--no-wrap-large-counters` to the exporter's `command` to keep the old conversion. Other changes that reach these stacks: `pg_stat_replication_*` metrics gain a `pid` label; a collector failing part way through a scrape now drops all its metrics for that scrape (still reported by `pg_scrape_collector_success`); concurrent scrapes are capped at 40 (`--web.max-requests`, excess gets HTTP 503); new `pg_database_wraparound_age_datfrozenxid`/`_datminmxid` gauges replace the misnamed `_seconds` ones, which stay as deprecated aliases; `pg_stat_activity_autovacuum_*` metrics gain `datname` and `schemaname` labels; `--collection-timeout` now also cuts off slow custom queries from `queries.yaml`; with `--auto-discover-databases` (`deployments/phase1-single-vps`) the `stat_user_tables`, `statio_user_tables` and `statio_user_indexes` collectors now cover every database instead of the first, adding series per database, and `pg_statio_user_indexes_*` metrics gain a `datname` label. The `PG_EXPORTER_*` environment variables are deprecated upstream (removed in 0.22), so the stacks now pass the same settings as flags in `command`; a deployment that overrides the exporter's `command` must keep `--extend.query-path=/etc/postgres_exporter/queries.yaml`, or the custom metrics disappear.
- **Prometheus 3.15.1 → 3.16.0** (`deployments/phase1-single-vps`): no change to this deployment's configuration; PromQL fixes wrong results of `==`, `!=`, `changes()` and `count_values` on native histograms inside `histogram_count()`/`histogram_sum()`/`histogram_avg()`.

### Removed

- **wrappers (supabase-wrappers)** is no longer in the image. It never included a foreign data wrapper (built without any FDW feature), so `CREATE EXTENSION wrappers` gave an empty stats table and nothing to query; earlier entries about its HTTPS FDWs' TLS libraries described code the image did not ship. The first start drops it from each database where it was created (that table cannot hold rows without an FDW). It returns once specific FDWs are chosen for the image.

## [v18.6-202610312251] - 2026-10-31

### Breaking

- Auto-config now sizes `max_connections` and `work_mem` together from the memory it detects (the container limit, else host RAM, or `POSTGRES_MEMORY`), so its defaults no longer overrun small containers. Nothing needs setting.
  - Why: at 1 GB without swap with every connection busy, the old `oltp` tuning (150 connections) was OOM-killed; every workload now holds at 1, 1.5 and 3 GB. The old formula charged 10 MB per connection and subtracted a 512 MB OS reserve, which left `work_mem` at 1 MB up to 2 GB. The new one charges what sessions were measured to use (about 3 MB each; a busy one 4 MB more plus up to 4 × `work_mem`) against 90% of the limit. A container limit above the host's RAM counts as the host's RAM.
  - Gain, `work_mem` at 2 CPUs: `dw` 1 → 3.8 MB at 1 GB, 1 → 8.4 MB at 2 GB, 3 → 8.2 MB at 3 GB; 3 GB `mixed` 2 → 2.4 MB. The new `POSTGRES_ACTIVE_CONNECTIONS_PERCENT=25` sizes for a quarter of the connections busy at once and raises it further (1 GB `dw` 7.9 MB, 3 GB `mixed` 11.8 MB).
  - Cost, connections at 2 CPUs, never below 10: 1 GB `mixed` 60 → 36, `web` 100 → 36, `oltp` 150 → 36, `dw` 50 → 10; 2 GB `mixed` 84 → 82, `web` 140 → 82, `oltp` 210 → 82, `dw` 70 → 13; 3 GB `dw` 70 → 22 (`mixed` stays 84).
  - Operator action: if clients need more connections than the startup log shows, raise the memory limit, put PgBouncer in front, or set `max_connections` with `-c`. An operator's `max_connections` or `work_mem` is used as given and the other is fitted around it; a standby still raises `max_connections` to its primary's. README "Auto-Config" explains how to choose.

### Fixed

- A process dying inside the container no longer resets every database session. PostgreSQL ran as PID 1, so it adopted every orphaned process (a `docker exec` command whose shell exited first, a healthcheck killed on timeout); when one of those died by a signal, PostgreSQL took it for a crashed server process, dropped all connections and ran crash recovery. The image now starts `tini` (0.19.0) as PID 1, which adopts and reaps orphans; signals reach PostgreSQL as before. Operator action if you set `entrypoint:` in Compose: start it with `/usr/local/bin/tini`, `--` (the replica stack does).
- Running out of memory no longer stops the database: the kernel could pick the postmaster (it counts the shared memory it touched), which exits the container until Docker restarts it. Every server process now carries an OOM score 1000 above the postmaster's (`PG_OOM_ADJUST_FILE`, `PG_OOM_ADJUST_VALUE` in the image env), so the kernel kills a backend instead and PostgreSQL recovers in seconds; the connections of that moment still drop. Measured at 1 GB without swap and 55 busy sessions: before, the container exited with code 137; after, it kept serving.
- A first start can no longer log `ERROR: function pgflow.set_vt_batch … does not exist`: the pgflow schema now loads in one transaction, so pg_cron cannot run its 15-second requeue job before the schema has defined that function. The error was harmless log noise on a slow first start.

### Changed

- `primary` stack: PostgreSQL's default memory limit is 1536m instead of 2048m, so a 2 GB VPS keeps room for the OS, PgBouncer and the exporters (auto-config fills the limit). On a larger host set `POSTGRES_MEMORY_LIMIT` to use the memory. The `replica` stack's default rises from 512m to the same 1536m: a standby must run its primary's `max_connections`, which 512m cannot hold.
- Image layers are zstd-compressed instead of gzip: about 26% less to download, and faster to unpack. Pulling needs Docker Engine 23+ or containerd 1.5+ (the README already requires Docker Engine 24+); older clients cannot pull the image.
- The JIT carries only the LLVM code generator for the image's own architecture (x86-64 or arm64): LLVM is linked statically into `llvmjit.so` instead of shipping the full `libLLVM.so` with every target (GPU, RISC-V, WebAssembly…). About 105 MB smaller unpacked; JIT behaviour is unchanged. With the two entries below, the arm64 image shrinks from 647 to 433 MB unpacked (`docker images`).
- The JIT's inlining bitcode ships without debug info: about 72 MB smaller unpacked. Generated code is unchanged; the cost is that gdb can no longer show source lines for PostgreSQL functions inlined into JIT-compiled code.
- The server (with its JIT), extensions and Groonga ship without static symbol tables (`strip --strip-unneeded`), about 37 MB smaller unpacked. Nothing at runtime reads them; profiling or debugging a running container from the host (perf, gdb) no longer shows names of static functions in those binaries.

## [v18.6-202610311330] - 2026-10-31

### Breaking

- **New clusters install pg_partman into the `partman` schema** (was `public`, beside an empty `partman` schema), as upstream's docs do. Call `partman.create_parent(…)` and read `partman.part_config`; existing data directories keep pg_partman in `public`.

### Fixed

- **amd64 pulls download compressed layers again**: release v18.6-202610301512 served its amd64 layers as uncompressed tar while declaring gzip, so amd64 pulls downloaded the image uncompressed. Layers are now gzip at level 9 on both architectures.
- **Peer authentication works for UID 65534 again** (`nobody`, as on the Debian image): a rootless PgBouncer's socket connection was refused with `local user with ID 65534 does not exist`. The shipped stacks map no role to `nobody`. UID 65534 is how every user outside a container's UID map appears, so a `pg_ident.conf` line mapping `nobody` grants its role to every process that can open the socket: map it only to a role with no more rights than PgBouncer's `auth_user`, and share the socket directory with PgBouncer alone.
- The SBOM attestation names the licence of PostgreSQL and of every extension (several read `NOASSERTION`).

## [v18.6-202610301512] - 2026-10-30

### Breaking

- **The image is built with Nix instead of on Debian (`postgres:18-trixie`).** It is half the size (647 MB uncompressed, 302 MB of it the JIT compiler; was 1.3 GB), has no package manager, and gets PostgreSQL and every library at nixpkgs' patched versions. If you build `FROM` it: `apt-get` is gone, and binaries live under `/nix/store` instead of `/usr/lib/postgresql/18/bin`. They are on `PATH`, so call them by name. `postgres` is still uid 999, so existing volumes need no ownership change. The `org.opencontainers.image.base.*` labels are gone: they name the image a build starts `FROM`, and this one starts from nothing. The SPDX SBOM attestation lists every package in the image with its version.
- **New clusters sort text by Unicode code point** (PostgreSQL's builtin `PG_UNICODE_FAST` collation, was glibc `en_US.utf8`). Existing data directories keep their collation. Why: no glibc or ICU upgrade can then change the sort order or force a `REINDEX`, and comparisons are faster. `ORDER BY` puts uppercase before lowercase (`'B' < 'a'`) and accented letters after `z`. Where people read the order, use ICU per column or query: `COLLATE "en-US-x-icu"`. For language-aware sorting by default, pass `POSTGRES_INITDB_ARGS="--locale-provider=icu --icu-locale=en-US"`. Your `POSTGRES_INITDB_ARGS` now override the image's initdb flags; before, the image's `--locale` overrode yours.
- **The server and extensions need an x86-64-v3 CPU (AVX2, BMI2, FMA; Intel Haswell 2013 or AMD Excavator 2015 and later) or an Armv8.2-A CPU with dot product (Neoverse N1 / Graviton2 and later)**, which every Hetzner Cloud line (CX, CPX, CCX, CAX) has. Older CPUs (Graviton1, Raspberry Pi 4, pre-2013 x86) no longer run the image: the container stops at start and names the missing feature instead of crashing. If the host CPU has the features but the container says it lacks them, the hypervisor hides them: set the VM's CPU model to `host`.
- **TimescaleDB is updated automatically** at the first start after an image upgrade, in every database, before the server accepts connections (was a manual `ALTER EXTENSION timescaledb UPDATE`). If an update fails, the container stops and names the database.
- **After a glibc upgrade, the first start rebuilds the indexes whose sort order may have changed, before clients connect.** Why: when glibc changes sort order, text indexes silently miss rows. The start then records the new glibc version, so databases neither warn on every connection nor refuse `CREATE DATABASE`. `en_US.utf8` (the default for clusters created by earlier releases) needs no rebuild in this release: its old and new glibc were measured to sort it the same, so only the version is recorded. Any other libc collation gets every index that orders or filters by it rebuilt, so expect a longer first start on large databases. Two cases cannot be rebuilt: range partitioning on such a text column, and `CHECK` constraints comparing it with `<` or `>`. The container then stops, names the object, and docs/UPGRADING.md has the fix.
- **ICU 76 → 78 changes the version of every ICU collation** (Unicode 17 ordering). PostgreSQL then warns where a database or column uses one; text indexes on those columns may be missing rows until rebuilt. Run `REINDEX` on them, then `ALTER COLLATION <name> REFRESH VERSION` (or `ALTER DATABASE <db> REFRESH COLLATION VERSION` for an ICU database default). Builtin and `en_US.utf8` collations need nothing.
- **LDAP, PAM, Kerberos (GSSAPI) and OAuth authentication are gone.** `ldap`, `pam`, `gss` and `oauth` lines in `pg_hba.conf` now fail to load; use `scram-sha-256`. PAM, GSSAPI and OAuth each needed files the image never shipped (PAM modules, a keytab, an OAuth validator library).
- **Server messages are English only, and `xslt_process()` is gone.** `lc_messages` no longer changes the language (15 languages before). xml2's `xslt_process()` reports that libxslt is missing; the `xpath_*` functions are unchanged. sepgsql is gone too: it needs an SELinux host policy that containers do not get.

### Security

- **Smaller attack surface**: no setuid or setgid programs (was 11, including `su`, `passwd`, `mount`), no package manager, Perl or Python, and 81 store paths in place of 191 Debian packages. Nothing links PAM, Kerberos, LDAP, systemd, SELinux, liburing or libnuma, and the curl used by `pg_net` and `http` speaks HTTP(S) only (no SCP/SFTP, HTTP/3 or brotli).
- **Compiler hardening**: `_FORTIFY_SOURCE=3` (was 2) on the server, extensions and libraries. RELRO, immediate binding, PIE, stack protector and stack-clash protection are unchanged, and arm64 return-address signing (PAC) stays on for the server and extensions. **Lost**: arm64 branch target identification (BTI). Debian's builds had it, and BTI-capable CPUs (Graviton 3 and later) enforce it, which makes a memory bug harder to turn into code execution. Getting it back needs a rebuilt toolchain, because nixpkgs' gcc and glibc startup files lack the BTI marking. Also lost: amd64 CET markings, which glibc does not enforce by default.
- **Scanners that read OS package databases (Trivy, Grype) no longer see the C libraries**, because a Nix image has no such database. A clean result from them says nothing about glibc, OpenSSL, curl or libxml2. Instead, vulnix checks every package in the image against NVD, and a release is blocked while it reports a CVE not yet fixed or judged harmless. For your own scans, use the SPDX SBOM attestation, which lists every package with its version.
- **wrappers 0.6.4 now uses rustls 0.23.46 and rustls-webpki 0.103.16** (were 0.23.37 and 0.103.10) for TLS in its HTTPS foreign data wrappers. Fixed: a malformed certificate revocation list no longer makes a query fail with a panic (GHSA-82j2-j2ch-gfr8), TLS 1.3 handshake messages are no longer accepted across encryption levels (GHSA-2mjx-qc3c-rqvc), and debug output no longer prints session secrets (GHSA-c8m5-c952-6cm4).
- **timescaledb_toolkit 1.26.0 now uses hashbrown 0.15.1 and rand 0.8.8** (were 0.15.0 and 0.8.5, as its own `Cargo.lock` pins). Fixed: Borsh serialization of a `HashMap` is canonical again (GHSA-wwq9-3cpr-mm53, high), and `rand::rng()` is no longer unsound under a custom logger (GHSA-cq8v-f236-94qc, low).

### Changed

- **Libraries move from Debian 13's versions to nixpkgs'**: glibc 2.41 → 2.44, OpenSSL 3.5.7 → 3.5.9, curl 8.14.1 → 8.22.0, libxml2 2.9.14 → 2.15.4, ICU 76.1 → 78.3, zlib 1.3.1 → 1.3.2, readline 8.2 → 8.3, LLVM (JIT) 19.1 → 23.1, bash 5.2 → 5.3, coreutils 9.7 → 9.12 (fixes out-of-bounds reads and writes in `sort`, `uniq -w` and `unexpand -t`: CVE-2025-5278, CVE-2026-56391, CVE-2026-56392). `gosu` is replaced by `su-exec`.

### Added

- **Image labels for the repository, documentation, license, author and PostgreSQL version**: `docker inspect` now shows `org.opencontainers.image.source`, `.url`, `.documentation`, `.licenses` (`MIT`), `.authors` and `io.fluxo-kt.aza-pg.postgresql.version`. Before, only the registry's index annotations had them.
- **Locales for number, currency and date formatting in 42 languages and regions**, among them `de_DE`, `fr_FR`, `ru_RU`, `uk_UA`, `pt_BR`, `ja_JP` and `zh_CN` (was `en_US` only). A session can `SET lc_monetary = 'de_DE.utf8'` (likewise `lc_numeric`, `lc_time`), and `to_char(1234.5, 'L9G999D99')` then prints `€ 1.234,50`. The server default stays `en_US.utf8`. The locales add 50 MB to the image.

### Removed

- **pgBackRest SFTP repositories (`repo1-type=sftp`)**: libssh2 1.11.1, its newest release, has unfixed CVEs a malicious SSH server can use to corrupt pgBackRest's memory (CVE-2026-66032, CVE-2026-55200 and eight more). S3, Azure, GCS and POSIX repositories are unchanged; until a fixed libssh2 ships, back up to one of those, or mount the SFTP target and use `repo1-type=posix`.
- **pgBadger 13.2**: a log analyser written in Perl, the only reason Perl and its modules were in the image, and it never ran inside the container. Run it where your logs are, e.g. `docker run --rm -v "$PWD:/logs" <a pgbadger image> /logs/postgresql.log`, or install it from your distribution.
- **`/IMAGE-CONTENTS.txt` and `/etc/postgresql/version-info.json`**: `/etc/postgresql/version-info.txt` now holds that same contents listing. Its "preloaded modules" list was wrong before, naming optional libraries (`pg_plan_filter`, `pg_partman`, `supautils`) that are off by default. Read versions programmatically from `/etc/postgresql/extensions.manifest.json`.
- **Python 3.13, psycopg2 and pg_partman's helper scripts** (`check_unique_constraint.py`, `dump_partition.py`, `vacuum_maintenance.py`): the scripts were the only reason Python was in the image. If you use them, run them against the database from a machine with Python and psycopg2. pg_partman 5.5.0 and its `pg_partman_bgw` background worker are unchanged.
- **PGroonga's Japanese morphological tokenizers `TokenMecab` and `TokenKytea`** (with their 175 MB of dictionaries and models). The default `TokenBigram` and the other tokenizers remain. An index created with `tokenizer='TokenMecab'` now fails to load, naming the tokenizer; recreate it with another tokenizer.
- **`io_method=io_uring`** (the server refused to start with it under Docker's default seccomp profile) and the NUMA views `pg_shmem_allocations_numa` and `pg_buffercache_numa` (a VPS has one memory node). The default `io_method=worker` is unchanged.

## [v18.6-202610291622] - 2026-10-29

### Breaking

- **supautils 3.4.4 → 4.0.0** (only if you add `supautils` to `POSTGRES_SHARED_PRELOAD_LIBRARIES`): `supautils.constrained_extensions` is removed, so `CREATE EXTENSION` no longer enforces the CPU, memory and disk minimums it set. A leftover value is ignored with a warning at start. If you set `supautils.extension_custom_scripts_path`, an `after-create.sql` at the top of that directory now runs after every `CREATE EXTENSION`. New, unset by default: `supautils.default_extension_install_schema` (superuser only) sends `CREATE EXTENSION` without `SCHEMA` to the schema you name.
- **TimescaleDB 2.30.2 → 2.31.0**: in your own `shared_preload_libraries`, put `timescaledb` before `pgaudit`, which upstream requires for pgaudit's hooks to work with TimescaleDB; the image's default list now does this. Rename `timescaledb.enable_columnarscan` to `timescaledb.debug_enable_columnarscan` in stored settings. In each database that uses TimescaleDB, run `ALTER EXTENSION timescaledb UPDATE` as the first command of a new session.
- **pgBackRest 2.59.3 → 2.60.0**: `restore` now stops with an error when a restored file has an invalid page checksum. The cluster is then incomplete and will not start, so rerun the restore. `expire` refuses to run when the oldest retained backup would have checksum errors, which also stops WAL archive expiry in that repository. Set `checksum-page-error=n` to get warnings instead.
- **pgmq 1.13.0 → 1.13.1**: `pg_monitor` can no longer read message bodies and headers. It keeps what `pgmq.metrics()`, `pgmq.metrics_all()` and `pgmq.list_queues()` need: `pgmq.meta`, the `vt` and `enqueued_at` columns, and the message ID sequences. A role that read messages through `pg_monitor` needs its own grant. pgmq functions now use a fixed `search_path`, so a role that can create objects on another role's `search_path` can no longer run code with that role's rights. Run `ALTER EXTENSION pgmq UPDATE` in existing databases; it logs a warning, not an error, when it cannot revoke an old grant, so check the log.
- **Phase 1 example (`deployments/phase1-single-vps`): Grafana 13.2.3 → 13.3.0**: rename the `[marketplace]` section of a custom Grafana config to `[plugins_marketplace]`. The release also fixes upstream security issues.

### Security

- **Superuser password removed from the server's environment**: the running server inherited `POSTGRES_PASSWORD` (or the content of `POSTGRES_PASSWORD_FILE`), so any process running as `postgres` could read it from `/proc/<pid>/environ`. The entrypoint now keeps it only for first-start initialisation. How you pass it does not change. A container started as root (`--user root`) still passes it to the server.
- **Compose stacks and Phase 1 example: PgBouncer 1.26.0 → 1.26.1**: fixes user impersonation through a second SCRAM startup message (CVE-2026-107350), CPU exhaustion from startup options when `ignore_startup_parameters` is set (CVE-2026-107349), and a packet-buffer overflow when `max_packet_size` is set above its default (CVE-2026-107348).
- **Vault 0.3.1 → 0.3.2**: `vault.create_secret` and `vault.update_secret` put `pg_temp` last in their `search_path`, so a temporary table cannot stand in for a table they use. Run `ALTER EXTENSION supabase_vault UPDATE` in existing databases; the root key and stored secrets stay as they are.
- **Phase 1 example: Prometheus 3.15.0 → 3.15.1**: fixes Go `net/http`, `crypto/tls` and HTTP/2 vulnerabilities, and the image stops trusting two CA roots after the eMudhra key compromise.

### Changed

- **wal2json 2.6 → 2.7**, now installed from PGDG instead of Percona: supports PostgreSQL 18, including the `output_plugin_libraries` setting added in 18.6. Fixes invalid JSON for schema-qualified quoted type names, an unescaped default expression, an out-of-bounds read in the table and prefix options, a syscache reference leak for domains, and a memory leak on startup errors. Adds the `partition-root` and `include-empty-transaction` options.
- **plpgsql_check 2.10.12 → 2.10.16**, now built from source because PGDG has only 2.10.15: fixes crashes, false alarms, and reading composite variables in passive mode.
- **PGroonga 4.0.9 → 4.1.0**: fixes `VACUUM` or `ANALYZE` in another session, run before `CREATE INDEX` commits, removing data the new index needs; searches through such an index fail with "object isn't found" until `REINDEX`. `pgroonga_tuple_is_alive()` in `pgroonga_command()` now accepts `post_filter`, but only with Groonga 16.1.3 or later; the image ships Groonga 15.0.4.
- **hypopg 1.4.3 → 1.4.4**: fixes hypothetical index names for OIDs ≥ 2^31, a leak of `WITH` options, hypothetical indexes kept after their table or other dependency changed, the `indcollation` and `indclass` columns of `hypopg()`, and a failed `EXPLAIN` affecting later queries.
- **index_advisor 0.2.0 → 0.2.1**: works when hypopg is installed in a schema other than the default; fixes comment stripping; deallocates only its own prepared statement instead of all of them.
- **wrappers 0.6.3 → 0.6.4**: DuckDB 1.5.6; fixes the Paddle and Shopify Wasm wrappers.

### Fixed

- **Phase 1 example monitoring**: Prometheus kept only `pg_stat_statements_*` metrics and dropped the health, activity, size and lock metrics the provisioned Grafana dashboard reads; it now keeps all of them. The PgBouncer exporter ignored its `PGBOUNCER_EXPORTER_*` settings and connected to its own localhost; it now uses `PGBOUNCER_EXPORTER_CONNECTION_STRING` with `PGUSER` and `PGPASSWORD`. If you copied the old compose file or `prometheus.yml`, apply both changes.
- **Image contents files**: `/etc/postgresql/version-info.txt` no longer prints `Manifest Generated: undefined`, and `/IMAGE-CONTENTS.txt` lists pg_hashids at its pinned commit instead of as `builtin`.

## [v18.6-202610062012] - 2026-10-06

### Breaking

- **Compose stacks: postgres_exporter 0.19.1 → 0.20.1**: replication-slot metrics are renamed from `pg_replication_slot_*` to `pg_replication_slots_*` (e.g. `pg_replication_slots_slot_is_active`), and the `replication_slot` collector flag is now `--collector.replication_slots`; update alerts, recording rules and dashboards. `PG_EXPORTER_DISABLE_SETTINGS_METRICS` no longer exists (use `--no-collector.settings`), and the stacks drop it together with `PG_EXPORTER_COLLECTOR_STAT_BGWRITER`, which had no effect: collector flags have no environment variable (0.20.1 `--help`), so the bgwriter collector always ran, and it works on PostgreSQL 18. pgbouncer_exporter 0.12.0 → 0.12.1 fixes `reserve_pool` on PgBouncer 1.24+.
- **Your own `-c` flags and `ALTER SYSTEM` values now override auto-tuning**: auto-tuned values used to be appended as `-c` flags after yours, so `command: postgres -c max_connections=500` and every `ALTER SYSTEM SET` of a tuned setting (`shared_buffers`, `work_mem`, `max_connections`, `wal_level`, `shared_preload_libraries`, …) were silently ignored. They now apply, including `ALTER SYSTEM` + `SELECT pg_reload_conf()` for reloadable settings. **Before upgrading**, check for stored values that will start applying: `SELECT name, setting FROM pg_file_settings WHERE sourcefile LIKE '%postgresql.auto.conf'` — e.g. a `wal_level = 'replica'` from older deployment docs would disable wal2json and pgflow realtime; remove one with `ALTER SYSTEM RESET <name>`. Values in `postgresql.conf` files still do not override auto-tuning (initdb writes defaults there). Every override, and every ignored config-file value, is logged at start as `[AUTO-CONFIG] <setting>: …`.
- **TimescaleDB 2.27.1 → 2.30.2**: Adaptive chunking is removed (`set_adaptive_chunking()` and the `chunk_target_size`/`chunk_sizing_func` arguments of `create_hypertable()`). `ALTER EXTENSION timescaledb UPDATE` refuses to run while any hypertable uses it: **before upgrading**, find them with `SELECT * FROM _timescaledb_catalog.hypertable WHERE chunk_target_size > 0` and run `SELECT set_adaptive_chunking('<hypertable>', 'off')` on each. The extension upgrade drops sparse bloom-filter indexes on compressed `smallint` columns that the new version cannot use (upstream 2.28.2).
- **timescaledb_toolkit 1.22.0 → 1.26.0**: `gauge_agg` and its accessors moved from `toolkit_experimental` to the public schema; `time_weight`'s combine/serialize/deserialize functions are removed, so `time_weight` no longer aggregates in parallel. `max_n`/`min_n` and their `_by` forms return an empty result instead of an error on empty input, and 1D aggregates now error when a value would lose precision past 53 bits instead of returning a wrong result. The extension is now `trusted`, so any role with `CREATE` on a database can install it.
- **pg_partman 5.4.3 → 5.5.0**: `pg_partman_bgw.role` now defaults to `partman_maintainer`; a background worker relying on the old default (`postgres`) fails until that role exists or the setting names a role (upstream advises a non-superuser one). A target retention schema must now be owned by the child table's owner.
- **plpgsql_check 2.9.0 → 2.10.12**: Upstream ships no 2.9 → 2.10 upgrade script, so on data volumes created by an older image the check and report functions (`plpgsql_check_function*`, `plpgsql_show_dependency_tb`, `plpgsql_profiler_function*_tb`) fail with "extension plpgsql_check is not updated in system catalog". The `ALTER EXTENSION … UPDATE` the error suggests also fails; run `DROP EXTENSION plpgsql_check; CREATE EXTENSION plpgsql_check;` instead. Adds `plpgsql_make_pragma()` and a `pragmas` argument to `plpgsql_check_function()`; removes false warnings (dead code after `EXIT`/`CONTINUE`, assignment casts, composite `RETURN QUERY` columns); the profiler's time variance becomes the population variance, as in pg_stat_statements.
- **pgBackRest 2.58.0 → 2.59.3**: Only `restore` may run as root; run other commands as `postgres` (`docker exec -u postgres …`) or set `allow-root`.
- **pg_stat_monitor 2.3.2 → 2.4.0**: The `pgsm_overflow_target` setting is removed and `pgsm_track_application_names` is deprecated (always on); `application_name` shows `NULL` instead of `'unknown'`, and `username`/`datname` are empty instead of `<… not available>` placeholders. Roles without `pg_read_all_stats` no longer see `queryid`, `planid`, `top_query`, `message` or `comments` of other users' statements. `plans` and the `*_plan_time` columns now count only real planner calls, so they drop for cached plans.
- **pgvectorscale 0.9.0 → 0.9.1**: DiskANN indexes need a `vector(N)` column; an existing index built on a column without a dimension now errors on scan, insert and vacuum and must be dropped and recreated (`REINDEX` cannot repair it). Run `ALTER EXTENSION vectorscale UPDATE` in existing databases; it aborts if a DiskANN operator class is not bound to pgvector's type and operators, and upstream's fix is to drop that operator class and recreate the extension objects.
- **pgflow 0.14.1 → 0.17.2**: `pgflow.is_local()` (in new databases, and in existing ones after `pgflow-upgrade`) now behaves as upstream (false unless the Supabase CLI's local JWT secret is set) instead of always true, so a worker deploying a changed flow definition refuses to start rather than deleting that flow and all its runs. `start_tasks()` takes the queue name (and optional step) explicitly; upgrade `@pgflow/client`, `@pgflow/dsl` and `@pgflow/edge-worker` to 0.17.2 together. Workers compile or verify their flow before polling (migration-based compilation is gone). New databases get 0.17.2; databases created by an older image keep their pgflow schema until you run `docker exec <container> pgflow-upgrade` (stop pgflow workers first; it detects each database's version and upgrades it in one transaction; databases created by images with pgflow 0.13.x are refused unchanged — see docs/PGFLOW.md). A pgflow schema owned by a non-superuser is upgraded with that owner's rights, never as superuser. pgflow 0.17's usage telemetry stays off unless you run `SELECT pgflow_telemetry.enable();`.

### Security

- **Compose stacks: PgBouncer 1.25.1 → 1.26.0**: fixes three unauthenticated crashes or hangs: CVE-2026-19888 (SCRAM message without a nonce), CVE-2026-6664 (malformed SCRAM packet) and CVE-2026-6668 (oversized packet). A malicious or compromised PostgreSQL server could crash PgBouncer (CVE-2026-6665, CVE-2026-6666) or stop it serving every client during one login (CVE-2026-6669). Admin-console users not in `admin_users` could run `KILL_CLIENT` (CVE-2026-6667). `search_path` set by one client in transaction pooling no longer leaks to the next client on the same server connection. Online restart (`pgbouncer -R`, `SUSPEND`, `SHOW FDS`) is removed upstream.
- **Replication role without `pg_monitor`**: new databases no longer grant `pg_monitor` (which reads every session's query text) or `CONNECT` to the `replicator` role; streaming and `pg_basebackup` need neither. Existing databases: `REVOKE pg_monitor FROM replicator;`.
- **pgsodium root key per data directory**: the image shipped one fixed pgsodium root key, published in this repository, so values encrypted through pgsodium or Vault in any aza-pg database could be decrypted by anyone holding a copy of the data. Each new data directory now gets its own random key (`$PGDATA/pgsodium_root.key`, created at first start), or uses the file named by `PGSODIUM_KEY_FILE`. Existing data directories keep the published key so their encrypted data stays readable, and every start logs a warning until you rotate it ([docs/PGSODIUM-SETUP.md](docs/PGSODIUM-SETUP.md)). Back up the key file: `pg_dump` does not include it. A `pgsodium_getkey` script you mount that fails now stops the server instead of starting it without pgsodium and Vault; one you mount owns the key, so the image writes no key file beside it and does not warn. A new data directory records where its key comes from, so if that source later disappears (key file deleted, `PGSODIUM_KEY_FILE` unset, your getkey unmounted) the container stops and names it instead of starting with the published key. A `PGSODIUM_KEY_FILE` holding a different key than an existing data directory uses also stops the container, naming both, since data encrypted under the directory's key would be unreadable.
- **PostgreSQL 18.4 → 18.6** (18.5 was never released upstream): fixes 28 CVEs, including several CVSS 8.8 memory-safety and SQL-injection issues. After upgrading: `ANALYZE` tables whose GIN indexes were built in parallel (their `reltuples` may be corrupt), `REINDEX` `btree_gist` indexes on float/bit columns and `ltree` btree indexes as the [18.6 release notes](https://www.postgresql.org/docs/release/18.6/) describe, and use `pgp_sym_decrypt(..., 'ignore-cipher-failure=1')` to recover pgcrypto data encrypted with a cipher OpenSSL had disabled.
- **TimescaleDB 2.29.1+**: Fixes [GHSA-hcfx-29v5-2rcw](https://github.com/timescale/timescaledb/security/advisories/GHSA-hcfx-29v5-2rcw) (high; missing permission checks in chunk management functions) and decompressor crashes on malformed compressed data.
- **pg_partman 5.5.0**: Fixes SQL injection and privilege escalation (CVE-2026-61781, critical; CVE-2026-61817 to CVE-2026-61820, high), an authorization bypass that lets retention move child tables between schemas (CVE-2026-61821, high), and an error in one partition set disabling maintenance for all of them (CVE-2026-61822, medium).
- **pgsql-http 1.7.0 → 1.7.2**: The `http.curlopt_*` settings for CA file, credentials, client certificate/key and TLS verification become superuser-only, and a buffer overrun in header parsing is fixed.
- **hll 2.20 → 2.21**: Hardens input validation of serialized hll values.
- **pgvector 0.8.2 → 0.8.7**: Fixes [CVE-2026-103484](https://github.com/pgvector/pgvector/issues/1036) (a role that can build an IVFFlat index can write out of bounds, leading to arbitrary code execution), plus possible HNSW index corruption during vacuum and IVFFlat memory use above `maintenance_work_mem`.
- **supautils 3.2.2 → 3.4.4**: Fixes four critical privilege escalations to superuser ([GHSA-5pqj-rc76-r669](https://github.com/supabase/supautils/security/advisories/GHSA-5pqj-rc76-r669), [GHSA-v9vh-54vv-7vfg](https://github.com/supabase/supautils/security/advisories/GHSA-v9vh-54vv-7vfg), [GHSA-vxh6-6m4g-c39q](https://github.com/supabase/supautils/security/advisories/GHSA-vxh6-6m4g-c39q), [GHSA-xj9m-rx42-rfc7](https://github.com/supabase/supautils/security/advisories/GHSA-xj9m-rx42-rfc7)); the library is no longer compiled with test-only code enabled. Affects only deployments that preload `supautils`.
- **pgvectorscale 0.9.0 → 0.9.1**: Hardens DiskANN against type confusion and malformed vectors that could crash the backend, disclose memory or write out of bounds.
- **pgBackRest 2.59.3**: Earlier versions could generate weak encryption subkeys and salts when reading system random data failed, and could raise checksum errors loading encrypted info and manifest files. Only encrypted repositories (`repo-cipher-type`) are affected, and upgrading does not replace a weak subkey already stored in `archive.info`/`backup.info`: check yours with the procedure in the [pgBackRest advisory](https://pgbackrest.org/news.html#weak-encryption).
- **pgsodium 3.1.9 → 3.1.11, libsodium 1.0.18 → 1.0.22**: Fixes a SQL injection in `pgsodium.mask_role` and a buffer-size error in `crypto_aead_ietf_encrypt_by_id`, and adds IP-address encryption (`crypto_ipcrypt_*`). libsodium is now built from the signed upstream release and shared by pgsodium and supabase_vault; it replaces Debian's `libsodium23` and includes upstream's fix for `crypto_core_ed25519_is_valid_point()` accepting small-order points (CVE-2025-69277). Run `ALTER EXTENSION pgsodium UPDATE` in existing databases.

### Added

- **pg_plan_filter 1.0.0** (PostgreSQL 14–18 support upstream): rejects statements whose estimated plan cost exceeds `plan_filter.statement_cost_limit` (and, new in 1.0.0, a per-transaction `plan_filter.transaction_cost_limit`). Not preloaded by default: add `plan_filter` (the library name, not `pg_plan_filter`) to `POSTGRES_SHARED_PRELOAD_LIBRARIES`; the limits are superuser-only settings.

### Changed

- **`promote-replica` refuses while the standby still streams from a live primary**: promoting then leaves two servers accepting writes. It exits 1 and the standby stays a standby; stop the old primary and rerun, or pass `--force`. `-y` no longer skips this check. Not streaming does not prove the old primary is down, so stop it first in every case. It now runs `pg_ctl promote` on the running server and takes no backup first: promotion changes no existing data, so take backups with your usual tool. `-n/--no-backup` is accepted and ignored. The default container is now `aza-pg-replica-postgres-replica`, the replica stack's name; pass `-c` for another.
- **Base configuration in every container**: a plain `docker run` (and any custom compose file) now gets the settings the stacks always had: slow-query, connection, checkpoint, lock-wait and autovacuum logging, `pg_stat_statements.track = all`, `auto_explain` for queries over 3 s, tuned autovacuum, `wal_compression = lz4`, and TimescaleDB telemetry off. Your config file, `ALTER SYSTEM` and `-c` still override each of them; `SELECT name, setting, sourcefile FROM pg_settings` shows which applies.
- **Logical decoding plugins** (PostgreSQL 18.6, CVE-2026-6471): slots may only use plugins listed in `output_plugin_libraries`, superusers included. The image sets it to `pgoutput,test_decoding,wal2json` so wal2json CDC keeps working; change it with the new `POSTGRES_OUTPUT_PLUGIN_LIBRARIES` variable, `ALTER SYSTEM` or `-c` (a value in `postgresql.conf` is replaced, like other auto-configured settings). Outside this image, write `ALTER SYSTEM SET output_plugin_libraries = pgoutput, test_decoding, wal2json` as an unquoted list: one quoted string becomes a single plugin name that matches nothing.
- **psql skips the data after a failed `COPY ... FROM STDIN`** (PostgreSQL 18.6, CVE-2026-6464): it used to run that data as SQL. A script that runs such a `COPY` expecting it to fail now needs a `\.` line ending its data, or psql treats the following commands as data too.
- **pg_cron 1.6.7 → 1.6.8**: Fixes a shutdown hang with synchronous replication and a launcher shared-memory leak; job owner checks are now case-sensitive; adds `cron.match_dom_and_dow`.
- **hypopg 1.4.2 → 1.4.3**, **pg_repack** and **set_user** (PGDG packaging rebuilds), **wal2json** (Percona packaging rebuild): bug-fix and rebuild updates.
- **pg_safeupdate 1.5 → 1.7**: When disabled it now still calls the next query-analysis hook, so extensions loaded after it (such as `pg_stat_statements`) keep working; it no longer blocks `pg_upgrade`.
- **pg_net 0.20.3 → 0.20.5**: Fixes a worker crash loop when a `net` schema exists without the extension. Upstream did not bump the extension version, so `\dx` still shows 0.20.4.
- **wrappers 0.6.1 → 0.6.3**: Adds a MongoDB wrapper; `mysql_fdw` no longer leaks MySQL error details and supports `varchar`/`bpchar` text columns; Iceberg REST catalog HTTP timeouts are configurable.
- **PGroonga 4.0.6 → 4.0.9**: Adds `pgroonga_physical_table_names()` and an index option that raises the lexicon key-size limit from 4 GiB to 1 TiB.
- **pgmq 1.11.1 → 1.13.0**: Fixes partitioned queues that silently overran their pre-created partitions and could not recover.
- **Build optimisation**: PGroonga (`-O3`) and pgsodium (`-O2`) are now compiled with optimisation (both were built unoptimised at `-O0`), and the Rust extensions (`wrappers`, `pg_jsonschema`) use their upstream release profile (opt-level 3, fat LTO) instead of size-tuned settings.
- **Compose stacks start faster**: the PostgreSQL and PgBouncer healthchecks probe every second until they first report healthy (`start_interval: 1s`), so PgBouncer and the exporters start as soon as their dependency is ready instead of at its next 10 s or 30 s check. Needs Docker Engine 25+; older engines keep the previous timing.
- **The image healthcheck runs its script directly** (`docker inspect` shows `CMD` instead of `CMD-SHELL`): no `/bin/sh` wrapper starts on every probe; the check itself is unchanged.

### Fixed

- **Containers with their own `POSTGRES_DB` never became healthy**: the healthcheck looked for the precreated extensions in the `postgres` database, but they are created in `POSTGRES_DB`, so with any other name the container stayed `unhealthy` and services waiting on `service_healthy` never started. The healthcheck now checks `POSTGRES_DB`.
- **`POSTGRES_USER` other than `postgres` failed on first start**: the init scripts and the healthcheck logged in as `postgres`, a role that does not exist then, so the container exited during initialisation. They now use `POSTGRES_USER`, and pg_cron goes to `POSTGRES_DB`, which defaults to `POSTGRES_USER` as in the official image; `POSTGRES_USER_FILE` and `POSTGRES_DB_FILE` (Docker secrets) work as well. The compose stacks offered `POSTGRES_USER` too, but their `pg_hba.conf` let only the role `postgres` log in over the local socket and their exporters logged in as `postgres`; local logins now map OS user `postgres` to any role (new `configs/pg_ident.conf`, mounted and passed as `ident_file`), and the exporters use `POSTGRES_USER`.
- **pg_cron jobs never ran in the compose stacks**: pg_cron connects for each job to `localhost` over TCP, where the stacks' `pg_hba.conf` requires a password pg_cron does not have, so every job — including pgflow's `requeue_stalled_tasks` — failed with "connection failed". Every container now sets `cron.host` to the Unix socket directory.
- **Compose stacks started without `POSTGRES_IMAGE` could not pull the image**: their default `ghcr.io/fluxo-kt/aza-pg:pg18` was never published. The default is now `ghcr.io/fluxo-kt/aza-pg:18`, the latest PostgreSQL 18 release; pin a versioned tag or digest for production.
- **Replicas smaller than their primary never started**: auto-tuning sized `max_connections` and `max_worker_processes` from the replica's own RAM and CPUs, and a standby refuses to start below its primary's values, so the replica stack's shipped 512 MB replica could not start under its 2 GB primary. A standby (and a backup restore) now raises `max_connections`, `max_worker_processes`, `max_wal_senders`, `max_prepared_transactions` and `max_locks_per_transaction` to the primary's values at every start, logging each raise; replica memory limits no longer need to match the primary's.
- **Replica stack ignored its own config**: the replica ran on the configuration cloned from the primary, so `hot_standby_feedback` and the rest of `postgresql-replica.conf`, and the stack's `pg_hba.conf`, never applied. The replica stack now clones the primary before the server's first start (`stacks/replica/scripts/replica-entrypoint.sh`, replacing the initdb script) and starts with its own files. It no longer deletes anything in the data directory: a non-empty directory without a database stops it with pg_basebackup's error.
- **pg_repack failed with the default preloads**: safeupdate rejected pg_repack's own `DELETE` without `WHERE`, so every repack aborted. `pg_repack` in the container now turns safeupdate off for its own sessions only; from another machine use `PGOPTIONS="-c safeupdate.enabled=off" pg_repack …`.
- **Vault could not store secrets in a default container**: supabase_vault 0.3 loads its key through pgsodium only when it is preloaded, so `vault.create_secret` failed out of the box (pgflow uses Vault). `supabase_vault` is now in the default `shared_preload_libraries`. If you set `POSTGRES_SHARED_PRELOAD_LIBRARIES`, it replaces the default: add `supabase_vault` to your list.
- **Containers with their own `POSTGRES_SHARED_PRELOAD_LIBRARIES` stayed unhealthy**: the healthcheck required every default preload library, so a list leaving any of them out kept the container `unhealthy` for good. It now checks the libraries the server actually loaded, and skips a precreated extension only when the library it needs is not loaded (initialisation cannot create it then).
- **A `POSTGRES_SHARED_PRELOAD_LIBRARIES` without `pg_cron` stopped the first start**: pgflow's initialisation exited with "pg_cron extension not found", so the container never started. pgflow now installs without pg_cron; its cron setup functions report "skipped", as in databases other than `POSTGRES_DB`.
- **pgflow in additional databases**: the documented `\i /opt/pgflow/schema.sql` failed in any database other than `POSTGRES_DB`, because the file created `pg_cron`, which PostgreSQL allows only in `cron.database_name`, and `supabase_vault` unconditionally. The shipped schema now creates `pg_cron` only in the cron database and `supabase_vault` only where it is available; pgflow's cron setup functions report "skipped" elsewhere.
- **Compose stacks: pgbouncer, the exporters and replicas could not reach PostgreSQL with the shipped `POSTGRES_BIND_IP=127.0.0.1`**: the image also uses that variable as PostgreSQL's listen address, so PostgreSQL listened only inside its own container, and the documented workaround (`0.0.0.0`) published PostgreSQL on every host interface. In the stacks PostgreSQL now listens on the stack's Docker networks (`pg_hba.conf` still requires passwords) and `POSTGRES_BIND_IP` only chooses the host address the port is published on.
- **Compose stacks: the replica stack's example settings could not start it, and broke the primary beside it**: `stacks/replica/.env.example` joined a network no stack creates (`postgres-replica-net`) and named a primary host no container has (`postgres-primary`); and both examples set `COMPOSE_PROJECT_NAME=aza-pg`, so on one host starting the replica stack replaced the primary's `postgres_exporter` container with its own. The replica example now joins `postgres-primary-net`, reaches `aza-pg-postgres-primary`, and uses its own project, `aza-pg-replica` (container `aza-pg-replica-postgres-replica`). If your primary and replica `.env` files set the same `COMPOSE_PROJECT_NAME` on one host, stop the replica stack (`docker compose down`, without `-v`: data volumes stay), change it in the replica's `.env`, and start it again. The unused `*_CONTAINER_NAME` variables are gone; `promote-replica` no longer reads `POSTGRES_CONTAINER_NAME`.
- **The pgBackRest guide's setup could not back up**: it ran pgBackRest in a separate container, which cannot reach PostgreSQL's socket, while `archive_command` runs in the postgres container, where the configuration was missing. `examples/backup/compose.yml` now adds pgBackRest's settings to the stack's own postgres service, and `docs/BACKUP-PGBACKREST.md` gives the full sequence (archiving, backups, point-in-time restore), each step run against a primary stack. Remove a `pgbackrest` service set up from the old guide.
- **Compose stacks: `POSTGRES_DATA_VOLUME`, `POSTGRES_BACKUP_VOLUME`, `MONITORING_NETWORK` now work with any value**: services referred to the volume or network by the variable's value, so any non-default name made `docker compose up` fail with "refers to undefined volume". Services now use fixed keys and the variables only name the Docker objects; existing deployments using the defaults are unaffected.
- **pgvectorscale on x86-64 CPUs without AVX2 or FMA**: upstream's amd64 binary executes those instructions unconditionally, so creating or loading the extension killed the server process (SIGILL) and forced crash recovery, including during first-start initialisation. vectorscale is now built from source and uses AVX2/FMA only when the CPU has them, so it works on every amd64 CPU.
- **Parallel queries and parallel index builds failed on Docker's default 64 MB `/dev/shm`**: PostgreSQL kept their shared state in `/dev/shm`, so on stock Docker, Kubernetes and CI runners a parallel hash join or a parallel pgvector HNSW build stopped with "could not resize shared memory segment … No space left on device" (a desktop Docker with a large `/dev/shm` hid it). The image now sets `dynamic_shared_memory_type=sysv`, which takes this memory from RAM under the container's memory limit; no `--shm-size` is needed. To go back, pass `-c dynamic_shared_memory_type=posix` (or `ALTER SYSTEM`), e.g. under `--ipc=host` on a host with low System V limits.
- **The healthcheck passed before initialisation finished**: it accepted the temporary server the official entrypoint runs during first-start initialisation, which listens on no network address, so services waiting on `service_healthy` could start before PostgreSQL accepted their connections. It now fails until the final server runs.
- **`pg_upgrade` stopped on data directories created by the image**: initialisation disabled connections to `template1`, and `pg_upgrade --check` refuses any database except `template0` that does. New data directories keep `template1` connectable; for an existing one run `ALTER DATABASE template1 ALLOW_CONNECTIONS true` before upgrading ([docs/UPGRADING.md](docs/UPGRADING.md)).
- **`POSTGRES_MEMORY` with a leading zero**: `01024` sized some settings for 532 MB (bash read it as octal) and `08192` stopped the container with a bash error. A leading zero is now rejected with a message naming the rule.

### Removed

- **Build leftovers in `/usr/local/bin`**: earlier images shipped the extension build script and a `bun` symlink pointing at a file the image did not contain, so `bun` never ran. Both are gone; `/usr/local/bin` holds only the image's own scripts and tools (`gosu`, `pg_repack`, `pgflow-upgrade`, `healthcheck.sh`, the entrypoints).
- **Compose stacks: `PG_REPLICATION_USER` in the replica stack**: the primary creates only the `replicator` role, so any other value stopped the replica from cloning it. The replica always connects as `replicator`, and the variable is ignored.

### Development

- Test suites run against the shipped image in parallel from one registry, in CI and locally; CI reuses an unchanged image instead of rebuilding it.

## [v18.4-202606031012] - 2026-06-03

### Security

- **TimescaleDB 2.27.1**: Fixes an information leak where the `job_errors` view exposed failed-job details to non-owners, adds hypertable ownership checks before recompression, and fixes an information leak in `policy_reorder_remove`.

### Changed

- **TimescaleDB 2.27.0 → 2.27.1**: Adds columnar index scan correctness fixes for grouped/`ROLLUP`/`CUBE` queries; realigned to PostgreSQL 18.4 (`~debian13-1804`).
- **plpgsql_check 2.8.11 → 2.9.0**: Rewrites the profiler internals for maintainability; statement-statistics memory is now bounded by the `plch_max_stat_size` setting.
- **pg_net 0.20.2 → 0.20.3**: The background worker now reports its activity to `pg_stat_activity` and flushes pgstat counters so autovacuum observes its writes.
- **hll 2.19 → 2.20**: Adds PostgreSQL 19 build support and enforces thresholds in explicit-representation handling.

### Development

- pg_partman now installs from the PGDG apt package (`postgresql-18-partman` 5.4.3) instead of a source build — identical upstream version and background worker, removing a compile step from the image build.
- Hardened the build-time supply chain: adopted the `bun-osv-scanner-extended` install-time OSV scanner with an audited ignore policy, and patched transitive `ws`/`uuid` advisories via `overrides` (`ws` ^8.20.1 CVE-2026-45736, `uuid` ^14.0.0 CVE-2026-41907) — build/test tooling only, never in the runtime image.
- Dev deps: oxlint 1.68.0, squawk-cli 2.56.0.

---

## [v18.4-202605172147] - 2026-05-17

### Security

- **Base OS security refresh**: Applies current Debian package updates during the final image build before runtime dependency installation. This prevents a digest-pinned base image from shipping stale fixable OS CVEs when Debian security packages move after the upstream PostgreSQL image was published.
- **Final image attack surface**: Purges install-only `curl`, `unzip`, GnuPG CLI tools, `lsb-release`, and `percona-release` after all repositories and release assets are installed; PostgreSQL runtime libraries and extension tools remain installed.

### Changed

- **pg_partman 5.4.2 → 5.4.3**: Fixes upstream version-reporting bug (v5.4.2 `\dx` incorrectly showed `5.4.1`); inherits toast table relation options from template table
- **PostgreSQL 18.3 → 18.4**: Updates the pinned `postgres:18.4-trixie` base image for upstream security fixes and reproducible rebuilds
- **TimescaleDB 2.25.2 → 2.27.0**: Adds Hypercore vectorized filters and bloom-filter pruning for compressed `UPDATE`/`DELETE`/`UPSERT`; includes PG18 module magic support and fixes for compression, continuous aggregates, and planner stability. ⚠️ Upgrade can be blocked for databases with affected sparse bloom indexes on compressed `int2` columns; drop those indexes before upgrading.
- **pgflow 0.13.3 → 0.14.1**: Adds conditional step execution with skipped-state propagation and refreshed SQL schema
- **pgmq 1.11.0 → 1.11.1**: Adds `read_grouped_head()` and SQL-only install/upgrade parity fixes
- **supautils 3.1.0 → 3.2.2**: Adds privilege-error hints and fixes ALTER ROLE hook and executor hook crash paths
- **wrappers 0.6.0 → 0.6.1**: Updates the FDW framework with parameter rescan, aggregate pushdown for enabled FDWs, and dependency fixes
- **PGroonga 4.0.5 → 4.0.6**: Fixes tokenizer error cleanup and fuzzy search distance initialization
- **pgbouncer-exporter v0.9.0 → v0.12.0** (primary stack): Adds client metrics, prepared statement metrics, and fixed stats counter tracking. ⚠️ v0.11.0 changed connection behaviour: exporter now opens a new PgBouncer connection per scrape instead of at startup (PgBouncer ≥ 1.8 required; we use v1.25.1)
- **postgres_exporter v0.18.1 → v0.19.1** (all stacks): Fixed NULL handling in multiple collectors and excessive temp file creation in `pg_stat_statements` queries. ⚠️ Duplicate `pg_stat_statements` entries are now filtered and logged (previously silent)

### Development

- Dev deps: Bun 1.3.14, @pgflow/client/dsl 0.14.1, oxlint 1.65.0, squawk-cli 2.52.1
- Disabled/regression-only catalog sync: PostGIS 3.6.3; pg_jsonschema now pinned to release tag v0.3.4
- GitHub Actions pins refreshed; release gates now verify public manifests, signatures, SBOM, attestation, and GitHub Release digest

---

## [v18.3-202603040417] - 2026-03-04

### Security

- **gosu → su-exec**: Replaced `gosu` (Go binary, `/usr/local/bin/gosu`) with [`su-exec v0.2`](https://github.com/ncopa/su-exec) — a functionally identical pure-C privilege-drop utility. gosu was compiled with Go 1.24.6 which carries CVE-2025-68121 (CRITICAL, CVSS 8.8) and five HIGH-severity Go stdlib CVEs with no upstream fix available. su-exec has zero Go stdlib dependency, permanently eliminating this CVE class. Drop-in compatible: placed at the same path, same CLI syntax.

### Fixed

- **Dockerfile generator silent failure bug**: `|| true` at end of `&&` chains in `generate-dockerfile.ts` caused `set -e` to be completely ineffective for all installation commands. A failing `apt-get install` would short-circuit its `&&` chain but `|| true` made the RUN step exit 0, silently committing a broken layer with missing `.so` files. Fixed by separating `find … strip … || true` with `;` from each install chain in all 5 affected generators (PGDG, Percona, Timescale, GitHub release, Regression mode). The `.so` verification `test -f` steps were also being silently bypassed — this fix restores them as effective guards.
- **pg_stat_monitor startup failure**: Percona removed v2.3.1 from the ppg-18 apt repository (only v2.3.2 available). Combined with the `|| true` build bug above, this caused `pg_stat_monitor.so` to be silently absent from the image, producing a PostgreSQL `FATAL: could not access file "pg_stat_monitor"` crash on startup. ⚠️ Images built while v2.3.1 was still in Percona's repo may be unaffected; images built after Percona purged it (before this release) will have the absent `.so` and must be rebuilt.
- **TimescaleDB loader version split**: The `timescaledb-2-loader-postgresql-18` package was unpinned and jumped to v2.25.2 while the main extension was pinned to v2.25.1, causing `ERROR: extension timescaledb has no installation script for version 2.25.2` at startup. Loader package is now explicitly pinned to match the main extension in the Dockerfile generator.
- **gosu → su-exec: self-contained compilation + trivyignore**: Six prior fix attempts failed — four due to GHA layer cache interference (`COPY --from=builder-base`, `RUN --mount=type=bind`, `apt-get install su-exec` — package absent, `COPY via builder-pgxs output dir` — COPY key matched stale GHA entry); the fifth added `apt-get purge gosu` (gosu is not an apt package in the postgres base image — it's a direct binary download, so purge is a no-op); the sixth realised Trivy scans ALL image layers including immutable base layers and finds gosu in the postgres:18.3-trixie base layer — the replacement in later layers cannot affect base layer content. Definitive fix: compile su-exec (v0.2, SHA-pinned) in the final stage, install at `/usr/local/bin/gosu` (shadows the base layer's gosu in the merged filesystem), add CVE-2025-68121 to `.trivyignore` with justification (the running binary is su-exec; gosu in base layers is unreachable). Also excludes gosu from builder-pgxs rsync to avoid adding another intermediate layer.

### Changed

- **PostgreSQL 18.1 → 18.3**: 5 CVEs fixed (including CVSS 8.8 intarray arbitrary code execution via bitset operations), plus emergency regression fixes from 18.2. ⚠️ If upgrading from pre-18.2: ltree column indexes may need `REINDEX`
- **pg_partman 5.4.0 → 5.4.2**: Security hardening against `search_path` injection in `run_maintenance()` and related functions (v5.4.1); regression fix for non-default schema partitioned tables (v5.4.2)
- **TimescaleDB 2.25.0 → 2.25.2**: Fixed continuous aggregate invalidation log cleanup and variable bucket batching (2.25.1); bugfix release (2.25.2). Loader package explicitly pinned to prevent future version split (see Fixed).
- **pgmq 1.10.0 → 1.11.0**: Full AMQP-style topic routing — bind queues to patterns and fan out via `send_topic()`. Uses `*` (one segment) and `#` (zero or more segments) wildcards. New SQL: `bind_topic()`, `unbind_topic()`, `send_topic()`, `send_batch_topic()`, `list_topic_bindings()`
- **wrappers 0.5.7 → 0.6.0**: New Infura (Ethereum/IPFS) and OpenAPI FDWs; ClickHouse FDW fixes; memory context improvements
- **pgvector 0.8.1 → 0.8.2**: Fixed buffer overflow in parallel HNSW builds; fixed Index Searches in EXPLAIN output for PG18
- **plpgsql_check 2.8.8 → 2.8.11**: Migrated from source build to PGDG apt (~2–3 min faster Docker builds); fixed false positives on composite constants and domain types
- **pg_stat_monitor 2.3.1 → 2.3.2**: Required version bump — see Fixed above

### Development

- Dev deps: Bun 1.3.10, oxlint 1.51.0, squawk-cli 2.43.0; Cosign v3.0.4; GH Actions pins updated
- Disabled extensions synced to PGDG: PostGIS 3.6.2, pgRouting 4.0.1
- Test coverage: pgvector HNSW/EXPLAIN, pgmq topic routing, plpgsql_check semantics; assertions hardened for patch-release robustness

---

## [v18.1-202602082259] - 2026-02-08

### Changed

- **TimescaleDB 2.24.0 → 2.25.0**: Major continuous aggregate performance improvements
  - Direct compress during refresh reduces I/O significantly
  - DELETE optimizations lower resource usage on columnstore
  - Default `buckets_per_batch` changed to 10 (reduced WAL holding)
  - ⚠️ **Breaking**: Old continuous aggregate format removed (deprecated since 2.10.0)
  - ⚠️ **Breaking**: `time_bucket_ng` function removed
  - ⚠️ **Breaking**: WAL-based invalidation removed
  - ⚠️ **Breaking**: `_timescaledb_debug` schema removed
- **pgmq 1.9.0 → 1.10.0**: Message read tracking and flexible visibility timeout
  - New `last_read_at` column tracks message read times
  - `set_vt()` now accepts `INTEGER` or `TIMESTAMPTZ` for absolute timeout
- **supautils 3.0.6 → 3.1.0**: PostgreSQL 18 introspection improvements
  - PG_MODULE_MAGIC_EXT support enables module visibility via `pg_get_loaded_modules()`
  - Fixed spurious `supautils.disable_program` GUC connection warnings
- **plpgsql_check 2.8.5 → 2.8.8**: Stability and debugging improvements (switched from PGDG to source build)
  - Fixed memory corruption crash
  - Rewritten pldbgapi debugging API
  - New warnings for expression volatility and reserved keyword labels
- **pgflow 0.13.2 → 0.13.3**: Edge worker authentication and connection improvements
  - Optional `PGFLOW_AUTH_SECRET` support for worker authentication
  - Fixed `maxPgConnections` parameter propagation

### Development (non-image)

- Updated Bun dev dependencies: @pgflow/client 0.13.3, @pgflow/dsl 0.13.3, @types/bun 1.3.8, oxlint 1.43.0, prettier 3.8.1, squawk-cli 2.40.0

---

## [v18.1-202601221905] - 2026-01-22

### Changed

- **pgflow 0.13.1 → 0.13.2**: Automatic stalled task recovery for worker crash resilience
  - New: Tasks stuck in 'started' status beyond `timeout + 30s` are automatically requeued (up to 3 attempts)
  - New: `requeued_count` and `last_requeued_at` columns in `step_tasks` table for monitoring
  - New: Cron job (`requeue_stalled_tasks`) runs every 15 seconds
  - Fixed: `maxPgConnections` parameter now respected in edge-worker (was ignored, default changed 10→4)
- **pgmq 1.8.1 → 1.9.0**: FIFO queue support with message groups, `read_grouped()` functions
  - New `read_grouped()`, `read_grouped_rr()` functions for FIFO message group ordering
  - New `create_fifo_index()` / `create_fifo_indexes_all()` for GIN indexes on message headers
  - ⚠️ **Breaking**: `conditional` parameter removed from FIFO-grouped read functions (violated ordering guarantees)
- **pgbackrest 2.57.0 → 2.58.0**: Latest backup/restore tool from PGDG
  - ⚠️ **Breaking**: Minimum `repo-storage-upload-chunk-size` increased to vendor minimums
  - ⚠️ **Breaking**: TLS 1.2 now required (unless verification disabled)
  - New: HTTP support for S3/GCS/Azure, Azure managed identities

### Development (non-image)

- Updated oxlint to 1.41.0, squawk-cli to 2.37.0, @pgflow/client and @pgflow/dsl to 0.13.2
- Enhanced pgmq test suite with FIFO tests, error handling, batch operations, `list_queues` metadata verification
- Added pgflow-pgmq contract tests: `pgmq.format_table_name()` and `pgflow.set_vt_batch()` internal API verification

---

## [v18.1-202601171501] - 2026-01-17

### Added

- **pgflow v0.13.1 Supabase Compatibility Layer**: Full integration with Supabase-to-standalone PostgreSQL compatibility
  - `realtime.send()` stub replacing Supabase Realtime API (3-layer: pg_notify + pgmq + pg_net webhooks)
  - Template1 installation: new databases inherit the `realtime.send()` compatibility stub automatically
  - Custom installation marker (`app.aza_pg_custom`) for environment detection
  - Comprehensive documentation: `docs/PGFLOW.md`
  - Test suite: `test-pgflow-security.ts`, `test-pgflow-new-database.ts`
  - **Security**: SSRF protection (REVOKE EXECUTE FROM PUBLIC), role-based access control
  - Security patches: AZA-PGFLOW-001 (get_run_with_states), AZA-PGFLOW-002 (start_flow_with_states), COMPAT-AZA-PG-001 (is_local)

### Changed

- **Base image**: Updated `postgres:18.1-trixie` SHA from `bfe50b2b...` to `5773fe72...` (Debian Trixie 13.8.2→13.8.3, GnuPG CVE-2025-30258 fix)
- **pgflow**: 0.13.0 → 0.13.1
  - Fixed Supabase CLI local environment detection (now uses `SUPABASE_URL` check instead of API keys)
  - Includes v0.13.0 performance improvements (2.17× faster Map→Map chains via atomic step output storage)
- **pg_partman**: 5.3.1 → 5.4.0 (switched from PGDG to source build)
  - New `create_partition()` and `create_sub_partition()` functions (backward-compatible aliases for `create_parent()`/`create_sub_parent()`)
  - New `config_cleanup()` function to remove pg_partman configuration while preserving partition structure
  - Fixed critical bug in DESC order partitioning (`p_order := 'DESC'`) causing "relation does not exist" errors
  - Added infinity value handling via `p_ignore_infinity` parameter in `partition_data_time()`, `partition_data_proc()`, and `check_default()`
  - PostgreSQL 17 MAINTAIN privilege now properly inherited (automatically applied when using PG17+)
  - **Note**: PGDG repository only has v5.3.1 - building from source for latest features
- **pgbadger**: 13.1 → 13.2
  - **Critical fix for PostgreSQL 18**: Fixed checkpoint parsing regression
  - Updated embedded pgFormatter to v5.9
  - Fixed SQL normalization for escaped quotes handling
  - Fixed PgBouncer stats parsing
  - New `--ssh-sudo` command for remote log analysis with sudo authentication

### Fixed

- **CRITICAL**: Fixed hll PGDG version causing all PGDG extensions to silently fail installation
  - **Root cause**: Docker BuildKit cached successful apt-get layer while actual package version didn't exist (2.19-1.pgdg13+1 vs 2.19-2.pgdg13+2)
  - **Symptom**: Image built successfully but extensions missing at runtime ("No such file or directory" errors)
  - **Impact**: Affected all 12 PGDG extensions (pg_cron, pgaudit, pgvector, postgis, pgrouting, pg_repack, hll, http, hypopg, rum, plpgsql_check, set_user)
  - **Fix**: Updated hll pgdgVersion to correct value (2.19-2.pgdg13+2)
  - **Prevention**: Created PGDG version validation script to catch mismatches before build

### Development (non-image)

- **Build system**: Removed pg_partman from PGDG package installation (now built from source)
- **Validation**: Added PGDG version validation against actual repository (prevents silent apt-get failures)
- **Testing**: Updated pgflow schema to v0.13.1 (test fixtures regenerated)
- **Stacks**: Updated PgBouncer to v1.25.1-p0 in primary stack (CVE-2025-12819 fix, LDAP auth, transaction_timeout)
- **Dependencies**: Updated dev dependencies (bun 1.3.5→1.3.6, oxlint 1.38.0→1.39.0, prettier 3.7.4→3.8.0, sql-formatter 15.6.12→15.7.0)

---

## [18.1-202601081823-single-node] - 2026-01-08

### Changed

- **Base image**: Updated `postgres:18.1-trixie` SHA from `38d5c9d5...` to `bfe50b2b...` (security patches)
- **pgflow**: 0.11.0 → 0.13.0
  - 2.17× faster Map→Map chains via atomic step output storage
  - **BREAKING**: v0.12.0 changed handler signatures (root: flowInput, dependent: deps + ctx.flowInput)
- **pgmq**: 1.8.0 → 1.8.1
  - Fixed time-based archive partitioning
  - SQL typo fixes

### Added

- CHANGELOG.md following Keep a Changelog format

### Security

- **CVE-2025-13836**: Accepted Python http.client memory exhaustion vulnerability
  - Does not affect PostgreSQL (core is C, no extensions use http.client)
  - Debian classified as minor issue, awaiting upstream fix
  - Added to .trivyignore and documented in SECURITY.md

### Development (non-image)

- **CI Reliability**: Added Cosign retry logic with exponential backoff for image signing
- **CI Reliability**: Made git tag creation atomic with verification to prevent race conditions
- **CI Reliability**: Fixed Bun cache monitoring (exit 127) by adding setup-bun to build jobs
- **CI Reliability**: Improved cleanup script resilience for GitHub API eventual consistency
- **Testing**: Updated `@pgflow/client` and `@pgflow/dsl` devDependencies to 0.13.0
- **Testing**: Added tests for pgflow v0.13.0 atomic outputs
- **Testing**: Added tests for pgmq v1.8.1 archive partitioning
- **Testing**: Fixed test pre-cleanup to safely handle stale volumes without affecting production containers
- **Dependencies**: Bumped GitHub Actions: checkout (4→6), upload-artifact (4→6), download-artifact (6→7), cache (4→5), attest-build-provenance (3.0.0→3.1.0)

---

## [18.1-202512241648-single-node]

### Changed

- Production artifacts with updated dependencies
- Documentation improvements

---

## [18.1-202512192240-single-node]

### Added

- **pg_net**: Added to default `shared_preload_libraries`
- **pgsodium**: Added to default `shared_preload_libraries`

### Development (non-image)

- Enhanced nightly CI workflow

---

## [18.1-202512190839-single-node]

### Fixed

- **Docker security**: Fixed apt cleanup for Dockle DKL-DI-0005 compliance

---

## Version Format

Image tags follow: `MM.mm-YYYYMMDDHHMM-TYPE`

- `MM.mm`: PostgreSQL version (e.g., 18.1)
- `YYYYMMDDHHMM`: Build timestamp
- `TYPE`: `single-node` or `replica-set`

Example: `18.1-202501071430-single-node`
