#!/usr/bin/env bash
set -euo pipefail

# Daily Health Check Script
# Run this daily (via cron or manually) to verify system health

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(dirname "$SCRIPT_DIR")"

# Colors
GREEN='\033[0;32m'
RED='\033[0;31m'
YELLOW='\033[1;33m'
NC='\033[0m'

check_pass() {
    echo -e "${GREEN}✓${NC} $1"
}

status=0
check_fail() {
    status=1
    echo -e "${RED}✗${NC} $1"
}

check_warn() {
    echo -e "${YELLOW}⚠${NC} $1"
}

echo "========================================"
echo "aza-pg Health Check - $(date)"
echo "========================================"
echo ""

# Load environment
if [ -f "$DEPLOY_DIR/.env" ]; then
    source "$DEPLOY_DIR/.env"
fi

db=${POSTGRES_DB:-main}
admin=${POSTGRES_USER:-postgres}
sql() { docker exec postgres psql -X -v ON_ERROR_STOP=1 -U "$admin" -d "$db" -Atq -c "$1"; }
cd "$DEPLOY_DIR"

# Check 1: All containers running
echo "1. Container Status"
services=$(docker compose config --services)
running=$(docker compose ps --status running --services)
if [ -n "$services" ] && [ "$(sort <<< "$services")" = "$(sort <<< "$running")" ]; then
    check_pass "All configured services running"
else
    check_fail "Missing or unexpected running services"
    docker compose ps
fi
echo ""

# Check 2: PostgreSQL health
echo "2. PostgreSQL Status"
if docker exec postgres /usr/local/bin/healthcheck.sh &>/dev/null; then
    check_pass "PostgreSQL accepting connections"

    # Check version
    PG_VERSION=$(sql "SELECT version();")
    echo "   Version: $PG_VERSION"
else
    check_fail "PostgreSQL not responding"
fi
echo ""

# Check 3: Connection count
echo "3. Database Connections"
CONN_COUNT=$(sql "SELECT count(*) FROM pg_stat_activity;")
MAX_CONN=$(sql "SHOW max_connections;")

CONN_PCT=$((CONN_COUNT * 100 / MAX_CONN))
if [ "$CONN_PCT" -lt 80 ]; then
    check_pass "Connections: $CONN_COUNT/$MAX_CONN (${CONN_PCT}%)"
elif [ "$CONN_PCT" -lt 90 ]; then
    check_warn "Connections: $CONN_COUNT/$MAX_CONN (${CONN_PCT}%) - Getting high"
else
    check_fail "Connections: $CONN_COUNT/$MAX_CONN (${CONN_PCT}%) - CRITICAL"
fi
echo ""

# Check 4: Database size
echo "4. Database Size"
DB_SIZE=$(sql "SELECT pg_size_pretty(pg_database_size(current_database()))")
check_pass "Database '${POSTGRES_DB:-main}': $DB_SIZE"
echo ""

