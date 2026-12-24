# Upgrading aza-pg

Guide for upgrading PostgreSQL major versions, extensions, and handling breaking changes.

## Table of Contents

- [PostgreSQL Major Version Upgrades](#postgresql-major-version-upgrades)
- [Updating the Image (Same PostgreSQL Major)](#updating-the-image-same-postgresql-major)
- [Extension Updates](#extension-updates)
- [Breaking Changes](#breaking-changes)
- [Rollback Procedures](#rollback-procedures)

Use published image digests. Source changes belong in [version management](VERSION-MANAGEMENT.md). A tag or a successful fresh start does not demonstrate upgrade support.

## PostgreSQL Major Version Upgrades

### Prerequisites

1. **Full backup** of all databases, plus a private copy of the pgsodium root key (`$PGDATA/pgsodium_root.key`, or the file `PGSODIUM_KEY_FILE` names): a dump does not carry it, and Vault secrets restored from one decrypt only under it ([PGSODIUM-SETUP.md](PGSODIUM-SETUP.md))
2. Restore to a separate volume. Verify roles, data, Vault decryption and application queries before relying on the backup.
3. Check release notes for the exact source and target, required intermediate releases and [extension compatibility](VERSION-MANAGEMENT.md#major-postgresql-compatibility). Rehearse on an isolated copy with the same mount layout. Record disk usage and downtime.
4. Save the original image digest, Compose configuration and volume mapping. Stop application writes and background writers, take a final recoverable backup and stop replicas before changing the primary.

### Upgrade the primary

For a release that explicitly supports automatic upgrade from your source major, set `POSTGRES_IMAGE` to the target digest. Keep the existing volume and confirm the resolved mounts before starting. Keep clients fenced until verification.

```bash
docker compose pull postgres && docker compose up -d --no-deps postgres
docker compose logs -f postgres   # [MAJOR-UPGRADE] and [AUTO-CONFIG] lines report each step
```

The entrypoint looks for the previous cluster beside an empty target data directory. It obtains the server of the last release of your current major, brings the cluster up to that release (whichever release of that major made it), then runs `pg_upgrade` before admitting clients. To roll back, start that release, which the log names: an older one no longer fits the cluster.

- Check the logged transfer mode. The script prefers `--clone` on filesystems supporting reflinks, then `--link` on the same filesystem, otherwise `--copy`. Allow space for a full copy when needed.
- Check carried files such as `pg_hba.conf`, `ALTER SYSTEM` settings, the pgsodium root key and TLS files. Verify external mounts separately.
- Its first-start migration then updates every extension, analyses statistics `pg_upgrade` does not carry, and runs `pgbackrest stanza-upgrade` for each configured stanza. The repository must be reachable. Unmeasured: the stanza's next backup is expected to be a full one.
- If startup fails, keep the logs and both directories. Follow [rollback procedures](#rollback-procedures) before starting either image.

The container stops instead of upgrading, naming the reason, for a **replica** (upgrade the primary, then re-clone the replica from it) and on an image that does not carry the upgrade, for a cluster of a major other than the one the image upgrades from, and beside a cluster of a newer major (run the image that made it; this image only serves its own PGDATA beside one, as a rollback from that upgrade).

#### PostgreSQL 18 to 19

The upgrade stops, leaving the cluster on 18, when a role or database sets `standard_conforming_strings=off`. PostgreSQL 19 reads every string literal as standard, so SQL relying on backslash escapes changes meaning. Adapt it (`E'...'` literals), then `ALTER ROLE … RESET` or `ALTER DATABASE … RESET` the setting. `\drds` lists them. Do this on the 18 release the error names, then start the 19 image again.

A function that sets `standard_conforming_strings=off` or `escape_string_warning` fails inside `pg_upgrade`, which rolls back. Find such functions in each database, then `ALTER FUNCTION … RESET` the setting:

```sql
SELECT oid::regprocedure, proconfig FROM pg_proc
WHERE proconfig::text ~* 'escape_string_warning=|standard_conforming_strings=off';
```

`io_workers` and `escape_string_warning` set by `ALTER SYSTEM`, in `postgresql.conf`, or on a role or database are switched off for you. Remove `io_workers` from the container's own arguments: PostgreSQL 19 sizes that pool itself, between `io_min_workers` and `io_max_workers`.

### Logical migration

If the release lacks an automatic path, restore a tested logical export into a **separate empty volume**. Preserve the source. Restore roles and all databases, account for extension-specific restore procedures and supply the original [pgsodium key](PGSODIUM-SETUP.md) before first startup. A single database dump cannot restore the entire cluster.

### Verify before reopening traffic

Check the running server version, installed extensions in each database, critical queries, operator settings, scheduled jobs and Vault decryption. Re-clone physical replicas from the upgraded primary and verify streaming and replay. Confirm backups work on the new major before retiring the previous recovery path.

## Updating the Image (Same PostgreSQL Major)

A newer image starts on your existing data volume and brings the extensions inside existing databases up to its versions itself ([Extension Updates](#extension-updates)). The `Breaking` and `Security` entries of every release you skip over in [CHANGELOG.md](../CHANGELOG.md) name the steps that release needs, some of them before the switch; do those first.

1. Back up the databases and the pgsodium root key (see [Prerequisites](#prerequisites)): `pg_dump` does not include the key.
2. Start the new container. Before it accepts connections, it updates every extension created in each database to the version the image ships (see [Extension Updates](#extension-updates)); if one cannot be updated, the server does not start and the log names the database and the step to take.

   **When the image changes glibc, that first start also rebuilds indexes, which can take a while.** A glibc version can change how libc collations such as `en_US.utf8` (the default of every cluster created before the builtin collation) sort, which leaves text indexes built under the old one silently missing rows. Between glibc versions measured to sort `en_US.utf8` the same (Debian's 2.41 and the Nix image's 2.44 are), the entrypoint only records the new version. For any other change it rebuilds, in each database, every index that orders or filters by such a collation, then records the new version. Clients cannot connect until it is done; the log names each database and its rebuilt index count. Time it on a copy of a large database before upgrading production. Two things cannot be rebuilt and stop the container, which names them: range partitioning on such a text column (rows may now belong in another partition: move them, e.g. detach the partitions and re-insert their rows), and a `CHECK` that compares text with `<`, `<=`, `>` or `>=` (rows may now fail it: fix them, then drop and re-add the constraint). Then start the container again.

3. pgflow keeps its schema version until you run `docker exec <container> pgflow-upgrade` (see [PGFLOW.md](PGFLOW.md)).
4. If the log warns that pgsodium uses the published key, rotate it: [PGSODIUM-SETUP.md](PGSODIUM-SETUP.md#rotating-the-published-key).

## Extension Updates

For source pins see [version management](VERSION-MANAGEMENT.md). For a running database follow [same-major deployment](#updating-the-image-same-postgresql-major) and check the installed versions in each database.

```sql
SELECT extname, extversion FROM pg_extension ORDER BY extname;
```

### Major Extension Updates (Breaking Changes)

The first start on a new image runs `ALTER EXTENSION … UPDATE` for every extension created in each database whose version the image changed, before clients connect; extensions nobody created are left alone. An extension upstream ships without an update path is dropped and recreated in the same schema, unless it owns tables (then the container stops and names the export, recreate and restore steps) or other objects depend on it (PostgreSQL's error names them). An extension the new image no longer ships is dropped when its own tables hold no rows; if they hold rows, the container stops and names the table to export first. If any update fails, the server does not start and the log names the database and the error; fix the cause and start again, since every step is retried. Read the CHANGELOG before upgrading: an upstream release can still need action before its update can run.

## Breaking Changes

### Config File Changes

If `postgresql.conf` format changes between versions:

1. Compare old vs new default configs
2. Merge custom settings carefully
3. Test with `postgres --config-file=/path/to/test.conf -C <param>` to validate

### Removed/Renamed Parameters

PostgreSQL sometimes removes deprecated settings:

```bash
# Check for deprecated settings
docker compose exec postgres postgres -C <parameter-name>

# If error: "unrecognized configuration parameter"
# Remove from postgresql.conf
```

## Rollback Procedures

Stop writes, preserve both clusters and record the transfer mode and whether the target server started. Elapsed time cannot determine whether the old cluster is safe.

- **Link mode:** after the new server starts, shared files can have changed even before clients connect. Never restart the old cluster. Restore the verified backup to a separate volume using the original digest and key. Before first target startup, reuse the old directory only after confirming the upgrade script restored it. See [PostgreSQL recovery rules](https://www.postgresql.org/docs/18/pgupgrade.html) (read 2026-12-12).
- **Clone or copy:** an intact old cluster can be started with the original image and its original data path after stopping the target. It lacks later writes. If either side accepted writes, reconcile them before switching traffic. Never remove a directory to bypass a divergence warning.
- **Unknown state or incompatible in-place extension changes:** recover on a separate volume from the verified backup. Confirm data, keys and application behavior before switching over.

## Troubleshooting

### Extension Load Failures

```sql
-- Check extension files exist
SELECT * FROM pg_available_extensions WHERE name = 'vector';

-- Check shared_preload_libraries
SHOW shared_preload_libraries;

-- A preload change requires a restart. Check for pending changes.
SELECT name FROM pg_settings WHERE pending_restart;
```

### Replication Issues After Upgrade

```sql
-- Check replication status
SELECT * FROM pg_stat_replication;

-- If replica lagging, verify versions match
SELECT version();  -- Run on both primary and replica
```

### Performance Regression

Compare affected query plans and table statistics before choosing maintenance. Refresh stale statistics in the affected database. Table size alone does not establish bloat.

## Resources

- [PostgreSQL Upgrade Documentation](https://www.postgresql.org/docs/current/upgrading.html)
- [pg_upgrade Documentation](https://www.postgresql.org/docs/current/pgupgrade.html)
- [PostgreSQL version support](https://www.postgresql.org/support/versioning/)
