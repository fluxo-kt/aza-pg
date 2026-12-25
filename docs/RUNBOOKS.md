# aza-pg Operational Runbooks

Procedures for the VPS deployments in `deployments/` (phase1 single VPS, phase2 dual VPS), whose containers are named `postgres` and `pgbouncer`. On a `stacks/` deployment substitute the stack's container names (`aza-pg-postgres-primary`, `aza-pg-pgbouncer-primary`, `aza-pg-replica-postgres-replica`, `aza-pg-postgres-single` with the `.env.example` project names) and promote a stack replica with `bun scripts/tools/promote-replica.ts`.

## Daily Operations

### Morning Health Check (5 minutes)

```bash
cd /opt/aza-pg-stack
./scripts/health-check.sh | tee -a /var/log/aza-pg-health.log
```

Review output for any failures or warnings.

**Coolify Method:**

- Go to your Service → Logs tab to review recent container output
- Check Service → Status indicator for health status
- Use Terminal tab to run: `./scripts/health-check.sh`

---

## Backup & Restore

### Choose the recovery path

Use the [method configured for this deployment](ARCHITECTURE.md#backup-strategy). The single-server example does not schedule backups. A Postgresus dump cannot supply a pgBackRest full backup. Check each repository and its own restore chain before relying on it.

### Restore from Postgresus (Full Backup)

**When** Recover a logical dump retained by Postgresus. Check its timestamp and destination first.

```bash
# 1. Access Postgresus UI
http://VPS_IP:3002

# 2. Navigate to Backups tab

# 3. Select backup by timestamp

# 4. Click "Restore"

# 5. Choose target:
#    - Overwrite existing database (DESTRUCTIVE)
#    - Create new database (SAFE)

# 6. Check the restore result and errors.

# 7. Verify restore
docker exec postgres psql -U postgres -d RESTORED_DB -c "SELECT count(*) FROM your_critical_table;"
```

**Coolify Method:**

- Access Postgresus UI through Coolify's exposed port (Service → Domains/Ports)
- After restore, verify via Service → Terminal tab: `psql -U postgres -d RESTORED_DB -c "SELECT count(*) FROM your_critical_table;"`

### Restore from pgBackRest (Incremental)

**When:** Point-in-time recovery or restore from incremental backup

Use the [pgBackRest restore procedure](BACKUP-PGBACKREST.md#restore) with the selected repository, stanza and target volume. Verify the mount and preserve the original before overwriting any data. Run the restore in a one-off container with the target stopped. A stopped service has no Coolify terminal. Check the restored application data before routing writes.

### Manual Backup

For a full logical database dump, use [database backup](OPERATIONS.md#database-backup). Select the exact output file for any transfer. Preserve [the root key](PGSODIUM-SETUP.md#the-root-key) separately when required.

**Incremental via pgBackRest:**

```bash
# Runs inside the container (set up per BACKUP-PGBACKREST.md)
# Trigger manual incremental backup
docker exec postgres pgbackrest --stanza=main backup --type=incr

# Trigger a full backup for this repository.
docker exec postgres pgbackrest --stanza=main backup --type=full
```

**Coolify Method:**

- Go to postgres Service → Terminal tab
- Execute pgbackrest commands directly in the terminal

### Backup Verification

Use a fresh isolated database for a dump or an isolated cluster and volume for a physical backup. Restore the selected point with the required keys. Check application reads, decryption, permissions, object references and the latest expected write. Record missing writes and elapsed time. A successful connection, table sizes or row counts alone cannot show what survived. Remove only the disposable target you created.

---

## Failover Procedures (Phase 2)

### Unplanned Failover

**Scenario:** Primary VPS failed unexpectedly

**Detection:**

- Grafana alert: "PostgreSQL down"
- Monitoring shows no response from primary
- Application errors: connection refused

**Steps:**

```bash
# 1. Confirm independently that the old primary cannot accept writes or restart as a writer.
# A network failure alone cannot establish this. Stop here if the old primary could still write.

# 2. The VIP is down too: only a writable primary holds it, and the replica is still a standby
ping 10.0.0.100  # no answer until step 6

# 3. SSH to replica
ssh root@REPLICA_VPS_IP

# 4. Check replication status
docker exec postgres psql -U postgres -c "SELECT pg_is_in_recovery();"
# Should show 't' (true - still in standby)

# 5. Check last received WAL
docker exec postgres psql -U postgres -c \
    "SELECT pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn();"

# 6. Promote replica to primary
docker exec postgres pg_ctl promote

# 7. Verify promotion before routing writes.
docker exec postgres psql -U postgres -c "SELECT pg_is_in_recovery();"
# Should show 'f' (false - now primary)
ip addr show eth0 | grep 10.0.0.100

# 8. Test write capability
docker exec postgres psql -U postgres -d test_db -c \
    "INSERT INTO health_check (message) VALUES ('Failover at $(date)');"

# 9. Monitor Grafana
# - Check client writes and traffic against the pre-failure workload.
# - Connection count should normalize

# 10. Document incident
cat >> /var/log/failover.log <<EOF
Failover Event: $(date)
Primary: PRIMARY_VPS_IP (failed)
Replica promoted: REPLICA_VPS_IP
Duration: X minutes
Data loss: Compare acknowledged and recovered writes. Record any unknown interval.
Verified by: $(whoami)
EOF

# 11. Notify team
# Send Slack/email notification

# 12. Rebuild the old primary as a replica before rejoining it.
```

**Coolify Method:**

- Confirm the old primary cannot write or resume writes. Check the replica service is running.
- Go to replica postgres Service → Terminal tab
- Run replication status checks: `psql -U postgres -c "SELECT pg_is_in_recovery();"`
- Promote replica: `pg_ctl promote`
- Verify promotion and test write capability via Terminal tab
- Monitor via Grafana (accessible through Coolify Domains)
- Document incident in your preferred logging system

Measure interruption through the first successful client write. Asynchronous promotion may lose acknowledged writes. Lag at the last sample cannot bound that loss.

### Planned Failover

**Scenario:** Maintenance on primary VPS

```bash
# 1. Announce maintenance window (24h advance)

# 2. Pause writes, record the final primary WAL position and verify the intended standby has replayed it.
docker exec postgres psql -U postgres -c \
    "SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn) AS lag_bytes \
     FROM pg_stat_replication;"

# 3. On PRIMARY: stop PostgreSQL; its Keepalived then gives the VIP up, so no client writes to it from here on
ssh root@PRIMARY_VPS_IP
docker stop postgres

# 4. On REPLICA: Promote to primary
docker exec postgres pg_ctl promote

# 5. Verify promotion
docker exec postgres psql -U postgres -c "SELECT pg_is_in_recovery();"
# Should be 'f' (false)

# 6. Verify VIP ownership after promotion.
ip addr show eth0 | grep 10.0.0.100

# 7. Perform maintenance on old primary
# - OS updates
# - Hardware changes
# - Configuration updates

# 8. Rebuild old primary as new replica
# (See "Rebuild Failed Primary" section below)
```

**Coolify Method:**

- Go to primary postgres Service → Terminal tab
- Pause writes and verify replay through the final primary WAL position on the intended standby: `psql -U postgres -c "SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn) AS lag_bytes FROM pg_stat_replication;"`
- Stop the primary postgres Service
- Switch to replica Service → Terminal tab
- Promote: `pg_ctl promote`
- Verify: `psql -U postgres -c "SELECT pg_is_in_recovery();"`

Verify writes through the client endpoint and record actual interruption.

### Rebuild Failed Primary

Before reusing the old primary, reconcile any unique writes and preserve its original data. Use a fresh, empty target. Substitute the actual new volume name in the example and mount that same volume when starting the replica.

```bash
# 1. SSH to old primary (now replica)
ssh root@OLD_PRIMARY_VPS_IP

# 2. Stop all services
cd /opt/aza-pg-stack
docker compose down

# 3. Confirm the target name below is unused and matches the replica Compose volume.

# 4. Create fresh volume
docker volume create aza-pg-stack_postgres_data

# 5. Take base backup from new primary
NEW_PRIMARY_IP="10.0.0.3"  # Update to new primary's private IP

# -R also writes standby.signal and primary_conninfo into the image's PGDATA
docker run --rm \
    -v aza-pg-stack_postgres_data:/var/lib/postgresql \
    -e PGHOST="$NEW_PRIMARY_IP" -e PGUSER=replicator -e PGPASSWORD='REPL_PASSWORD' \
    ghcr.io/fluxo-kt/aza-pg:19 \
    bash -c 'pg_basebackup -D "$PGDATA" -R -v -P'

# 6. Start services
docker compose up -d postgres

# 7. Verify replication
docker exec postgres psql -U postgres -c \
    "SELECT pg_is_in_recovery();"
# Should be 't' (true - in recovery/standby)

docker exec postgres psql -U postgres -c \
    "SELECT * FROM pg_stat_wal_receiver;"
# Should show connection to new primary

# 8. On NEW PRIMARY: Verify replica connected
ssh root@NEW_PRIMARY_VPS_IP
docker exec postgres psql -U postgres -c \
    "SELECT * FROM pg_stat_replication;"
# Should show replica connected

# 9. Start remaining services. Keepalived needs no change: a standby cannot hold the VIP
docker compose up -d
```

**Coolify Method:**

- Keep the old service stopped. Use host SSH to prepare the new, empty volume and run pg_basebackup. Check that the service mounts the new volume before starting it.
- Go to Service → Start button to bring services back up
- Verify replication via Terminal tab: `psql -U postgres -c "SELECT pg_is_in_recovery();"`
- Check new primary via its Service → Terminal tab: `psql -U postgres -c "SELECT * FROM pg_stat_replication;"`

---

## Performance Tuning

### Identify Slow Queries

```bash
# Top 10 slowest queries
docker exec -i postgres psql -U postgres -d ${POSTGRES_DB:-main} <<EOF
SELECT
    query,
    calls,
    total_exec_time,
    mean_exec_time,
    max_exec_time
FROM pg_stat_statements
ORDER BY mean_exec_time DESC
LIMIT 10;
EOF

# Queries with high execution count
docker exec -i postgres psql -U postgres -d ${POSTGRES_DB:-main} <<EOF
SELECT
    query,
    calls,
    total_exec_time
FROM pg_stat_statements
ORDER BY calls DESC
LIMIT 10;
EOF

# Check auto_explain logs
docker logs postgres --since 1h | grep "duration:"
```

**Coolify Method:**

- Go to postgres Service → Terminal tab
- Run the SQL queries directly: `psql -U postgres -d ${POSTGRES_DB:-main}`
- Paste the query content
- View logs: Go to Service → Logs tab → search for "duration:"

### Analyze Query Plan

```bash
# Explain a specific query
docker exec -i postgres psql -U postgres -d ${POSTGRES_DB:-main} <<EOF
EXPLAIN (ANALYZE, BUFFERS, VERBOSE)
SELECT * FROM your_table WHERE condition;
EOF
```

**Coolify Method:**

- Go to postgres Service → Terminal tab
- Run: `psql -U postgres -d ${POSTGRES_DB:-main}`
- Execute: `EXPLAIN (ANALYZE, BUFFERS, VERBOSE) SELECT * FROM your_table WHERE condition;`

### Missing Indexes

```bash
# Find sequential scans on large tables
docker exec -i postgres psql -U postgres -d ${POSTGRES_DB:-main} <<EOF
SELECT
    schemaname,
    tablename,
    seq_scan,
    seq_tup_read,
    idx_scan,
    seq_tup_read / NULLIF(seq_scan, 0) AS avg_seq_scan_size
FROM pg_stat_user_tables
WHERE seq_scan > 0
ORDER BY seq_tup_read DESC
LIMIT 10;
EOF

# Suggest indexes with hypopg
docker exec -i postgres psql -U postgres -d ${POSTGRES_DB:-main} <<EOF
CREATE EXTENSION IF NOT EXISTS hypopg;
CREATE EXTENSION IF NOT EXISTS index_advisor;

-- Pass one slow query (e.g. from pg_stat_statements); returns CREATE INDEX statements and cost before/after
SELECT * FROM index_advisor('SELECT * FROM your_table WHERE column = 1');
EOF
```

**Coolify Method:**

- Go to postgres Service → Terminal tab
- Run: `psql -U postgres -d ${POSTGRES_DB:-main}`
- Execute the sequential scan query and hypopg commands

### Table Bloat

```bash
# Find bloated tables
docker exec -i postgres psql -U postgres -d ${POSTGRES_DB:-main} <<EOF
SELECT
    schemaname,
    tablename,
    pg_size_pretty(pg_total_relation_size(schemaname||'.'||tablename)) AS total_size,
    n_dead_tup,
    n_live_tup,
    round(n_dead_tup * 100.0 / NULLIF(n_live_tup + n_dead_tup, 0), 2) AS dead_pct
FROM pg_stat_user_tables
WHERE n_dead_tup > 1000
ORDER BY n_dead_tup DESC
LIMIT 10;
EOF

# Vacuum bloated table
docker exec postgres psql -U postgres -d ${POSTGRES_DB:-main} -c \
    "VACUUM FULL ANALYZE tablename;"
```

**Coolify Method:**

- Go to postgres Service → Terminal tab
- Run: `psql -U postgres -d ${POSTGRES_DB:-main}`
- Execute bloat detection query and VACUUM command

### Connection Pool Tuning

```bash
# Check PgBouncer wait queue
docker exec pgbouncer psql -h localhost -p 6432 -U postgres -d pgbouncer -c "SHOW POOLS;"

# If cl_waiting or maxwait > 0 frequently:
# Option 1: Increase pool size
# Edit .env: PGBOUNCER_DEFAULT_POOL_SIZE=40, then recreate the container (a restart keeps the old environment)
docker compose up -d pgbouncer

# Option 2: Optimize queries to reduce execution time

# Option 3: Add read replica (Phase 2)
```

**Coolify Method:**

- Go to pgbouncer Service → Terminal tab
- Run: `psql -h localhost -p 6432 -U postgres -d pgbouncer -c "SHOW POOLS;"`
- To adjust pool size: Go to Service → Environment Variables → edit PGBOUNCER_DEFAULT_POOL_SIZE
- Restart: Go to Service → click Restart button

---

## Security Incident Response

### Suspected Unauthorized Access

```bash
# 1. Check active connections
docker exec -i postgres psql -U postgres <<EOF
SELECT
    pid,
    usename,
    application_name,
    client_addr,
    backend_start,
    state,
    query
FROM pg_stat_activity
WHERE client_addr IS NOT NULL
ORDER BY backend_start DESC;
EOF

# 2. Check failed authentication attempts
docker logs postgres --since 24h | grep "FATAL.*authentication failed"

# 3. Kill suspicious connections
docker exec postgres psql -U postgres -c \
    "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE client_addr = 'SUSPICIOUS_IP';"

# 4. Block the IP. pg_hba.conf is read top-down and the first matching line wins, so the reject line goes first
#    (appended, it never applies). Plain container: the file is in PGDATA. Compose stacks: the server reads
#    stacks/<stack>/configs/pg_hba.conf, mounted read-only — insert the same first line there on the host.
docker exec postgres bash -c \
    'sed -i "1i host all all SUSPICIOUS_IP/32 reject" "$PGDATA/pg_hba.conf"'

docker exec postgres psql -U postgres -c "SELECT pg_reload_conf();"

# 5. Rotate password immediately
NEWPASS=$(openssl rand -base64 32)
docker exec postgres psql -U postgres -c \
    "ALTER USER postgres WITH PASSWORD '$NEWPASS';"

# Update .env with new password
# Recreate PgBouncer and the pooler exporter to refresh their environment. Drain existing clients first.

# 6. Review audit logs (pgaudit)
# pgaudit writes to the server log (stderr), not a table; the image leaves pgaudit.log at 'none', so these lines
# exist only if pgaudit.log was set (stacks/primary sets 'ddl,write,role')
docker logs postgres --since 24h | grep "AUDIT:"

# 7. Document incident
```

**Coolify Method:**

- Go to postgres Service → Terminal tab
- Check connections: `psql -U postgres` then run the pg_stat_activity query
- View failed auth: Go to Service → Logs tab → search for "FATAL.\*authentication failed"
- Kill connections via Terminal: `psql -U postgres -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE client_addr = 'SUSPICIOUS_IP';"`
- Update pg_hba.conf via Terminal, as its first line (the first matching line wins): `sed -i '1i host all all SUSPICIOUS_IP/32 reject' "$PGDATA/pg_hba.conf"`
- Reload config: `psql -U postgres -c "SELECT pg_reload_conf();"`
- Rotate password via Terminal
- Update .env: Go to Service → Environment Variables → update POSTGRES_PASSWORD
- Restart PgBouncer: Go to pgbouncer Service → click Restart button

### Data Breach Containment

```bash
# 1. Immediate isolation
# Block all external access via firewall
ufw deny 5432
ufw deny 6432

# 2. Dump audit trail
docker logs postgres > /secure/postgres-audit-$(date +%Y%m%d%H%M%S).log

# 3. Take forensic snapshot
docker exec postgres pg_dump -U postgres -Fc ${POSTGRES_DB:-main} \
    > /secure/forensic-dump-$(date +%Y%m%d%H%M%S).dump

# 4. Review compromised data
# Identify affected tables/rows

# 5. Notify stakeholders

# 6. Plan remediation
# - Rotate ALL credentials
# - Review and harden pg_hba.conf
# - Enable SSL/TLS if not already
# - Implement application-level access controls

# 7. Restore access gradually
# Re-enable firewall rules with stricter controls
```

**Coolify Method:**

- Firewall changes require host-level SSH access (not managed by Coolify)
- Dump logs: Go to postgres Service → Logs tab → use browser save or Terminal tab to redirect logs to file
- Forensic snapshot: Go to Service → Terminal tab → run `pg_dump -U postgres -Fc ${POSTGRES_DB:-main} > /tmp/forensic-dump-$(date +%Y%m%d%H%M%S).dump`
- Download dump via Coolify file browser or SCP from host
- Review data via Terminal tab
- Rotate credentials via Environment Variables and restart services

---

## Troubleshooting

### PostgreSQL Won't Start

```bash
# Check logs
docker logs postgres --tail 100

# Common issues:
# 1. Data directory corrupted
#    - Restore from backup
# 2. Port conflict
#    - Check: netstat -tuln | grep 5432
# 3. Insufficient permissions
#    - Check volume ownership: docker inspect aza-pg-stack_postgres_data

# Force restart
docker restart postgres

# If still failing, check data directory
docker run --rm -v aza-pg-stack_postgres_data:/data ubuntu ls -la /data
```

**Coolify Method:**

- Go to postgres Service → Logs tab → review last 100 lines
- Check Service → Status indicator for error state
- Force restart: Go to Service → click Restart button
- Check data directory: Go to Service → Terminal tab → `ls -la "$PGDATA"`
- Port conflicts: Check via host SSH or Coolify's port mapping settings

### High CPU Usage

```bash
# Identify expensive queries
docker exec -i postgres psql -U postgres <<EOF
SELECT
    pid,
    now() - query_start AS duration,
    state,
    left(query, 80)
FROM pg_stat_activity
WHERE state != 'idle'
ORDER BY duration DESC;
EOF

# Kill long-running query
docker exec postgres psql -U postgres -c \
    "SELECT pg_terminate_backend(PID);"

# Check for autovacuum storms
docker exec postgres psql -U postgres -c \
    "SELECT * FROM pg_stat_activity WHERE query LIKE '%autovacuum%';"

# Tune autovacuum if needed
docker exec -i postgres psql -U postgres <<EOF
ALTER SYSTEM SET autovacuum_max_workers = 2;
ALTER SYSTEM SET autovacuum_naptime = '30s';
SELECT pg_reload_conf();
EOF
```

**Coolify Method:**

- Go to postgres Service → Terminal tab
- Identify queries: `psql -U postgres` then run pg_stat_activity query
- Kill query: `psql -U postgres -c "SELECT pg_terminate_backend(PID);"`
- Check autovacuum and tune via Terminal tab
- Monitor CPU: Go to Service → check resource usage metrics (if available)

### Replication Lag (Phase 2)

```bash
# Check lag on replica
docker exec postgres psql -U postgres -c \
    "SELECT pg_wal_lsn_diff(pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn()) AS lag_bytes;"

# Check network between primary and replica
ping REPLICA_IP
iftop  # Monitor bandwidth

# Check disk I/O on replica
iostat -x 1

# If network is saturated:
# - Increase wal_keep_size on primary
# - Add WAL compression

# If disk I/O is bottleneck:
# - Upgrade to faster storage
# - Reduce checkpoint frequency
```

**Coolify Method:**

- Go to replica postgres Service → Terminal tab
- Check lag: `psql -U postgres -c "SELECT pg_wal_lsn_diff(pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn()) AS lag_bytes;"`
- Network and disk I/O monitoring require host-level SSH access
- Adjust WAL settings: Go to primary Service → Terminal tab → run ALTER SYSTEM commands

### Disk Space Full

```bash
# Check space usage
df -h

# Find largest databases
docker exec -i postgres psql -U postgres <<EOF
SELECT
    datname,
    pg_size_pretty(pg_database_size(datname))
FROM pg_database
ORDER BY pg_database_size(datname) DESC;
EOF

# Find what holds WAL: a failing archive_command or an inactive replication slot keeps every segment
docker exec postgres psql -U postgres -c \
    "SELECT failed_count, last_failed_wal, last_failed_time FROM pg_stat_archiver;"
docker exec postgres psql -U postgres -c \
    "SELECT slot_name, active, pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained FROM pg_replication_slots;"
# Once the cause is fixed, a checkpoint recycles the segments no longer needed (pg_switch_wal frees nothing)
docker exec postgres psql -U postgres -c "CHECKPOINT;"

# Deleting remote backups cannot free space on the database host.

# Vacuum databases: plain VACUUM only. VACUUM FULL rewrites each table and needs that much free space first
docker exec postgres psql -U postgres -d ${POSTGRES_DB:-main} -c \
    "VACUUM;"
```

**Coolify Method:**

- Check disk space: Requires host-level SSH access or Coolify server monitoring dashboard
- Go to postgres Service → Terminal tab
- Find largest databases: `psql -U postgres` then run size query
- Find what holds WAL and run `CHECKPOINT;` once fixed: run the pg_stat_archiver and pg_replication_slots queries above
- Vacuum: `psql -U postgres -d ${POSTGRES_DB:-main} -c "VACUUM;"` (not VACUUM FULL: it needs free space)
- Preserve required WAL. If the archive cannot catch up before the disk fills, pause writes or make space. A command that returns success without archiving creates a recovery gap.

---

## Monitoring & Alerts

### Critical Alerts (Immediate Response)

Configure these in Prometheus Alertmanager:

**PostgreSQL Down:**

```yaml
- alert: PostgreSQLDown
  expr: pg_up == 0
  for: 2m
  labels:
    severity: critical
  annotations:
    summary: "PostgreSQL is down"
```

**Replication Lag High:**

```yaml
- alert: ReplicationLagHigh
  # postgres_exporter exports lag in seconds since the last replayed transaction, not bytes; it also grows while
  # the primary is idle
  expr: pg_replication_lag_seconds > 300
  for: 5m
  labels:
    severity: critical
```

**Disk Space Low:**

```yaml
- alert: DiskSpaceLow
  expr: (node_filesystem_avail_bytes / node_filesystem_size_bytes) < 0.1
  for: 5m
  labels:
    severity: critical
```

**Coolify Method:**

- Access Prometheus/Alertmanager through Coolify exposed services
- Configure alerts via Prometheus config mounted as Coolify environment variables or config files
- View active alerts in Prometheus UI (accessible via Coolify Domains)

### Warning Alerts (4-hour Response)

**Connection Pool Saturation:**

```yaml
- alert: ConnectionPoolSaturated
  # Clients wait for a server connection only when the pool is full
  expr: max by (database) (pgbouncer_pools_client_maxwait_seconds) > 1
  for: 10m
  labels:
    severity: warning
```

**Cache Hit Ratio Low:**

```yaml
- alert: CacheHitRatioLow
  expr: pg_stat_database_blks_hit / (pg_stat_database_blks_hit + pg_stat_database_blks_read) < 0.95
  for: 1h
  labels:
    severity: warning
```

**Coolify Method:**

- Same as critical alerts - manage through Prometheus/Alertmanager services in Coolify

---

## Maintenance Windows

### OS Updates

```bash
# 1. Announce maintenance (24h advance)

# 2. Verify the backup and rollback required for this change using the configured method.

# 3. Update packages
apt update && apt upgrade -y

# 4. Reboot if kernel updated
reboot

# 5. Verify services after reboot
./scripts/health-check.sh

# 6. Close maintenance window
```

**Coolify Method:**

- Verify the [configured recovery path](#backup-verification) and rollback before updating.
- OS updates require host-level SSH access (Coolify runs on the host, not inside containers)
- After reboot, check Service → Status indicator to ensure all services restarted
- Verify: Go to Service → Terminal tab → run `./scripts/health-check.sh`

### PostgreSQL Minor Version Upgrade

```bash
# A minor upgrade keeps the same data directory; no pg_upgrade.

# 1. Verify recovery with the configured method before replacing the image.

# 2. Pull the new image (if you pin a tag or digest, update POSTGRES_IMAGE in .env first)
docker compose pull postgres

# 3. Restart
docker compose up -d postgres

# 4. Verify version
docker exec postgres psql -U postgres -c "SELECT version();"

# 5. Monitor for 24h
```

**Coolify Method:**

- Verify the [configured recovery path](#backup-verification) and rollback before replacing the image.
- Update image: Go to Service → Configuration → keep `ghcr.io/fluxo-kt/aza-pg:19`, or set the new tag or digest if you pin one
- Restart: Click Restart button (Coolify will pull new image)
- Verify: Go to Terminal tab → `psql -U postgres -c "SELECT version();"`
- Monitor: Check Logs tab and Status indicator over 24h

### PostgreSQL Major Version Upgrade

Moving `POSTGRES_IMAGE` from `:18` to `:19` upgrades the data at the first start, with no manual `pg_upgrade`. It is not a routine image update: it needs a verified backup, a maintenance window, access to `ghcr.io` and replicas re-cloned afterwards. Rehearse it on a copy of the volume first, then follow [the major upgrade guide](UPGRADING.md#postgresql-major-version-upgrades).

---

## Appendix

### Quick Reference Commands

```bash
# Health check
./scripts/health-check.sh

# Verify the stack, including 50 pooled clients
./scripts/verify.sh

# Optionally include a 10-second read-only PostgreSQL throughput benchmark
./scripts/verify.sh --benchmark

# PostgreSQL shell
docker exec -it postgres psql -U postgres

# PgBouncer console
docker exec -it pgbouncer psql -h localhost -p 6432 -U postgres -d pgbouncer

# View logs
docker logs postgres --tail 100 -f
docker logs pgbouncer --tail 100 -f

# Restart services
docker compose restart postgres
docker compose restart pgbouncer

# Full stack restart
docker compose down && docker compose up -d
```

**Coolify Method:**

- Health check: Go to Service → Terminal tab → `./scripts/health-check.sh`
- Verification: Terminal tab → `./scripts/verify.sh`
- PostgreSQL shell: Go to postgres Service → Terminal tab → `psql -U postgres`
- PgBouncer console: Go to pgbouncer Service → Terminal tab → `psql -h localhost -p 6432 -U postgres -d pgbouncer`
- View logs: Go to Service → Logs tab (live streaming)
- Restart services: Go to specific Service → click Restart button
- Full stack restart: Stop all services individually, then start them

### Emergency Contacts

- Primary On-Call: [Your contact]
- Secondary On-Call: [Backup contact]
- Hetzner Support: support@hetzner.com
- Database Vendor: [If using commercial support]

### Escalation Path

1. **L1:** Run health-check.sh, review Grafana
2. **L2:** Check runbooks, attempt remediation
3. **L3:** Escalate to senior engineer
4. **L4:** Engage vendor support (if applicable)
