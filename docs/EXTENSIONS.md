# PostgreSQL Extension Inventory

The `aza-pg` image ships a curated, SHA-pinned bundle of PostgreSQL extensions covering vector search, time-series analytics, full-text search, observability, security, and operations tooling. Each one is compiled by the Nix build (`flake.nix`) from a commit-locked upstream git revision, and is listed in one manifest.

Key principles:

- **Manifest driven.** Edit `scripts/extensions/manifest-data.ts` to change versions or metadata. Regenerate all derived assets with `bun run generate`.
- **Reproducibility.** The generated `docker/postgres/extensions.manifest.json` stores repo, tag, and resolved commit for each git-sourced entry. `nix/extensions.nix` builds each entry from that commit.
- **Runtime minimalism.** Only a small baseline is enabled automatically; everything else is installed but disabled by default so teams can opt in without rebuilding the image.

## Extension Classification

**Canonical classification; counts derived from `docs/.generated/docs-data.json`.**

aza-pg classifies bundled functionality into four buckets:

- **Tools**: CLI / hook utilities that do not require `CREATE EXTENSION`
  - Examples: pgbackrest, wal2json, pg_safeupdate
  - Ship an executable (manifest `binaryPath`, e.g. `/usr/bin/pgbackrest`) or a library loaded via hooks or logical decoding (`soFileName`)

- **Builtins**: Core PostgreSQL contrib extensions
  - Examples: auto_explain, pg_stat_statements, pg_trgm, plpgsql, btree_gin, btree_gist
  - Shipped with PostgreSQL; require `CREATE EXTENSION` (except auto_explain module)

- **Extensions**: Additional catalog entries requiring `CREATE EXTENSION`
  - Installed in the PostgreSQL extension directory
  - Multiple extensions auto-created by default during cluster bootstrap (see `autoCreated` in `docs/.generated/docs-data.json`)
  - Remaining enabled entries are available on demand via `CREATE EXTENSION`
  - Some extensions are disabled by default (tracked in manifest with `disabledReason`)

- **Preloaded**: Modules/extensions loaded by default via `shared_preload_libraries`
  - List: `preloaded` in `docs/.generated/docs-data.json`; the resulting default setting is shown under Extension Matrix below

## Extension Matrix

The tables below are generated from `extensions.manifest.json`. Columns indicate default enablement and whether `shared_preload_libraries` is required.

- Default `shared_preload_libraries` comes from the manifest; see [the generated image contents](../docker/postgres/IMAGE-CONTENTS.txt).
  Override with `POSTGRES_SHARED_PRELOAD_LIBRARIES` if you need a different set; it replaces the whole list.

<!-- extensions-table:start -->

### ai

