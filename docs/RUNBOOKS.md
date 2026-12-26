# Runbooks

Commands use the container names of the VPS deployments in `deployments/` (`postgres`, `pgbouncer`) and their database, `main`. On a `stacks/` deployment use the stack's names (`aza-pg-postgres-primary`, `aza-pg-pgbouncer-primary`, `aza-pg-replica-postgres-replica`, `aza-pg-postgres-single`). In Coolify's Terminal tab of a service, leave out the `docker exec <container>` part; commands for the host or for a stopped service need SSH.

## Backup and restore

Use the [method this deployment is set up with](ARCHITECTURE.md#backup-strategy). The VPS examples schedule no backups themselves.

- Logical dump and restore: [OPERATIONS.md](OPERATIONS.md#database-backup). Keep [the pgsodium root key](PGSODIUM-SETUP.md#the-root-key) separately; no dump contains it.
- Physical backup, point-in-time restore: [BACKUP-PGBACKREST.md](BACKUP-PGBACKREST.md). Check the volume name and keep the original data before overwriting any.

### Backup verification

Restore into a new, isolated database (dump) or a separate container and volume (physical backup), with the keys it needs. Check that the application reads its data, secrets decrypt, permissions and referenced objects are there, and the latest write you expect is present. Record missing writes and the time taken. A successful connection, table sizes or row counts alone cannot show what survived. Then remove only the target you created.

## Failover

For [two servers](../deployments/phase2-dual-vps/README.md) or the replica stack. Replication is asynchronous: writes the primary acknowledged but had not sent are lost, and the last lag you saw does not bound how many.

### The primary failed

```bash
# 1. Make sure the old primary cannot accept writes and cannot restart. Not answering is no proof: it may only be
#    cut off from you. If it could still write, stop here.

# 2. On the replica: still a standby ('t'), and how far it got
docker exec postgres psql -U postgres -c \
  "SELECT pg_is_in_recovery(), pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn()"

# 3. Promote. On the replica stack: bun scripts/tools/promote-replica.ts
docker exec postgres pg_ctl promote

# 4. Now a primary ('f'), and with Keepalived this host holds the virtual IP
docker exec postgres psql -U postgres -c "SELECT pg_is_in_recovery()"
ip addr show eth0 | grep 10.0.0.100
```

5. Check a real client write through the address clients use. Without Keepalived, point clients at the new primary first.
6. Compare acknowledged writes with what survived, and record any gap.
7. [Rebuild the old primary](#rebuild-the-old-primary-as-a-replica) before it starts again.

### Planned switch

```bash
# 1. Pause application writes, then wait until the standby has replayed everything: lag_bytes 0
docker exec postgres psql -U postgres -c \
  "SELECT application_name, pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn) AS lag_bytes FROM pg_stat_replication"

# 2. On the primary. Keepalived then releases the virtual IP
docker stop postgres

# 3. On the replica
docker exec postgres pg_ctl promote
docker exec postgres psql -U postgres -c "SELECT pg_is_in_recovery()"   # f
```

Check a client write, do the maintenance, then rebuild the old primary as a replica.

### Rebuild the old primary as a replica

Save any writes only it has, and keep its old volume until the new replica works. Then copy the new primary into an **empty** volume:

```bash
cd /opt/aza-pg-stack && docker compose down
echo POSTGRES_ROLE=replica >> .env   # else the health check reports a standby as broken

# Use a new volume name, and mount that same volume in docker-compose.yml.
# -R writes standby.signal and primary_conninfo.
docker run --rm \
  -v NEW_EMPTY_VOLUME:/var/lib/postgresql \
  -e PGHOST=NEW_PRIMARY_PRIVATE_IP -e PGUSER=replicator -e PGPASSWORD='REPLICATION_PASSWORD' \
  ghcr.io/fluxo-kt/aza-pg:19 \
  bash -c 'pg_basebackup -D "$PGDATA" -R -v -P'

docker compose up -d
docker exec postgres psql -U postgres -c "SELECT status, sender_host FROM pg_stat_wal_receiver"   # streaming
```

Use the image your `.env` names for the copy. The new primary's `pg_hba.conf` must admit `replicator` from this server. Keepalived needs no change: a standby cannot hold the virtual IP.

## Slow queries

```bash
docker exec -i postgres psql -U postgres -d main <<'EOF'
-- Where the time goes
SELECT calls, round(total_exec_time) AS total_ms, round(mean_exec_time::numeric, 1) AS mean_ms, left(query, 100) AS query
FROM pg_stat_statements ORDER BY total_exec_time DESC LIMIT 10;

-- Running now
SELECT pid, now() - query_start AS running, state, wait_event_type, left(query, 100) AS query
FROM pg_stat_activity WHERE state <> 'idle' AND pid <> pg_backend_pid() ORDER BY running DESC NULLS LAST;

-- Large tables read without an index
SELECT schemaname, relname, seq_scan, seq_tup_read, idx_scan
FROM pg_stat_user_tables WHERE seq_scan > 0 ORDER BY seq_tup_read DESC LIMIT 10;

-- Dead rows waiting for vacuum
SELECT schemaname, relname, n_dead_tup, n_live_tup, last_autovacuum
FROM pg_stat_user_tables WHERE n_dead_tup > 1000 ORDER BY n_dead_tup DESC LIMIT 10;
EOF

# Plans of slow statements, logged by auto_explain
docker logs postgres --since 1h 2>&1 | grep "duration:"
```

- Index suggestions: `CREATE EXTENSION IF NOT EXISTS index_advisor CASCADE;` then `SELECT * FROM index_advisor('SELECT … WHERE col = 1');`.
- Stop a query: `SELECT pg_cancel_backend(PID);`, or `pg_terminate_backend(PID)` to end its session.
- Bloated table: `VACUUM (ANALYZE) name;`. `VACUUM FULL` blocks every read and write of the table and needs free space for a full copy; `pg_repack` rebuilds it without the long lock.

### Clients wait for a pooled connection

`docker exec pgbouncer psql -h localhost -p 6432 -U postgres -d pgbouncer -c "SHOW POOLS"` shows `cl_waiting` and `maxwait`. If they stay above 0, look for slow queries first. Otherwise raise `PGBOUNCER_DEFAULT_POOL_SIZE` in `.env` and run `docker compose up -d pgbouncer`: a plain restart keeps the old value.

## Replication lag

```bash
# On the replica: received but not yet replayed
docker exec postgres psql -U postgres -c \
  "SELECT pg_wal_lsn_diff(pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn()) AS replay_lag_bytes"
```

A large value means the replica replays too slowly: check its disk (`iostat -x 1`) and long queries on it. A small value while the primary's `pg_stat_replication` shows lag points to the network. If the replica log says a requested WAL segment has already been removed, rebuild it and raise `wal_keep_size` on the primary.

## PostgreSQL does not start

Read `docker logs postgres --tail 100`: the entrypoint names the cause and usually the fix. Do not delete or re-create the volume to get past an error.

## Disk full

```bash
df -h
docker exec -i postgres psql -U postgres <<'EOF'
SELECT datname, pg_size_pretty(pg_database_size(datname)) FROM pg_database ORDER BY pg_database_size(datname) DESC;
-- What keeps WAL: a failing archive_command or an inactive replication slot holds every segment
SELECT failed_count, last_failed_wal, last_failed_time FROM pg_stat_archiver;
SELECT slot_name, active, pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained
FROM pg_replication_slots;
EOF
```

- Fix the archive or drop the unused slot, then run `CHECKPOINT;` to recycle the segments no longer needed.
- Never delete files in `pg_wal`, and never make `archive_command` succeed without archiving: that leaves a hole in recovery. If the archive cannot catch up before the disk fills, pause writes or add space.
- Use plain `VACUUM`. `VACUUM FULL` needs free space first.

## Suspected break-in

```bash
# Who is connected, and failed logins
docker exec postgres psql -U postgres -c \
  "SELECT pid, usename, application_name, client_addr, backend_start, left(query, 80) AS query FROM pg_stat_activity WHERE client_addr IS NOT NULL ORDER BY backend_start DESC"
docker logs postgres --since 24h 2>&1 | grep "authentication failed"

# pgaudit lines exist only if pgaudit.log is set (the primary stack logs ddl, write and role)
docker logs postgres --since 24h 2>&1 | grep "AUDIT:"
```

1. Save the evidence before restarting anything: `docker logs postgres > postgres.log 2>&1`, and a dump.
2. Cut access: block the ports in the firewall. To block one address, put a reject line **first** in `pg_hba.conf`, because the first matching line wins:

   ```bash
   # The VPS deployments and a plain container. The stacks mount configs/pg_hba.conf read-only: edit it on the host.
   docker exec postgres bash -c 'sed -i "1i host all all ADDRESS/32 reject" "$PGDATA/pg_hba.conf"'
   docker exec postgres psql -U postgres -c "SELECT pg_reload_conf()"
   ```

3. End its sessions: `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE client_addr = 'ADDRESS';`.
4. Change every password that may have leaked, in PostgreSQL (`\password NAME` in psql keeps it out of the log) and in `.env`, then recreate the services that read it (`docker compose up -d`).

## Updates

- **Same PostgreSQL major:** [check that a backup restores](#backup-verification), then follow [the update guide](UPGRADING.md#updating-the-image-same-postgresql-major).
- **New major (18 to 19):** changing the image upgrades the data at the first start. It needs downtime, access to `ghcr.io` and new copies of the replicas. Rehearse it on a copy of the volume with [the major upgrade guide](UPGRADING.md#postgresql-major-version-upgrades).
- **Operating system:** after a reboot run `./scripts/health-check.sh`.

## Alerts

[`examples/prometheus/alerts.yml`](../examples/prometheus/alerts.yml) has rules for the stacks' exporters. In the VPS deployment, whose exporter runs other queries, the replication lag metric is `pg_replication_lag`; it also grows while the primary is idle.
