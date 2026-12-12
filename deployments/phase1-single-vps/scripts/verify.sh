#!/usr/bin/env bash
set -euo pipefail

# Comprehensive Verification Script
# Checks the running stack. Backup jobs are selected separately by the operator.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(dirname "$SCRIPT_DIR")"

# Compose can report running before Grafana is ready. A reused Prometheus volume may still
# report success from the previous deployment, so require a new sample from each job at setup.
targets_up() {
    local query='timestamp(up{job=~"postgres|pgbouncer|prometheus|grafana"} == 1)'
    curl -fsS --max-time 10 -G --data-urlencode "query=count(count by(job)($query >= $1))" \
        http://127.0.0.1:9090/api/v1/query | grep -E '"value":\[[0-9.]+,"4"\]' >/dev/null
}

if [ "${1:-}" = --wait-for-monitoring ]; then
    # Prometheus timestamps include fractions. Exclude samples from earlier in this same second.
    started=$(( $(date +%s) + 1 ))
    until targets_up "$started"; do
        if (( SECONDS >= 300 )); then
            echo "Monitoring startup stalled. Check Prometheus targets and docker compose logs." >&2
            exit 1
        fi
        sleep 1
    done
    exit 0
fi

GREEN='\033[0;32m'
RED='\033[0;31m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

TESTS_PASSED=0
TESTS_FAILED=0

test_section() {
    echo ""
    echo -e "${BLUE}========================================${NC}"
    echo -e "${BLUE}$1${NC}"
    echo -e "${BLUE}========================================${NC}"
}

test_pass() {
    echo -e "${GREEN}✓${NC} $1"
    ((++TESTS_PASSED))
}

test_fail() {
    echo -e "${RED}✗${NC} $1"
    ((++TESTS_FAILED))
}

test_warn() {
    echo -e "${YELLOW}⚠${NC} $1"
}

cd "$DEPLOY_DIR"
source "$DEPLOY_DIR/.env"
db=${POSTGRES_DB:-main}
admin=${POSTGRES_USER:-postgres}
sql() { docker exec postgres psql -X -v ON_ERROR_STOP=1 -U "$admin" -d "$db" -Atq -c "$1"; }
pool() { docker exec pgbouncer psql -X -v ON_ERROR_STOP=1 -h localhost -p 6432 -U "$admin" -d pgbouncer -Atq -c "$1"; }

test_section "1. Docker Environment"

# Test 1.1: Docker running
if docker info &>/dev/null; then
    test_pass "Docker daemon running"
else
    test_fail "Docker daemon not running"
    exit 1
fi

# Test 1.2: Docker Compose version
if docker compose version &>/dev/null; then
    test_pass "Docker Compose available"
else
    test_fail "Docker Compose not available"
fi

# Test 1.3: Network exists
if docker network inspect aza-pg-network &>/dev/null; then
    test_pass "aza-pg-network exists"
else
    test_fail "aza-pg-network does not exist"
fi

test_section "2. Container Status"

CONTAINERS=(postgres pgbouncer postgres-exporter pgbouncer-exporter prometheus grafana)

for container in "${CONTAINERS[@]}"; do
    if docker ps --format "{{.Names}}" | grep "^${container}$" >/dev/null; then
        test_pass "Container '$container' running"
    else
        test_fail "Container '$container' not running"
    fi
done

test_section "3. PostgreSQL Tests"

# Test 3.1: Connection
if docker exec postgres /usr/local/bin/healthcheck.sh &>/dev/null; then
    test_pass "PostgreSQL accepts connections"
else
    test_fail "PostgreSQL not accepting connections"
fi

# Test 3.2: Version
PG_VERSION=$(sql "SELECT version();")
if [[ "$PG_VERSION" == *"PostgreSQL 18"* ]]; then
    test_pass "PostgreSQL version 18 confirmed"
else
    test_fail "PostgreSQL version unexpected: $PG_VERSION"
fi

# Test 3.3: Auto-config
SHARED_BUFFERS=$(sql "SHOW shared_buffers;")
if [[ "$SHARED_BUFFERS" =~ ^[0-9]+(kB|MB|GB)$ ]]; then
    test_pass "shared_buffers configured: $SHARED_BUFFERS"
else
    test_warn "shared_buffers value unexpected: $SHARED_BUFFERS"
fi

# Test 3.4: Extensions
if sql "SHOW shared_preload_libraries" | tr ',' '\n' | grep -Fx auto_explain >/dev/null; then
    test_pass "auto_explain preloaded"
else
    test_fail "auto_explain not preloaded"
fi
EXTENSIONS=(pg_stat_statements vector timescaledb pgaudit pgsodium)
for ext in "${EXTENSIONS[@]}"; do
    if [ "$(sql "SELECT 1 FROM pg_available_extensions WHERE name='$ext'")" = 1 ]; then
        test_pass "Extension '$ext' available"
    else
        test_fail "Extension '$ext' not available"
    fi
