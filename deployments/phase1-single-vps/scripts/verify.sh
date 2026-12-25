#!/usr/bin/env bash
set -euo pipefail

# Comprehensive Verification Script
# Checks the running stack. Backup jobs are selected separately by the operator.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(dirname "$SCRIPT_DIR")"

# Compose can report running before Grafana is ready. A reused Prometheus volume may still
# report success from the previous deployment, so require a new sample from each job at setup.
targets_up() {
    # timestamp(up == 1) dates the comparison. Filter the original scrape time instead.
    # Exporters can respond successfully even when their database login fails.
    local connected='up{job=~"prometheus|grafana"}
        or pg_up{job="postgres"} == 1
        or pgbouncer_up{job="pgbouncer"} == 1'
    local ready="timestamp(up) >= $1 and up == 1 and ($connected)"
    curl -fsS --max-time 10 -G --data-urlencode "query=count(count by(job)($ready))" \
        http://127.0.0.1:9090/api/v1/query | grep -E '"value":\[[0-9.]+,"4"\]' >/dev/null
}

case "$#:${1:-}" in
0:|1:--benchmark) ;;
1:--wait-for-monitoring)
    # Prometheus timestamps include fractions. Exclude samples from earlier in this same second.
    started=$(( $(date +%s) + 1 ))
    until targets_up "$started"; do
        if (( SECONDS >= 300 )); then
            echo "Check Prometheus targets, pg_up and pgbouncer_up. For login errors run docker compose logs postgres-exporter pgbouncer-exporter." >&2
            exit 1
        fi
        sleep 1
    done
    exit 0
    ;;
*) echo "Usage: $0 [--benchmark | --wait-for-monitoring]" >&2; exit 2 ;;
esac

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

if ! running=$(docker ps --filter status=running --format '{{.Names}}'); then
    test_fail "Cannot list running containers. Check Docker access."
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

for container in postgres pgbouncer postgres-exporter pgbouncer-exporter prometheus grafana; do
    if grep -Fxq "$container" <<< "$running"; then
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
if [[ "$PG_VERSION" == *"PostgreSQL 19"* ]]; then
    test_pass "PostgreSQL version 19 confirmed"
else
    test_fail "PostgreSQL version unexpected: $PG_VERSION"
fi

SHARED_BUFFERS=$(sql "SHOW shared_buffers;")
echo "shared_buffers: $SHARED_BUFFERS"

# Test 3.4: Extensions
if sql "SHOW shared_preload_libraries" | tr ',' '\n' | grep -Fx auto_explain >/dev/null; then
    test_pass "auto_explain preloaded"
else
    test_fail "auto_explain not preloaded"
fi
missing=$(sql "SELECT string_agg(ext, ', ') FROM unnest(ARRAY[
    'pg_stat_statements', 'vector', 'timescaledb', 'pgaudit', 'pgsodium'
]) ext WHERE NOT EXISTS (SELECT FROM pg_available_extensions WHERE name = ext)")
if [ -n "$missing" ]; then
    test_fail "Missing PostgreSQL extensions: $missing"
else
    test_pass "Required PostgreSQL extensions available"
fi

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
    test_pass "Prometheus scrapes all four targets and both exporters are connected"
else
    test_fail "Check Prometheus targets, pg_up and pgbouncer_up"
fi

# Test 5.5: Grafana
if curl -fsS http://localhost:3000/api/health | grep "ok" >/dev/null; then
    test_pass "Grafana API responding"
else
    test_fail "Grafana not responding"
fi

test_section "6. Performance Tests"

if [[ ${1:-} == --benchmark ]]; then
    echo "Running pgbench (10 second test)..."
    # Initializing pgbench replaces tables in the application database.
    if result=$(docker exec -i -e LC_ALL=C postgres pgbench --exit-on-abort -n -f - -U "$admin" -c 4 -j 2 -T 10 "$db" <<< 'SELECT 1;') &&
        grep -Eq '^number of transactions actually processed: [1-9]' <<< "$result" &&
        grep -Fq 'number of failed transactions: 0 ' <<< "$result"; then
        test_pass "Read-only pgbench completed: $(grep '^tps =' <<< "$result")"
    else
        test_fail "Read-only pgbench failed"
        printf '%s\n' "$result"
    fi