| Extension                                                                   | Version                                                                | Enabled by Default | Shared Preload | Documentation                                             | Notes                                                                  |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------ | -------------- | --------------------------------------------------------- | ---------------------------------------------------------------------- |
| [`vector (pgvector)`](https://github.com/pgvector/pgvector)                 | [v1.0.0](https://github.com/pgvector/pgvector/releases/tag/v1.0.0)     | Yes                | No             | [Docs](https://github.com/pgvector/pgvector#readme)       | Vector similarity search with IVF/HNSW indexes and distance operators. |
| [`vectorscale (pgvectorscale)`](https://github.com/timescale/pgvectorscale) | [0.9.1](https://github.com/timescale/pgvectorscale/releases/tag/0.9.1) | Yes                | No             | [Docs](https://github.com/timescale/pgvectorscale#readme) | DiskANN-inspired ANN index and quantization for pgvector embeddings.   |

### analytics

| Extension                                                             | Version                                                                 | Enabled by Default | Shared Preload | Documentation                                              | Notes                                         |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------- | ------------------ | -------------- | ---------------------------------------------------------- | --------------------------------------------- |
| [`hll (postgresql-hll)`](https://github.com/citusdata/postgresql-hll) | [v2.21](https://github.com/citusdata/postgresql-hll/releases/tag/v2.21) | No                 | No             | [Docs](https://github.com/citusdata/postgresql-hll#readme) | HyperLogLog probabilistic counting data type. |

### cdc

| Extension                                         | Version                                                                       | Enabled by Default | Shared Preload | Documentation                                      | Notes                                                       |
| ------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------ | -------------- | -------------------------------------------------- | ----------------------------------------------------------- |
| [`wal2json`](https://github.com/eulerto/wal2json) | [wal2json_2_7](https://github.com/eulerto/wal2json/releases/tag/wal2json_2_7) | No                 | No             | [Docs](https://github.com/eulerto/wal2json#readme) | Logical decoding output plugin streaming JSON data for CDC. |

### gis

| Extension                                             | Version                                                              | Enabled by Default | Shared Preload | Documentation                             | Notes                                                                                                                                                                                                                        |
| ----------------------------------------------------- | -------------------------------------------------------------------- | ------------------ | -------------- | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`pgrouting`](https://github.com/pgRouting/pgrouting) | [v4.0.3](https://github.com/pgRouting/pgrouting/releases/tag/v4.0.3) | No                 | No             | [Docs](https://docs.pgrouting.org)        | **Not in the image.** Disabled to reduce build time and image size. Depends on PostGIS which is also disabled. Enable when routing functionality is needed. Routing algorithms (Dijkstra, A*, TSP) on top of PostGIS graphs. |
| [`postgis`](https://github.com/postgis/postgis)       | [3.7.0](https://github.com/postgis/postgis/releases/tag/3.7.0)       | No                 | No             | [Docs](https://postgis.net/documentation) | **Not in the image.** Disabled to reduce build time and image size. GIS functionality not currently required. Enable when spatial data support is needed. Spatial types, functions, raster, and topology for PostgreSQL.     |

### integration

| Extension                                                              | Version                                                             | Enabled by Default | Shared Preload | Documentation                                                                  | Notes                                                                                                                                                                                       |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------- | ------------------ | -------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`http (pgsql-http)`](https://github.com/pramsey/pgsql-http)           | [v1.7.2](https://github.com/pramsey/pgsql-http/releases/tag/v1.7.2) | No                 | No             | [Docs](https://github.com/pramsey/pgsql-http#readme)                           | Synchronous HTTP client for PostgreSQL built on libcurl.                                                                                                                                    |
| [`pg_net`](https://github.com/supabase/pg_net)                         | [v0.20.5](https://github.com/supabase/pg_net/releases/tag/v0.20.5)  | Yes                | Yes            | [Docs](https://supabase.github.io/pg_net/)                                     | Async HTTP/HTTPS requests from PostgreSQL for webhooks and API calls.                                                                                                                       |
| [`wrappers (supabase-wrappers)`](https://github.com/supabase/wrappers) | [v0.6.4](https://github.com/supabase/wrappers/releases/tag/v0.6.4)  | No                 | No             | [Docs](https://supabase.com/docs/guides/database/extensions/wrappers/overview) | **Not in the image.** No foreign data wrapper is chosen (WRAPPERS_FDWS is empty): without one the extension offers nothing to query. Rust FDW framework powering Supabase foreign wrappers. |

### maintenance

| Extension                                               | Version                                                                | Enabled by Default | Shared Preload | Documentation                                          | Notes                                                              |
| ------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------ | -------------- | ------------------------------------------------------ | ------------------------------------------------------------------ |
| [`pg_partman`](https://github.com/pgpartman/pg_partman) | [v5.5.1](https://github.com/pgpartman/pg_partman/releases/tag/v5.5.1)  | No                 | Yes            | [Docs](https://github.com/pgpartman/pg_partman#readme) | Declarative partition maintenance with optional background worker. |
| [`pg_repack`](https://github.com/reorg/pg_repack)       | [ver_1.5.3](https://github.com/reorg/pg_repack/releases/tag/ver_1.5.3) | No                 | No             | [Docs](https://reorg.github.io/pg_repack)              | Online table/index reorganization without long locks.              |

### observability

| Extension                                                       | Version                                                                | Enabled by Default | Shared Preload | Documentation                                    | Notes                                                       |
| --------------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------ | -------------- | ------------------------------------------------ | ----------------------------------------------------------- |
| [`pg_stat_monitor`](https://github.com/percona/pg_stat_monitor) | [2.4.1](https://github.com/percona/pg_stat_monitor/releases/tag/2.4.1) | Yes                | Yes            | [Docs](https://docs.percona.com/pg-stat-monitor) | Enhanced query performance telemetry with bucketed metrics. |

### operations

| Extension                                                | Version                                                                                | Enabled by Default | Shared Preload | Documentation                                       | Notes                                                |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------ | -------------- | --------------------------------------------------- | ---------------------------------------------------- |
| [`pg_cron`](https://github.com/citusdata/pg_cron)        | [v1.6.8](https://github.com/citusdata/pg_cron/releases/tag/v1.6.8)                     | Yes                | Yes            | [Docs](https://github.com/citusdata/pg_cron#readme) | Lightweight cron-based job runner inside PostgreSQL. |
| [`pgbackrest`](https://github.com/pgbackrest/pgbackrest) | [release/2.60.2](https://github.com/pgbackrest/pgbackrest/releases/tag/release/2.60.2) | No                 | No             | [Docs](https://pgbackrest.org/user-guide.html)      | Parallel, incremental backup and restore CLI.        |

### performance

| Extension                                                    | Version                                                                 | Enabled by Default | Shared Preload | Documentation                                                              | Notes                                                               |
| ------------------------------------------------------------ | ----------------------------------------------------------------------- | ------------------ | -------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| [`hypopg`](https://github.com/HypoPG/hypopg)                 | [1.4.6](https://github.com/HypoPG/hypopg/releases/tag/1.4.6)            | No                 | No             | [Docs](https://hypopg.readthedocs.io)                                      | Simulate hypothetical indexes for planner what-if analysis.         |
| [`index_advisor`](https://github.com/supabase/index_advisor) | [v0.2.1](https://github.com/supabase/index_advisor/releases/tag/v0.2.1) | No                 | No             | [Docs](https://supabase.com/docs/guides/database/extensions/index_advisor) | Suggest indexes by pairing HypoPG simulations with cost heuristics. |

### quality

| Extension                                                 | Version                                                                | Enabled by Default | Shared Preload | Documentation                                         | Notes                                                |
| --------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------ | -------------- | ----------------------------------------------------- | ---------------------------------------------------- |
| [`plpgsql_check`](https://github.com/okbob/plpgsql_check) | [v2.12.1](https://github.com/okbob/plpgsql_check/releases/tag/v2.12.1) | No                 | No             | [Docs](https://github.com/okbob/plpgsql_check#readme) | Static analyzer for PL/pgSQL functions and triggers. |

### queueing

| Extension                                 | Version                                                          | Enabled by Default | Shared Preload | Documentation                                         | Notes                                                                                                                                                                                                                                 |
| ----------------------------------------- | ---------------------------------------------------------------- | ------------------ | -------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`pgmq`](https://github.com/pgmq/pgmq)    | [v1.13.2](https://github.com/tembo-io/pgmq/releases/tag/v1.13.2) | Yes                | No             | [Docs](https://github.com/pgmq/pgmq#readme)           | Lightweight message queue for Postgres leveraging LISTEN/NOTIFY.                                                                                                                                                                      |
| [`pgq (PgQ)`](https://github.com/pgq/pgq) | [v3.5.3](https://github.com/pgq/pgq/releases/tag/v3.5.3)         | No                 | No             | [Docs](https://wiki.postgresql.org/wiki/PGQ_Tutorial) | **Not in the image.** Disabled by default to reduce image size and build time (~2-3 minutes). Enable if queue functionality needed. Generic high-performance lockless queue with simple SQL function API (supports PostgreSQL 10-18). |

### safety

| Extension                                                       | Version                                                                   | Enabled by Default | Shared Preload | Documentation                                              | Notes                                                                |
| --------------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------ | -------------- | ---------------------------------------------------------- | -------------------------------------------------------------------- |
| [`pg_plan_filter`](https://github.com/pgexperts/pg_plan_filter) | [v1.0.0](https://github.com/pgexperts/pg_plan_filter/releases/tag/v1.0.0) | No                 | Yes            | [Docs](https://github.com/pgexperts/pg_plan_filter#readme) | Block high-cost plans or disallowed operations using planner hooks.  |
| [`pg_safeupdate`](https://github.com/eradman/pg-safeupdate)     | [1.7](https://github.com/eradman/pg-safeupdate/releases/tag/1.7)          | Yes                | Yes            | [Docs](https://github.com/eradman/pg-safeupdate#readme)    | Guards UPDATE/DELETE without WHERE clause or LIMIT.                  |
| [`supautils`](https://github.com/supabase/supautils)            | [v4.0.1](https://github.com/supabase/supautils/releases/tag/v4.0.1)       | No                 | Yes            | [Docs](https://github.com/supabase/supautils#readme)       | Shared superuser guards and hooks for managed Postgres environments. |

### search

| Extension                                          | Version                                                                                        | Enabled by Default | Shared Preload | Documentation                                     | Notes                                                           |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------ | -------------- | ------------------------------------------------- | --------------------------------------------------------------- |
| [`pgroonga`](https://github.com/pgroonga/pgroonga) | [4.1.1](https://github.com/pgroonga/pgroonga/releases/tag/4.1.1)                               | No                 | No             | [Docs](https://pgroonga.github.io)                | Full-text search powered by Groonga for multilingual workloads. |
| [`rum`](https://github.com/postgrespro/rum)        | [c341a57a](https://github.com/postgrespro/rum/commit/c341a57a188fc2d6a6c44c55fc03fd0f3e43373b) | No                 | No             | [Docs](https://github.com/postgrespro/rum#readme) | RUM GiST access method for ranked full-text search.             |

### security

| Extension                                                            | Version                                                               | Enabled by Default | Shared Preload | Documentation                                           | Notes                                                                |
| -------------------------------------------------------------------- | --------------------------------------------------------------------- | ------------------ | -------------- | ------------------------------------------------------- | -------------------------------------------------------------------- |
| [`pgaudit`](https://github.com/pgaudit/pgaudit)                      | [19.0](https://github.com/pgaudit/pgaudit/releases/tag/19.0)          | Yes                | Yes            | [Docs](https://www.pgaudit.org)                         | Detailed auditing for DDL/DML activity with class-level granularity. |
| [`pgsodium`](https://github.com/michelp/pgsodium)                    | [v3.1.11](https://github.com/michelp/pgsodium/releases/tag/v3.1.11)   | Yes                | Yes            | [Docs](https://michelp.github.io/pgsodium)              | Modern cryptography and envelope encryption with libsodium.          |
| [`set_user (pgaudit_set_user)`](https://github.com/pgaudit/set_user) | [REL4_3_0](https://github.com/pgaudit/set_user/releases/tag/REL4_3_0) | No                 | Yes            | [Docs](https://github.com/pgaudit/set_user#readme)      | Audited SET ROLE helper complementing pgaudit.                       |
| [`supabase_vault (vault)`](https://github.com/supabase/vault)        | [v0.3.2](https://github.com/supabase/vault/releases/tag/v0.3.2)       | Yes                | Yes            | [Docs](https://supabase.com/docs/guides/database/vault) | Supabase secret store for encrypted application credentials.         |

### timeseries

| Extension                                                                 | Version                                                                        | Enabled by Default | Shared Preload | Documentation                                                           | Notes                                                                                                                 |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------ | -------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| [`timescaledb`](https://github.com/timescale/timescaledb)                 | [2.32.3](https://github.com/timescale/timescaledb/releases/tag/2.32.3)         | Yes                | Yes            | [Docs](https://docs.timescale.com/)                                     | Hypertables, compression, and continuous aggregates for time-series workloads. Full version, Timescale License (TSL). |
| [`timescaledb_toolkit`](https://github.com/timescale/timescaledb-toolkit) | [1.30.0](https://github.com/timescale/timescaledb-toolkit/releases/tag/1.30.0) | No                 | No             | [Docs](https://github.com/timescale/timescaledb-toolkit/tree/main/docs) | Analytical hyperfunctions and sketches extending TimescaleDB.                                                         |

### utilities

| Extension                                              | Version                                                                                            | Enabled by Default | Shared Preload | Documentation                                         | Notes                                                          |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------- | ------------------ | -------------- | ----------------------------------------------------- | -------------------------------------------------------------- |
| [`pg_hashids`](https://github.com/iCyberon/pg_hashids) | [8c404dd8](https://github.com/iCyberon/pg_hashids/commit/8c404dd86408f3a987a3ff6825ac7e42bd618b98) | No                 | No             | [Docs](https://github.com/iCyberon/pg_hashids#readme) | Encode integers into short hashids for obfuscated identifiers. |

### validation

| Extension                                                    | Version                                                                 | Enabled by Default | Shared Preload | Documentation                                                              | Notes                                                        |
| ------------------------------------------------------------ | ----------------------------------------------------------------------- | ------------------ | -------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------ |
| [`pg_jsonschema`](https://github.com/supabase/pg_jsonschema) | [v0.3.4](https://github.com/supabase/pg_jsonschema/releases/tag/v0.3.4) | No                 | No             | [Docs](https://supabase.com/docs/guides/database/extensions/pg_jsonschema) | JSON Schema validation for JSONB documents on INSERT/UPDATE. |

### workflow

| Extension                                        | Version                                                                          | Enabled by Default | Shared Preload | Documentation              | Notes                                                                     |
| ------------------------------------------------ | -------------------------------------------------------------------------------- | ------------------ | -------------- | -------------------------- | ------------------------------------------------------------------------- |
| [`pgflow`](https://github.com/pgflow-dev/pgflow) | [pgflow@0.18.0](https://github.com/pgflow-dev/pgflow/releases/tag/pgflow@0.18.0) | Yes                | No             | [Docs](https://pgflow.dev) | DAG-based workflow orchestration engine with step-by-step task execution. |

<!-- extensions-table:end -->

> **Tip:** The Markdown table is auto-generated. After modifying the manifest, run `bun run generate` to refresh this section.

## Runtime Defaults

- Extensions auto-created during cluster bootstrap: the `v_expected_exts` array in `docker/postgres/docker-entrypoint-initdb.d/01-extensions.sql`, plus `pg_cron` (created by `01b-pg_cron.sh` in `cron.database_name`).
  - Note: `auto_explain` is a preload-only module (not an extension) and does NOT require CREATE EXTENSION.
- Optional extensions can be preloaded: `supautils`, `pg_partman_bgw` (background worker), `set_user`, `plan_filter` (pg_plan_filter's library name).
- Everything else is installed but disabled. Enable on demand with `CREATE EXTENSION ...` once `shared_preload_libraries` includes the required module (if needed).

## Installation Notes by Category

- **AI / Vector** – `vector` (pgvector) ships enabled; `vectorscale` (pgvectorscale) depends on `vector`; both are auto-created during cluster bootstrap.
- **Time-series** – `timescaledb` is preloaded by default for optimal time-series performance; auto-created during cluster bootstrap. `timescaledb_toolkit` should be created after TimescaleDB and does not require preload.
- **Distributed** – Citus is not shipped (see Compatibility Exceptions).
- **Security** – `pgaudit` and `pgsodium` run by default (preloaded). `supautils` is installed but not preloaded by default (can be enabled via `POSTGRES_SHARED_PRELOAD_LIBRARIES`). `vault` (supabase_vault) is preloaded and auto-created by default; it reads its key only when preloaded itself, so keep `supabase_vault` in any custom `POSTGRES_SHARED_PRELOAD_LIBRARIES`.
- **Operations** – `pgbackrest` binary lives in `/usr/bin/pgbackrest`; configure repositories via environment or volume mounts. `pg_repack` inside the container works as shipped; from another machine run it as `PGOPTIONS="-c safeupdate.enabled=off" pg_repack -h <host> ...`, because the preloaded safeupdate rejects pg_repack's own `DELETE` without `WHERE`.
- **Partitioning** – `CREATE SCHEMA partman; CREATE EXTENSION pg_partman SCHEMA partman` (POSTGRES_DB has it already); call its functions as `partman.create_parent(…)`. For the optional background worker, add `pg_partman_bgw` to `POSTGRES_SHARED_PRELOAD_LIBRARIES` and set `pg_partman_bgw.dbname`, `pg_partman_bgw.interval` and `pg_partman_bgw.role`; the role defaults to `partman_maintainer`, which must exist.

## HTTP Extensions Comparison: pg_net vs pgsql-http

Both extensions enable HTTP requests from PostgreSQL but serve different use cases:

| Aspect          | **pg_net**                            | **pgsql-http**                      |
| --------------- | ------------------------------------- | ----------------------------------- |
| **Execution**   | Asynchronous (background worker)      | Synchronous (blocking)              |
| **Transaction** | Fires AFTER commit                    | Executes DURING transaction         |
| **Methods**     | GET, POST (JSON only), DELETE         | GET, POST, PUT, PATCH, DELETE, HEAD |
| **Preload**     | Required (`shared_preload_libraries`) | Not required                        |
| **Response**    | Poll `net._http_response` table       | Immediate return                    |
| **Durability**  | Unlogged tables (crash risk)          | ACID-compliant                      |
| **Config**      | GUC only (batch_size, ttl)            | Per-session cURL options            |

### When to Use Each

**Use pg_net for:**

- Fire-and-forget webhooks
- Event notifications after successful commits
- High-throughput async integrations
- Cases where you don't need the response in the transaction

```sql
-- Webhook fires only if transaction commits
BEGIN;
  INSERT INTO orders (customer_id, total) VALUES (123, 99.99);
  SELECT net.http_post(
    'https://webhook.example.com/order-created',
    '{"order_id": 456}'::jsonb
  );
COMMIT;  -- Request sent NOW
```

**Use pgsql-http for:**

- API calls requiring response data in transaction
- Conditional logic based on HTTP result
- PUT/PATCH/HEAD methods
- Non-JSON POST bodies
- Fine-grained cURL control (timeouts, SSL, auth)

```sql
-- Response available immediately for conditional logic
SELECT CASE
  WHEN (http_get('https://api.example.com/inventory/123')).status = 200
  THEN 'In stock'
  ELSE 'Unavailable'
END;
```

### Configuration Examples

**pg_net** (postgresql.conf):

```
pg_net.batch_size = 200      # Requests per worker iteration
pg_net.ttl = '6 hours'       # Response retention
pg_net.database_name = 'mydb'
```

**pgsql-http** (session):

```sql
SELECT http_set_curlopt('CURLOPT_TIMEOUT', '30');
SELECT http_set_curlopt('CURLOPT_USERPWD', 'user:pass');
SELECT http_set_curlopt('CURLOPT_SSL_VERIFYPEER', '1');
```

## Compatibility Exceptions

- **Citus** – not in the manifest: it failed to build against PostgreSQL 18. Check that upstream supports the current major before adding it.

## Enabling and Disabling Extensions

The aza-pg image uses a manifest-driven system that allows you to build custom images with only the extensions you need. This reduces build time and image size. The table above marks the disabled entries with their reasons. To enable `postgis` or `pgrouting`, which needs it, also give the entry a `nix` field: the Nix image has never built them.

### How to Disable an Extension

1. **Edit the manifest:** Open `scripts/extensions/manifest-data.ts` and locate the extension entry.

2. **Set enabled to false:** Add `enabled: false` and a `disabledReason`:

   ```typescript
   {
     name: "pgq",
     kind: "extension",
     category: "queueing",
     enabled: false,  // Disable at build-time
     disabledReason: "Using pgmq instead - more features, same performance",
     // ... rest of entry
   }
   ```

3. **Regenerate artifacts:**

   ```bash
   bun run generate
   ```

4. **Build the image:** Build your custom image:
   ```bash
   bun run build
   ```

### Manifest Fields

- **`enabled`** (build-time): Controls whether extension is compiled and bundled into the image. Default: `true`.
- **`disabledReason`**: Why the entry is off and what would let it back on. Required when `enabled: false` (`validate-manifest.ts` fails without it).
- **`runtime.defaultEnable`** (runtime): Separate field controlling whether `CREATE EXTENSION` runs automatically in `01-extensions.sql`. Default: `false`.

### Disabling a Default Preload

Disabling an entry that is preloaded by default also drops it from the default `shared_preload_libraries` when `bun run generate` runs (the pre-commit hook does it too); `validate-manifest.ts` only checks that the generated default matches the manifest. Databases that already created the extension can no longer load it.

Disabling an entry that an enabled one depends on (e.g. `hypopg`, which `index_advisor` needs) fails `bun run validate` and names both.

## How an Extension Is Built

Every entry builds from its upstream source at the manifest's commit. Its `nix` field (documented on `ManifestEntry` in `scripts/extensions/manifest-data.ts`) either reuses a nixpkgs recipe with that source swapped in, or names the libraries a generic `build.type` build links; `build.patches` apply on top.
