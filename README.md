# aza-pg

PostgreSQL 19 with auto-configuration, comprehensive extensions, and deployment stacks. Single Docker image adapts to its memory and CPU limits (512 MB minimum). Docker Compose only.

> **Licence notice:** This is source-available software under [MITNC 1.1](LICENSE), free for everyone except the AI labs it excludes. It is provided AS IS with NO WARRANTY, NO SUPPORT, and NO LIABILITY. Docker images are published for convenience but come with NO GUARANTEES of functionality, security, or maintenance. Use at your own risk.

**Features:** Auto-config (RAM/CPU detection), SHA-pinned (reproducibility), PgBouncer pooling, replication, SCRAM-SHA-256, monitoring

## Requirements

- Docker Engine 24+ with Docker Compose v2
- GNU/Linux or macOS host (Windows via WSL2)
- `bun` for regenerating configs (`curl -fsSL https://bun.sh/install | bash`)

**Limitations:**

- PostgreSQL 19 only (no multi-version support)
- Docker Compose only (no Kubernetes)
- Auto-config sizes from `POSTGRES_MEMORY` or the cgroup v2 limit; without either it falls back to the host's RAM and warns
- Connection limits: 60 (≤2GB), 84 (2-4GB), 102 (4-8GB), 120 (≥8GB) with `mixed` workload default
- PgBouncer transaction mode: no session state between transactions (session `SET`, advisory locks, LISTEN/NOTIFY, SQL `PREPARE`). Drivers' protocol-level prepared statements work: PgBouncer tracks them

## Extensions

Extensions for vector search, time series, full-text search, security and operations, plus PostgreSQL contrib modules. Current counts of extensions, tools and preloaded libraries: [docs/.generated/docs-data.json](docs/.generated/docs-data.json).

Complete list: `docker run --rm <image> cat /etc/postgresql/version-info.txt`

### Popular Use Cases

**AI/ML & Vector Search**

```sql
CREATE EXTENSION vector;           -- pgvector: Embeddings & similarity search
CREATE EXTENSION vectorscale;      -- pgvectorscale: DiskANN indexing
```

**Time-Series Analytics**

```sql
CREATE EXTENSION timescaledb;            -- Hypertables, continuous aggregates
CREATE EXTENSION timescaledb_toolkit;    -- Analytical hyperfunctions
```

**Full-Text Search**

```sql
CREATE EXTENSION pgroonga;         -- Multi-language full-text search
CREATE EXTENSION rum;              -- Fast phrase search
CREATE EXTENSION pg_trgm;          -- Trigram similarity (builtin)
```

**Security & Compliance**

```sql
CREATE EXTENSION pgaudit;          -- Audit logging (preloaded)
CREATE EXTENSION pgsodium;         -- Encryption functions
CREATE EXTENSION supabase_vault;   -- Supabase Vault secrets management
```

**Operations & Automation**

```sql
CREATE EXTENSION pg_cron;          -- Job scheduler (preloaded)
CREATE EXTENSION pg_repack;        -- Online table reorganization
CREATE EXTENSION pg_partman SCHEMA partman; -- Partition management (after CREATE SCHEMA partman)
```

See [docs/EXTENSIONS.md](docs/EXTENSIONS.md) for complete catalog.

## Image Details

amd64 + arm64. Multi-stage build: extensions compile in builder stages, and the final image carries only runtime files.

## Quick Start