done

# Test 3.5: Create test table
# -i: without it psql gets no stdin, runs nothing and exits 0. ON_ERROR_STOP: otherwise a failed statement still exits 0.
if docker exec -i postgres psql -X -U "$admin" -d "$db" -v ON_ERROR_STOP=1 <<'EOF' >/dev/null
CREATE TEMP TABLE verify_test (data text);
INSERT INTO pg_temp.verify_test VALUES ('test');
SELECT count(*) FROM pg_temp.verify_test;
DROP TABLE pg_temp.verify_test;
EOF
then
    test_pass "Table create/insert/drop operations work"
else
    test_fail "Table operations failed"
fi

test_section "4. PgBouncer Tests"

# Test 4.1: Connection
if docker exec pgbouncer psql -h localhost -p 6432 -U "$admin" -d "$db" -c "SELECT 1;" &>/dev/null; then
    test_pass "PgBouncer connection successful"
else
    test_fail "PgBouncer connection failed"
fi

# Test 4.2: Pool configuration
POOL_MODE=$(pool "SHOW CONFIG" | awk -F'|' '$1 == "pool_mode" {print $2}')
if [ "$POOL_MODE" = "${PGBOUNCER_POOL_MODE:-transaction}" ]; then
    test_pass "Pool mode matches configuration ($POOL_MODE)"
else
    test_fail "Unexpected pool mode ($POOL_MODE)"
fi

# Test 4.3: Pool stats
if pool "SHOW STATS" | awk -F'|' -v db="$db" '$1 == db {found=1} END {exit !found}'; then
    test_pass "Pool statistics available"
else
    test_fail "Cannot query pool statistics"
fi

test_section "5. Monitoring Tests"

# Test 5.1: postgres_exporter
if curl -fsS http://localhost:9187/metrics | grep -Fx "pg_up 1" >/dev/null; then
    test_pass "postgres_exporter reporting pg_up=1"
else
    test_fail "postgres_exporter not reporting correctly"
fi

# Test 5.2: pgbouncer_exporter
if curl -fsS http://localhost:9127/metrics | grep -Fx "pgbouncer_up 1" >/dev/null; then
    test_pass "pgbouncer_exporter responding"
else
    test_fail "pgbouncer_exporter not responding"
fi

# Test 5.3: Prometheus
if curl -fsS http://localhost:9090/-/healthy | grep "Prometheus" >/dev/null; then
    test_pass "Prometheus healthy"
else
    test_fail "Prometheus not healthy"
fi

# Test 5.4: Prometheus targets
if targets_up 0; then
    test_pass "Prometheus scrapes all four targets"
else
    test_fail "Check the four scrape targets in Prometheus"
fi

# Test 5.5: Grafana
if curl -fsS http://localhost:3000/api/health | grep "ok" >/dev/null; then
    test_pass "Grafana API responding"
else
    test_fail "Grafana not responding"
fi

test_section "6. Performance Tests"

# Test 6.1: Simple pgbench
test_warn "Running pgbench (10 second test)..."
# Use a read-only workload. Initializing pgbench replaces tables in the application database.
if PGBENCH_RESULT=$(docker exec -i postgres pgbench -n -f - -U "$admin" -c 4 -j 2 -T 10 "$db" <<< 'SELECT 1;') &&
    grep -F 'number of failed transactions: 0 ' <<< "$PGBENCH_RESULT" >/dev/null; then
    test_pass "Read-only pgbench completed: $(grep '^tps =' <<< "$PGBENCH_RESULT")"
else
    test_fail "Read-only pgbench failed"
fi

# Test 6.2: Connection pool stress test
test_warn "Testing connection pooling (50 concurrent connections)..."
clients=()
for _ in {1..50}; do
    docker exec pgbouncer psql -h localhost -p 6432 -U "$admin" -d "$db" -c "SELECT pg_sleep(0.1);" &>/dev/null &
    clients+=("$!")
done
failed=0
for client in "${clients[@]}"; do
    wait "$client" || ((++failed))
done
if [ "$failed" = 0 ] && pool "SHOW POOLS" | awk -F'|' -v db="$db" '$1 == db {found=1} END {exit !found}'; then
    test_pass "All 50 clients completed through the application pool"
else
    test_fail "Pool test failed ($failed client errors)"
fi

test_section "7. Local configuration"

# A sample file can be present without a mount or a scheduled job. Never count it as a pass.
backup_config="$DEPLOY_DIR/pgbackrest/pgbackrest.conf"
if [ -f "$backup_config" ] && grep -q "CHANGE_ME\|YOUR_" "$backup_config"; then
    test_warn "Local pgBackRest file contains placeholders. Replace them before using this repository."
fi
echo "Backups not tested. Verify the selected job and an isolated restore (docs/RUNBOOKS.md)."