fi

# Test 6.2: Connection pool stress test
clients=50
# Hold a backend briefly per client to exercise queuing. Serialization failures can exit 0 even with no completions.
if result=$(PGPASSWORD="$POSTGRES_PASSWORD" docker exec -i -e PGPASSWORD -e LC_ALL=C postgres \
    pgbench --exit-on-abort -n -f - -h pgbouncer -p 6432 -U "$admin" -c "$clients" -t 1 "$db" <<< 'SELECT pg_sleep(0.1);') &&
    grep -Fxq "number of transactions actually processed: $clients/$clients" <<< "$result" &&
    pool "SHOW POOLS" | awk -F'|' -v db="$db" '$1 == db {found=1} END {exit !found}'; then
    test_pass "All $clients clients completed through the application pool"
else
    test_fail "Expected $clients successful transactions through the $db pool"
    printf '%s\n' "$result"
fi

test_section "7. Local configuration"

# A sample file can be present without a mount or a scheduled job. Never count it as a pass.
backup_config="$DEPLOY_DIR/pgbackrest/pgbackrest.conf"
if [ -f "$backup_config" ] && grep -q "CHANGE_ME\|YOUR_" "$backup_config"; then
    test_warn "Local pgBackRest file contains placeholders. Replace them before using this repository."
fi
echo "Backups not tested. Verify the selected job and an isolated restore (docs/RUNBOOKS.md)."

# A forced backend login can make SELECT 1 pass while granting a monitoring client administrator access.
monitor=${MONITORING_USER:-monitoring}
if identity=$(PGPASSWORD="$MONITORING_PASSWORD" docker exec -e PGPASSWORD postgres \
    psql -XAtq -h pgbouncer -p 6432 -U "$monitor" -d "$db" -c 'SELECT current_user') &&
    [ "$identity" = "$monitor" ]; then
    test_pass "PgBouncer preserves the monitoring role"
else
    test_fail "Monitoring login through PgBouncer failed or used a different role"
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
if [ "$(docker exec pgbouncer stat -c "%a %u" /etc/pgbouncer/lookup.txt)" = "600 70" ]; then
    test_pass "Lookup password is private to PgBouncer"
else
    test_fail "Set pgbouncer/lookup.txt to mode 600 and owner 70:70"
fi

test_section "9. Resource Usage"

usage=$(docker stats --no-stream --format '{{.CPUPerc}} {{.MemUsage}}' postgres)
read -r cpu memory <<< "$usage"
echo "PostgreSQL CPU $cpu, memory $memory"
if (( ${cpu%%[.%]*} >= 80 )); then
    test_warn "PostgreSQL CPU usage high: $cpu"
fi

test_section "10. Disk I/O"

# Test 10.1: WAL directory size
sql "SELECT 'WAL directory size: ' || pg_size_pretty(sum(size)) FROM pg_ls_waldir()"

# One deletion on an empty table also trips this ratio. Show the estimates and vacuum history
# so the operator can judge whether the table needs attention.
DEAD_ROWS=$(sql "SELECT format('%I.%I', schemaname, relname), n_live_tup, n_dead_tup,
    greatest(last_vacuum, last_autovacuum) FROM pg_stat_user_tables
    WHERE n_dead_tup > n_live_tup ORDER BY n_dead_tup DESC, schemaname, relname;")
if [ -n "$DEAD_ROWS" ]; then
    echo "More estimated dead rows than live rows. Review table | live | dead | last vacuum"
    printf '%s\n' "$DEAD_ROWS"
fi

test_section "Summary"

echo -e "${GREEN}Passed: $TESTS_PASSED${NC}"
echo -e "${RED}Failed: $TESTS_FAILED${NC}"
echo "Review warnings separately. Recovery was not tested."
[ "$TESTS_FAILED" -eq 0 ]