**Security:** Default binding 127.0.0.1 (localhost). TLS disabled. Set `POSTGRES_BIND_IP=0.0.0.0` for network access (in the compose stacks it only chooses the host address the port is published on; companions always reach PostgreSQL over the stack network). See [Production](#security) for hardening.

### Setup

```bash
docker network create monitoring  # primary and replica stacks attach exporters to this external network
bun run build
docker run --rm aza-pg:pg19 psql --version
```

### Deploy

```bash
cd stacks/primary
cp .env.example .env
# Edit .env: Set POSTGRES_PASSWORD, PGBOUNCER_AUTH_PASS, PG_REPLICATION_PASSWORD
docker compose up -d
```

**Ports:** Postgres 5432, PgBouncer 6432, Exporters 9187/9127
**Variants:** `stacks/single` (no PgBouncer), add `-f compose.dev.yml` for dev

## Stacks

| Stack   | Use Case    | Postgres | PgBouncer | Exporter(s) |
| ------- | ----------- | -------- | --------- | ----------- |
| Primary | Production  | 5432     | 6432      | 9187, 9127  |
| Single  | Dev/testing | 5432     | -         | 9189        |
| Replica | Replication | 5433     | -         | 9188        |

Configs in `stacks/{primary,replica,single}`.

## Configuration

### Auto-Config

Detects RAM (`POSTGRES_MEMORY` → cgroup v2 limit → /proc/meminfo) and CPU at startup and writes the tuned values to `/var/run/postgresql/aza-auto-config.conf` (`docker exec <container> cat /var/run/postgresql/aza-auto-config.conf` shows them). The rules, owned by the `calculate_*` functions in `docker/postgres/docker-auto-config-entrypoint.sh`:

- `max_connections` and `work_mem` share one memory budget: 90% of the container's limit (without a limit, or with one above host RAM, host RAM less the larger of 20% or 512 MB), minus `shared_buffers`, maintenance and autovacuum memory and the server's own overhead. Every session costs about 3 MB; a busy one adds about 4 MB (executor state and its parallel plan's shared memory) plus up to 4 × `work_mem`, because one query can run several sorts and hashes at once. The workload's connection count (`mixed`, the default, 120; `web` 200; `oltp` 300; `dw` 100; cut to 50%/70%/85% below 2/4/8 GB) is lowered until `work_mem` reaches 1 MB (`dw`: 8 MB), never below 10; `work_mem` then gets everything left.
- `shared_buffers`: 25% of RAM up to 8 GB, 20% up to 32 GB, 15% above; at most 32 GB.
- `work_mem`: at least 1 MB. Capped at 32 MB for `web` and `oltp`; for `mixed` and `dw` at 32 MB below 2 GB of RAM, 64 MB from 2 GB, 128 MB from 8 GB and 256 MB from 32 GB.
- `maintenance_work_mem`: RAM/16 (`dw`: RAM/8), between 32 MB and 2 GB.
- `pg_stat_monitor.pgsm_max`: 1% of RAM, between 10 MB and 256 MB. The server claims it whole at start. Each 10 MB holds about 320 different queries a minute: its 3,200 entries cover ten one-minute buckets, and a query uses one in every minute it runs (one per user, database, application name and client address). When it is full, new queries go unrecorded until a bucket expires, clients see a warning, and very fast queries can run slower. Raise it if the log says `Hash table is out of memory`.
- `effective_cache_size`: 70% of RAM left after `shared_buffers` and the larger of 20% of RAM or 512 MB; at least 2 × `shared_buffers`.

For example, with 2 CPUs the default `mixed` workload gets `max_connections` 36 at a 1 GB limit and 81 at 2 GB, both with `work_mem` about 1 MB, and 84 with 2.4 MB at 3 GB. An operator's `max_connections` or `work_mem` (`-c` or `ALTER SYSTEM`) is used as given and the other is fitted around it; the startup log warns when the two cannot fit the budget.

**Choosing a configuration.** Budget for the OS, filesystem cache and other services at peak load first. Give PostgreSQL a hard limit without swap (`--memory X --memory-swap X`, Compose `mem_limit`). Tuning follows that limit. On a shared 2 GB VPS, test the mixed workload at 512 MB before allocating 1–1.5 GB.

| Situation                               | Setting                                  | Gain                                                                          | Cost                                                                                                                                                 |
| --------------------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Many clients, short queries             | `POSTGRES_WORKLOAD_TYPE=web` or `oltp`   | More connections                                                              | `work_mem` stays near 1 MB, so large sorts and hashes spill to disk                                                                                  |
| Reports and analytics                   | `POSTGRES_WORKLOAD_TYPE=dw`              | `work_mem` aims for 8 MB (reached from about 3 GB), larger maintenance memory | Fewer connections                                                                                                                                    |
| Most connections sit idle (pools, ORMs) | `POSTGRES_ACTIVE_CONNECTIONS_PERCENT=25` | `work_mem` about 2.4× larger at 1 GB                                          | If more than that share run large queries at once, the kernel can kill a backend; PostgreSQL then drops every session and recovers (no data is lost) |
| More clients than connections fit       | PgBouncer (the `primary` stack)          | Thousands of clients over few connections                                     | One more service                                                                                                                                     |
| Swap on the host                        | none (the tuning ignores swap)           | A margin before any backend is killed                                         | Queries slow sharply while swapping                                                                                                                  |

To enable an optional preload, copy the [generated defaults](docker/postgres/IMAGE-CONTENTS.txt) in order, omit spaces, and append the library in `POSTGRES_SHARED_PRELOAD_LIBRARIES`. The override replaces the entire list.

**PgBouncer:** Set `PGBOUNCER_AUTH_PASS` in .env. Escape `:` and `\` only.

### Extension Customization

Edit `scripts/extensions/manifest-data.ts` → `bun run generate` → `bun run build`. Disabling a default-preloaded entry also drops it from the default preload list. See [docs/EXTENSIONS.md](docs/EXTENSIONS.md).

## Monitoring

postgres_exporter (replication lag, memory, uptime). Prometheus config:

```yaml
scrape_configs:
  - job_name: "postgres"
    static_configs:
      - targets: ["localhost:9187", "localhost:9188"]
  - job_name: "pgbouncer"
    static_configs:
      - targets: ["localhost:9127"]
```

## Build & Test

```bash
bun run build                                       # Build the image (aza-pg:pg19)
bun run test:all                                    # Full suite
bun run validate                                    # Validation only (fast)
```

**Regression Testing:**

```bash
# Run all regression tests (extension SQL vs expected output, extension interactions), each with the default
# preloads and again with the optional preload libraries added; disabled extensions never run
bun scripts/test-all.ts --group regression
```

**Test Tiers:**

- **Tier 2**: each extension's SQL against its expected output
- **Tier 3**: extension interactions

See [docs/REGRESSION-TESTING.md](docs/REGRESSION-TESTING.md) for comprehensive regression testing documentation.

See [docs/BUILD.md](docs/BUILD.md) and [docs/TESTING.md](docs/TESTING.md).

## Operations

**Database Management:**

```bash
# Backup database (pg_dump; reads PGHOST/PGPORT/PGUSER/PGPASSWORD). The dump does not contain the
# pgsodium root key: keep a copy of it, or Vault secrets will not decrypt after restore (docs/PGSODIUM-SETUP.md)
bun scripts/tools/backup-postgres.ts mydb backup.sql.gz

# Restore from backup
bun scripts/tools/restore-postgres.ts backup.sql.gz mydb

# Promote replica to primary (failover)
bun scripts/tools/promote-replica.ts -c replica-container

# Generate SSL certificates (development)
bun scripts/tools/generate-ssl-certs.ts stacks/primary/certs
```

⚠️ **CRITICAL:** Replica promotion is a one-way operation. See [docs/OPERATIONS.md](docs/OPERATIONS.md) for safety warnings, detailed usage, troubleshooting, and best practices.

## Troubleshooting

| Issue                | Solution                                           |
| -------------------- | -------------------------------------------------- |
| COPY path errors     | Build from repo root: `docker build -f docker/...` |
| Connection fails     | Check `POSTGRES_BIND_IP` (default: 127.0.0.1)      |
| PgBouncer auth fails | Verify `PGBOUNCER_AUTH_PASS` in .env               |
| Extension fails      | Check logs for preload errors                      |
| High memory usage    | Set `POSTGRES_MEMORY=<MB>`                         |
| Slow queries         | Review `pg_stat_statements`, `auto_explain` logs   |
| Slow compilation     | Use `bun run build` (remote cache)                 |

## Security

**Defaults:** SHA-pinned base + extensions, SCRAM-SHA-256 auth, 127.0.0.1 binding, TLS disabled.

**Production:** 1) Enable TLS (certs + `sslmode=require`), 2) Set `POSTGRES_BIND_IP=0.0.0.0` with firewall, 3) `chmod 600 .env`, 4) Review pgAudit logs.

See [docs/PRODUCTION.md](docs/PRODUCTION.md).

## Coolify Deployment

aza-pg works with [Coolify](https://coolify.io) with one critical configuration change.

### Quick Setup

1. Create PostgreSQL resource with image: `ghcr.io/fluxo-kt/aza-pg:19`
2. **Change volume mount** from `/var/lib/postgresql/data` to `/var/lib/postgresql`
3. Set `POSTGRES_PASSWORD` environment variable
4. (Optional) Set `POSTGRES_BIND_IP=0.0.0.0` for network access
5. (Optional) Set `POSTGRES_MEMORY` to match Coolify's memory limit

See [docs/COOLIFY.md](docs/COOLIFY.md) for complete setup guide, SSL configuration, and troubleshooting.

### Why the Different Mount Path?

PostgreSQL 18+ uses a new data directory structure (`/var/lib/postgresql/19/docker`) to support `pg_upgrade` for major version migrations. Mount the parent directory to let PostgreSQL manage its subdirectory structure.

Use storage that supports `flock` on directories. If another container on this host holds the lock, startup waits for it to stop. If locking fails, startup stops before initialization. For a custom cluster path, set `PGDATA` or pass `-D` and keep any `data_directory` setting pointed at the same directory. Use `--config-file` to store configuration elsewhere.

## FAQ

**Kubernetes support?** No. Use cloud-native operators.

**Why PgBouncer transaction mode?** Maximizes connection multiplexing. Use :5432 for session state (advisory locks, LISTEN/NOTIFY, SQL `PREPARE`).

**Override auto-config?** Pass `-c name=value` to the container command or use `ALTER SYSTEM`; both win over auto-tuning. A value in a `postgresql.conf` file is replaced by the tuned one; from the second start on, the startup log names each such value. `POSTGRES_MEMORY=<MB>` changes the RAM the rules start from.

**Docker Desktop?** Yes, auto-detects limits.

## License

[MITNC 1.1](LICENSE) (MIT + No Capture). Use, change, ship and sell it freely, unless you are an AI lab that section 2(a) of the licence excludes. Copies you pass on keep the licence text. You can still show the code to an AI service for your own work. This is not an OSI open source licence. Releases up to `v18.7-202612242154` stay under MIT.

The licence covers aza-pg's own files. PostgreSQL and every bundled extension keep their own licences, and so do the patches to other projects (`docker/postgres/patches/`, `nix/patches/`) and the pgflow files in `tests/fixtures/pgflow/`.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND. NO SUPPORT, NO GUARANTEES, NO LIABILITY. Use entirely at your own risk.

## Contributing

Fork → change → `bun run generate` (if manifest changed) → `bun run test:all` → PR

**For GitHub repository setup:** See [docs/GITHUB_ENVIRONMENT_SETUP.md](docs/GITHUB_ENVIRONMENT_SETUP.md) for configuring GitHub Environments, branch protection, and CI/CD workflows.