# PgBouncer userlist
if [ -f "$DEPLOY_DIR/pgbouncer/userlist.txt" ]; then
    test_pass "PgBouncer userlist.txt exists"

    if grep -q "SCRAM-SHA-256" "$DEPLOY_DIR/pgbouncer/userlist.txt"; then
        test_pass "PgBouncer using SCRAM-SHA-256 authentication"
    else
        test_warn "PgBouncer userlist format unexpected"
    fi
else
    test_fail "PgBouncer userlist.txt not found"
fi

test_section "8. Security Tests"

# Test 8.1: PostgreSQL not exposed publicly
if [ "$(docker port postgres 5432/tcp)" = "127.0.0.1:5432" ]; then
    test_pass "PostgreSQL port published on loopback only"
else
    test_fail "Check PostgreSQL port bindings"
fi

# Test 8.2: Password strength
if [ -f "$DEPLOY_DIR/.env" ]; then
    if grep -q "CHANGE_ME" "$DEPLOY_DIR/.env"; then
        test_fail ".env contains CHANGE_ME placeholders"
    else
        test_pass ".env passwords updated"
    fi

    PG_PASS_LEN=${#POSTGRES_PASSWORD}
    if [ "$PG_PASS_LEN" -ge 20 ]; then
        test_pass "POSTGRES_PASSWORD length sufficient (${PG_PASS_LEN} chars)"
    else
        test_warn "POSTGRES_PASSWORD short (${PG_PASS_LEN} chars, recommend ≥32)"
    fi
fi

# Test 8.3: File permissions
# PgBouncer runs as uid 70: at mode 600 it reads the file only if it owns it
USERLIST_PERMS=$(docker exec pgbouncer stat -c "%a %u" /etc/pgbouncer/userlist.txt)
if [ "$USERLIST_PERMS" = "600 70" ]; then
    test_pass "userlist.txt permissions correct (600, owner uid 70)"
elif [ "${USERLIST_PERMS#600 }" != "$USERLIST_PERMS" ]; then
    test_fail "userlist.txt is mode 600 but owned by uid ${USERLIST_PERMS#600 }: PgBouncer (uid 70) cannot read it; chown 70:70"
else
    test_warn "userlist.txt mode/owner: $USERLIST_PERMS (should be 600 70)"
fi

test_section "9. Resource Usage"

# Test 9.1: CPU usage
CPU_USAGE=$(docker stats --no-stream --format "{{.Name}}\t{{.CPUPerc}}" postgres | awk '{print $2}' | sed 's/%//')
if [ "${CPU_USAGE%.*}" -lt 80 ]; then
    test_pass "PostgreSQL CPU usage: ${CPU_USAGE}%"
else
    test_warn "PostgreSQL CPU usage high: ${CPU_USAGE}%"
fi

# Test 9.2: Memory usage
MEM_USAGE=$(docker stats --no-stream --format "{{.Name}}\t{{.MemUsage}}" postgres | awk '{print $2}')
test_pass "PostgreSQL memory usage: $MEM_USAGE"

test_section "10. Disk I/O"

# Test 10.1: WAL directory size
WAL_SIZE=$(sql "SELECT pg_size_pretty(sum(size)) FROM pg_ls_waldir()")
test_pass "WAL directory size: $WAL_SIZE"

# One deletion on an empty table also trips this ratio. Show the estimates and vacuum history
# so the operator can judge whether the table needs attention.
DEAD_ROWS=$(sql "SELECT format('%I.%I', schemaname, relname), n_live_tup, n_dead_tup,
    greatest(last_vacuum, last_autovacuum) FROM pg_stat_user_tables
    WHERE n_dead_tup > n_live_tup ORDER BY n_dead_tup DESC, schemaname, relname;")
if [ -z "$DEAD_ROWS" ]; then
    test_pass "No table has more estimated dead rows than live rows"
else
    test_warn "More estimated dead rows than live rows. Review table | live | dead | last vacuum"
    printf '%s\n' "$DEAD_ROWS"
fi

test_section "Summary"

TOTAL_TESTS=$((TESTS_PASSED + TESTS_FAILED))
PASS_RATE=$((TESTS_PASSED * 100 / TOTAL_TESTS))

echo ""
echo "========================================="
echo "Verification Complete"
echo "========================================="
echo ""
echo "Total Tests: $TOTAL_TESTS"
echo -e "${GREEN}Passed: $TESTS_PASSED${NC}"
echo -e "${RED}Failed: $TESTS_FAILED${NC}"
echo "Pass Rate: ${PASS_RATE}%"
echo ""

if [ "$TESTS_FAILED" -eq 0 ]; then
    echo -e "${GREEN}✓ All counted tests passed. Review warnings separately. Recovery was not tested.${NC}"
    exit 0
elif [ "$PASS_RATE" -ge 90 ]; then
    echo -e "${YELLOW}⚠ Most tests passed. Review failures above.${NC}"
    exit 1
else
    echo -e "${RED}✗ Multiple failures detected. System needs attention.${NC}"
    exit 1
fi
