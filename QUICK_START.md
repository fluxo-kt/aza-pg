# aza-pg Quick Start Guide

Choose a [backup and recovery method](docs/ARCHITECTURE.md#backup-strategy) for your workload. The Coolify and Hetzner examples show separate single-server and replicated deployments.

## What's Included

### 📚 Documentation

- **`docs/DEPLOYMENT.md`** - Step-by-step deployment guide
- **`docs/RUNBOOKS.md`** - Operational procedures for backup/restore/failover
- **`deployments/phase2-dual-vps/README.md`** - Phase 2 replication guide

### 🐳 Deployment Configurations

**Phase 1: Single VPS** (`deployments/phase1-single-vps/`)

- `docker-compose.yml` - Complete stack (PostgreSQL + PgBouncer + Monitoring)
- `.env.example` - Environment variables template
- `prometheus/` - Prometheus scrape config and exporter queries
- `grafana/` - Grafana datasource and dashboard provisioning
- `pgbouncer/` - PgBouncer userlist configuration
- `pgbackrest/` - pgBackRest configuration example (encrypted S3 repository)

**Phase 2: Dual VPS** (`deployments/phase2-dual-vps/`)

- `README.md` - primary and replica setup steps
- `keepalived/` - VIP failover configs

### 🛠️ Automation Scripts

**Setup & Deployment** (`deployments/phase1-single-vps/scripts/`)

- `setup.sh` - Automated initial deployment (bare VPS)
- `setup-coolify.sh` - Initial deployment on Coolify
- `health-check.sh` - Daily health monitoring
- `verify.sh` - Comprehensive verification tests
- `harden-security.sh` - Security hardening automation

### 🎯 Architecture

**Phase 1 example — one server**

```
CPX31 VPS (4 vCPU, 8GB RAM)
├── PostgreSQL 18 (auto-tuned for POSTGRES_MEMORY=5120 and the web workload: 170 connections)
├── PgBouncer (2000 clients → 25 DB connections)
└── Prometheus + Grafana (metrics + dashboards)
```

**Phase 2 example — optional standby, manual promotion**

```
Primary VPS               Replica VPS
├── PostgreSQL (RW)       ├── PostgreSQL (RO)
├── Keepalived (VIP)      ├── Keepalived (standby)
└── Monitoring            └── Monitoring

        ↓ VIP ↓
     10.0.0.100
        ↓ ↓ ↓
   Microservices
```

---

## Quick Start

### 1. Clone and Build

```bash
git clone https://github.com/fluxo-kt/aza-pg.git
cd aza-pg

# Optional: build and push your own image. The deployment compose file uses
# ghcr.io/fluxo-kt/aza-pg:18 unless POSTGRES_IMAGE names another.
bun run validate
bun run build                      # produces aza-pg:pg18
docker tag aza-pg:pg18 ghcr.io/USERNAME/aza-pg:18
docker push ghcr.io/USERNAME/aza-pg:18
```

### 2. Provision Hetzner VPS

```bash
# Via Hetzner Cloud Console or CLI
hcloud server create \
  --name aza-pg-primary \
  --type cpx31 \
  --image ubuntu-24.04 \
  --location fsn1
```

### 3. Deploy Phase 1

**Coolify Deployment (Recommended):**

Follow the comprehensive Coolify-first deployment guide:
→ [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) - Step 5: Deploy PostgreSQL Stack in Coolify

Key sections:

- Step 3: Create Docker Network in Coolify
- Step 5: Deploy PostgreSQL Stack
- Step 6: Configure Monitoring
- Step 8: Configure PgBouncer

**Bare VPS Alternative (Without Coolify):**

See the alternative method sections in:
→ [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) - "Bare VPS Alternative" subsections

### 4. Verify Deployment

See verification procedures in:
→ [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) - Step 10: Verification & Testing

**Expected results:**

- PostgreSQL 18 running with auto-tuned configuration
- All extensions available (pg_stat_statements, pgvector, timescaledb, etc.)
- Connection pooling working (2000 clients → 25 DB connections)
- Monitoring stack accessible

### 5. Configure Backups

The single-server Compose file schedules no backups. Choose a method and verify the result before relying on it.

- Use [logical database dumps](docs/OPERATIONS.md#database-backup) or [Postgresus](docs/DEPLOYMENT.md#step-7-configure-backups-with-postgresus) for a managed schedule.
- For physical backups and point-in-time recovery, [pgBackRest](docs/BACKUP-PGBACKREST.md) runs inside the postgres container. Use the [VPS configuration example](deployments/phase1-single-vps/pgbackrest/pgbackrest.conf.example) with this deployment. The Compose overlay in the guide is for `stacks/`.

### 6. Configure Monitoring

1. Access Grafana: it listens on 127.0.0.1 only, so tunnel first (`ssh -L 3000:127.0.0.1:3000 root@VPS_IP`), then open `http://localhost:3000`
   - User: `admin`
   - Pass: (from .env `GRAFANA_ADMIN_PASSWORD`)

2. The Prometheus datasource and a PostgreSQL overview dashboard are provisioned from `grafana/provisioning/`

3. Optional: import the community dashboard:
   - Dashboard → Import
   - ID: `14114`
   - Select Prometheus datasource

4. Verify metrics:
   - PostgreSQL uptime
   - QPS (queries per second)
   - Connection pool usage
   - Disk I/O

### 7. Security Hardening

```bash
cd deployments/phase1-single-vps
sudo ./scripts/harden-security.sh
```

**Script applies:**

- Restricts pg_hba.conf to minimal access
- Sets file permissions (600 for `.env`, `pgbouncer/userlist.txt`, `pgbackrest/pgbackrest.conf`, the TLS key)
- Checks that PostgreSQL and PgBouncer ports are not published on 0.0.0.0
- Adds UFW rules (allow 22/80/443, deny 5432/6432); you enable UFW yourself
- Installs unattended-upgrades
- Prints the manual steps left (TLS, firewall, Fail2Ban)

It creates no database users; create `app_user` by hand ([docs/DEPLOYMENT.md](docs/DEPLOYMENT.md), "Application-Specific Database Users") and a `readonly` user the same way with SELECT-only grants.

---

## Connection Strings

### For Microservices (via PgBouncer)

**Internal (Docker network):**

```
postgresql://postgres:PASSWORD@pgbouncer:6432/main
```

**Cross-stack (Coolify):**

```
1. Enable "Connect to Predefined Network" → aza-pg-network
2. Use: postgresql://postgres:PASSWORD@pgbouncer:6432/main
```

### For Application Users

These users exist only after you create them, and PgBouncer accepts them only once their hashes are in `pgbouncer/userlist.txt` (see "PgBouncer connection failed" below).

**Read-write:**

```
postgresql://app_user:PASSWORD@pgbouncer:6432/main
```

**Read-only (reporting):**

```
postgresql://readonly:PASSWORD@pgbouncer:6432/main
```

---

## Daily Operations

### Health Check (5 minutes)

```bash
cd deployments/phase1-single-vps
./scripts/health-check.sh | tee -a /var/log/aza-pg-health.log
```

Review output for warnings/failures.

### Backup Verification

Check the selected job and [restore into isolation](docs/RUNBOOKS.md#backup-verification). The deployment health check does not exercise recovery.

### Query Performance

**Top 10 slowest queries:**

```bash
docker exec postgres psql -U postgres -d main -c \
  "SELECT query, mean_exec_time FROM pg_stat_statements ORDER BY mean_exec_time DESC LIMIT 10;"
```

**Check auto_explain logs:**

```bash
docker logs postgres --since 1h | grep "duration:"
```

---

## Troubleshooting

### PostgreSQL not starting

```bash
docker logs postgres --tail 100
docker restart postgres
```

### PgBouncer connection failed

```bash
docker logs pgbouncer --tail 50

# Regenerate userlist.txt
docker exec postgres psql -U postgres -Atq -c \
  "SELECT '\"' || usename || '\" \"' || passwd || '\"' FROM pg_shadow WHERE usename IN ('postgres', 'monitoring');" \
  > pgbouncer/userlist.txt
chown 70:70 pgbouncer/userlist.txt   # PgBouncer runs as uid 70 and must read it

docker restart pgbouncer
```

### High replication lag (Phase 2)

```bash
# Check lag
docker exec postgres psql -U postgres -c \
  "SELECT pg_wal_lsn_diff(pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn()) AS lag_bytes;"

# If >10MB, investigate:
# - Network bandwidth (iftop)
# - Disk I/O (iostat -x 1)
# - Long-running queries on primary
```

**See `docs/RUNBOOKS.md` for complete troubleshooting procedures.**

---

## Costs

Compare current prices for compute, storage, network traffic and retained backups. Include the cost of operating a second host and the time to restore service with each option.

## Upgrade Path

### When to Move to Phase 2

Use the [dual-server example](deployments/phase2-dual-vps/README.md) only if read capacity or outage requirements justify a standby. The phase names label examples.

Replication is asynchronous. Recent writes may be missing. Clients need a writable primary, so the virtual IP alone cannot restore writes. Measure promotion and application recovery separately from backup restore.

---

## What's Built Into aza-pg

### Preloaded Extensions (Shared Libraries)

See the ordered defaults under **Preloaded Modules** in the [generated image inventory](docker/postgres/IMAGE-CONTENTS.txt).

### Available Extensions

**Monitoring:** pg_stat_statements, pg_stat_monitor, auto_explain, pgaudit
**Performance:** hypopg, index_advisor, pg_repack
**AI/Vector:** pgvector, pgvectorscale
**Time-series:** timescaledb, timescaledb_toolkit
**Full-text:** pg_trgm, pgroonga, rum
**Workflow:** pgflow, pg_cron, pgmq
**Security:** pgsodium, supabase_vault, pg_safeupdate
**HTTP/Webhooks:** pg_net, http
**CDC:** wal2json
**Geospatial:** postgis is not in the image (disabled in the manifest)

**Complete list: [docs/EXTENSIONS.md](docs/EXTENSIONS.md); counts: [docs/.generated/docs-data.json](docs/.generated/docs-data.json).**

---

## Support

### Documentation

- **DEPLOYMENT.md** - Complete deployment guide
- **RUNBOOKS.md** - Operational procedures
- **TESTING.md** - Test procedures
- **ARCHITECTURE.md** - System design

### Monitoring

- Grafana: `http://localhost:3000` through an SSH tunnel (it listens on 127.0.0.1 only)
- Prometheus: `http://localhost:9090` through an SSH tunnel (it listens on 127.0.0.1 only)
- Postgresus, if deployed separately, through its configured endpoint.

### Logs

```bash
# All services
docker compose logs -f

# Specific service
docker logs postgres --tail 100 -f
docker logs pgbouncer --tail 100 -f
```

---

## Next Steps

1. ✅ Review this guide
2. ✅ Deploy Phase 1 (follow Quick Start above)
3. ✅ Run `deployments/phase1-single-vps/scripts/verify.sh` to validate
4. Configure and verify the selected backup method.
5. ✅ Set up daily health checks (cron)
6. ✅ Import Grafana dashboard (ID 14114)
7. ✅ Harden security (`deployments/phase1-single-vps/scripts/harden-security.sh`)
8. ✅ Document passwords in password manager
9. ✅ Connect first microservice via PgBouncer

---

## Key Insights

### Why This Architecture?

**PgBouncer is Essential:**

- 10 microservices × 3 replicas × 10 connections = 300+ connections
- Without pooling: Hit max_connections during deployments
- With pooling: 2000 clients → 25 DB connections (86% reduction)

**Auto-Config Wins:**

- Eliminates manual tuning (shared_buffers, work_mem, etc.)
- Detects hardware (cgroup v2, nproc)
- Workload-optimized (web: 200 conn, OLTP: 300 conn at 8 GB RAM or more; fewer below)
- Storage-optimized (SSD: random_page_cost=1.1)

---

## Success Criteria

After Phase 1 deployment, you should have:

- ✅ PostgreSQL 18 running with auto-tuned config
- ✅ PgBouncer pooling 2000 clients → 25 server connections
- The selected backup restores usable application data.
- ✅ Prometheus + Grafana monitoring with metrics
- ✅ All enabled extensions available
- ✅ Security hardened (pg_hba.conf, file permissions, firewall rules, app users)
- ✅ Automated health checks running daily
- ✅ 100% verification test pass rate

---

**Ready to deploy? Start with: `docs/DEPLOYMENT.md` Step 1**