# Check 5: PgBouncer pools
echo "5. PgBouncer Connection Pools"
# SHOW POOLS includes the admin pool and adds columns as PgBouncer evolves.
if POOL_INFO=$(docker exec pgbouncer psql -h localhost -p 6432 -U "$admin" -d pgbouncer -XAq -c "SHOW POOLS" |
    awk -F'|' -v db="$db" '
        NR == 1 {for (i=1; i<=NF; i++) col[$i]=i; next}
        $(col["database"]) == db {
            if (!col["cl_active"] || !col["sv_active"] || !col["cl_waiting"]) exit 1
            clients += $(col["cl_active"]); servers += $(col["sv_active"]); waiting += $(col["cl_waiting"]); found=1
        }
        END {if (!found) exit 1; print clients, servers, waiting}'); then
    read -r CL_ACTIVE SV_ACTIVE WAITING <<< "$POOL_INFO"
    check_pass "Active clients: $CL_ACTIVE, active servers: $SV_ACTIVE"
    if [ "$WAITING" -gt 0 ]; then
        check_warn "Clients waiting: $WAITING (pool may be saturated)"
    fi
else
    check_fail "Cannot query PgBouncer pools"
fi
echo ""

# Check 6: Replication status (Phase 2 only)
echo "6. Replication Status"
IS_RECOVERY=$(sql "SELECT pg_is_in_recovery();")
if [ "$IS_RECOVERY" = "t" ]; then
    check_warn "This is a REPLICA (in recovery mode)"

    LAG=$(sql "SELECT pg_wal_lsn_diff(pg_last_wal_receive_lsn(), pg_last_wal_replay_lsn());")

    if [ -n "$LAG" ]; then
        LAG_MB=$((LAG / 1024 / 1024))
        if [ "$LAG_MB" -lt 10 ]; then
            check_pass "Replication lag: ${LAG_MB}MB"
        else
            check_warn "Replication lag: ${LAG_MB}MB (high)"
        fi
    fi
elif [ "$IS_RECOVERY" = "f" ]; then
    check_pass "This is PRIMARY (not in recovery)"

    # Check if replicas connected
    REPLICA_COUNT=$(sql "SELECT count(*) FROM pg_stat_replication;")

    if [ "$REPLICA_COUNT" -gt 0 ]; then
        check_pass "$REPLICA_COUNT replica(s) connected"
    else
        echo "   No replicas connected (Phase 1 setup)"
    fi
fi
echo ""

# Check 7: Cache hit ratio
echo "7. Cache Hit Ratio"
CACHE_HIT=$(sql "SELECT round(sum(blks_hit)::numeric / nullif((sum(blks_hit) + sum(blks_read)), 0) * 100, 2) FROM pg_stat_database;")
if [ -z "$CACHE_HIT" ]; then
    check_warn "No blocks read yet"
elif [ "${CACHE_HIT%.*}" -ge 99 ]; then
    check_pass "Cache hit ratio: ${CACHE_HIT}%"
elif [ "${CACHE_HIT%.*}" -ge 95 ]; then
    check_warn "Cache hit ratio: ${CACHE_HIT}% (should be >99%)"
else
    check_fail "Cache hit ratio: ${CACHE_HIT}% (LOW - investigate)"
fi
echo ""

# Check 8: Disk usage
echo "8. Disk Usage"
# PGDATA lives in a Docker volume, so df must run inside the container
DISK=$(docker exec postgres sh -c 'df -Ph "$PGDATA"' | awk 'NR==2 {gsub(/%/, "", $5); print $5, $4}')
read -r DISK_USAGE DISK_AVAIL <<< "$DISK"

if [ "$DISK_USAGE" -lt 80 ]; then
    check_pass "Disk usage: ${DISK_USAGE}% (${DISK_AVAIL} available)"
elif [ "$DISK_USAGE" -lt 90 ]; then
    check_warn "Disk usage: ${DISK_USAGE}% (${DISK_AVAIL} available) - Monitor closely"
else
    check_fail "Disk usage: ${DISK_USAGE}% (${DISK_AVAIL} available) - CRITICAL"
fi
echo ""

# Check 9: Recent errors in logs
echo "9. Recent Log Errors"
ERROR_COUNT=$(docker logs postgres --since 24h 2>&1 | awk '!/pg_isready/ && /ERROR|FATAL|PANIC/ {n++} END {print n+0}')

if [ "$ERROR_COUNT" -eq 0 ]; then
    check_pass "No errors in last 24 hours"
elif [ "$ERROR_COUNT" -lt 10 ]; then
    check_warn "$ERROR_COUNT errors in last 24 hours"
    docker logs postgres --since 24h 2>&1 | grep -v "pg_isready" | grep -i "ERROR\|FATAL\|PANIC" | tail -n5
else
    check_fail "$ERROR_COUNT errors in last 24 hours (investigate!)"
    docker logs postgres --since 24h 2>&1 | grep -v "pg_isready" | grep -i "ERROR\|FATAL\|PANIC" | tail -n10
fi
echo ""

# Check 10: Backup status (via Postgresus - manual check required)
echo "10. Backup Status"
check_warn "Check Postgresus UI manually: http://VPS_IP:3002"
echo "   Last backup should be within 24 hours"
echo ""

# Check 11: Long-running queries
echo "11. Long-Running Queries"
LONG_QUERIES=$(sql "SELECT count(*) FROM pg_stat_activity WHERE state = 'active' AND now() - query_start > interval '5 minutes';")

if [ "$LONG_QUERIES" -eq 0 ]; then
    check_pass "No queries running longer than 5 minutes"
else
    check_warn "$LONG_QUERIES queries running longer than 5 minutes"
    sql "SELECT pid, now() - query_start AS duration, left(query, 60) FROM pg_stat_activity WHERE state = 'active' AND now() - query_start > interval '5 minutes';"
fi
echo ""

# Check 12: Monitoring endpoints
echo "12. Monitoring Endpoints"
if curl -fsS http://localhost:9187/metrics | grep -Fx "pg_up 1" >/dev/null; then
    check_pass "postgres_exporter responding"
else
    check_fail "postgres_exporter not responding"
fi

if curl -fsS http://localhost:9127/metrics | grep -Fx "pgbouncer_up 1" >/dev/null; then
    check_pass "pgbouncer_exporter connected"
else
    check_fail "pgbouncer_exporter unavailable or disconnected"
fi

if curl -fsS http://localhost:9090/-/healthy | grep "Prometheus" >/dev/null; then
    check_pass "Prometheus responding"
else
    check_fail "Prometheus not responding"
fi

if curl -fsS http://localhost:3000/api/health | grep "ok" >/dev/null; then
    check_pass "Grafana responding"
else
    check_fail "Grafana not responding"
fi
echo ""

echo "========================================"
echo "Health Check Complete - $(date)"
echo "========================================"
echo ""
echo "Next actions:"
echo "  - Review any warnings or failures above"
echo "  - Check Grafana dashboard: http://VPS_IP:3000"
echo "  - Check Postgresus backups: http://VPS_IP:3002"
echo "  - Run './scripts/verify.sh' for comprehensive tests"
exit "$status"
