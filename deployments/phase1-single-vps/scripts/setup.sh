#!/usr/bin/env bash
set -euo pipefail

# aza-pg Phase 1 Setup Script
# Automates initial deployment on fresh VPS

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(dirname "$SCRIPT_DIR")"

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

log_info() {
    echo -e "${GREEN}[INFO]${NC} $1"
}

log_warn() {
    echo -e "${YELLOW}[WARN]${NC} $1"
}

log_error() {
    echo -e "${RED}[ERROR]${NC} $1"
}

# Step 1: Check prerequisites
log_info "Checking prerequisites..."
command -v docker >/dev/null || { log_error "Docker is not installed"; exit 1; }
if ! COMPOSE_VERSION=$(docker compose version --short); then
    log_error "Install the Docker Compose plugin to run 'docker compose'"
    exit 1
fi

log_info "Docker version: $(docker --version)"
log_info "Docker Compose version: $COMPOSE_VERSION"

# Step 2: Check .env file exists
if [ ! -f "$DEPLOY_DIR/.env" ]; then
    log_warn ".env file not found. Creating from .env.example..."
    if [ -f "$DEPLOY_DIR/.env.example" ]; then
        cp "$DEPLOY_DIR/.env.example" "$DEPLOY_DIR/.env"
        log_warn "IMPORTANT: Edit .env and update all CHANGE_ME values!"
        log_warn "Generate passwords with: openssl rand -base64 32"
        read -r -p "Press Enter after updating .env file..."
    else
        log_error ".env.example not found. Cannot continue."
        exit 1
    fi
fi

# Step 3: Validate .env has required variables
log_info "Validating .env configuration..."
source "$DEPLOY_DIR/.env"

required_vars=(
    "POSTGRES_PASSWORD"
    "MONITORING_PASSWORD"
    "GRAFANA_ADMIN_PASSWORD"
)

for var in "${required_vars[@]}"; do
    if [ -z "${!var:-}" ]; then
        log_error "$var is not set in .env"
        exit 1
    fi

    if [[ "${!var}" == *"CHANGE_ME"* ]]; then
        log_error "$var still contains CHANGE_ME. Please update .env with secure values."
        exit 1
    fi
done

if [ "${MONITORING_USER:-monitoring}" = "${POSTGRES_USER:-postgres}" ]; then
    log_error "MONITORING_USER must differ from POSTGRES_USER to protect the administrator password"
    exit 1
fi

log_info "All required variables are set"

# Step 4: Create Docker network
log_info "Creating Docker network 'aza-pg-network'..."
if docker network inspect aza-pg-network &>/dev/null; then
    log_info "Network already exists"
else
    docker network create --driver bridge --subnet 172.20.0.0/16 aza-pg-network
    log_info "Network created successfully"
fi

# Recover the empty directory Docker creates if someone starts PgBouncer before its credentials exist.
USERLIST="$DEPLOY_DIR/pgbouncer/userlist.txt"
if [ -d "$USERLIST" ]; then
    log_warn "Removing the directory an earlier 'docker compose up' created at pgbouncer/userlist.txt"
    rmdir "$USERLIST" # refuses a non-empty directory, so nothing an operator put there is lost
fi
# Pull images
log_info "Pulling Docker images..."
cd "$DEPLOY_DIR"
docker compose pull

# Let the configured health check reject the temporary initdb server before preparing dependent services.
log_info "Starting PostgreSQL..."
docker compose up --wait postgres

# Use one session to prepare the login and read both SCRAM entries. Keep the password out of argv and SQL text.
log_info "Preparing monitoring and PgBouncer credentials..."
USERLIST_ROWS=$(MONITORING_USER="${MONITORING_USER:-monitoring}" MONITORING_PASSWORD="$MONITORING_PASSWORD" \
    docker compose exec -T -e MONITORING_USER -e MONITORING_PASSWORD postgres \
    psql -XAtq -U "${POSTGRES_USER:-postgres}" -d postgres -v ON_ERROR_STOP=1 -v admin_user="${POSTGRES_USER:-postgres}" <<'EOF'
\getenv mon_user MONITORING_USER
\getenv mon_pass MONITORING_PASSWORD
SELECT format('CREATE ROLE %I LOGIN', :'mon_user')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = :'mon_user') \gexec
ALTER ROLE :"mon_user" WITH LOGIN PASSWORD :'mon_pass';
GRANT pg_monitor TO :"mon_user";
SELECT '"' || usename || '" "' || passwd || '"'
FROM pg_shadow WHERE usename IN (:'admin_user', :'mon_user') AND passwd LIKE 'SCRAM-SHA-256$%';
EOF
)

# Write only after the query succeeds. PgBouncer runs as uid 70 and the file contains password hashes.
if [[ "$USERLIST_ROWS" != *$'\n'* ]]; then
    log_error "PostgreSQL must have distinct administrator and monitoring logins with SCRAM passwords"
    exit 1
fi
(umask 077; printf '%s\n' "$USERLIST_ROWS" > "$USERLIST")
if ! chown 70:70 "$USERLIST"; then
    log_error "chown 70:70 pgbouncer/userlist.txt failed (needs root); PgBouncer could not read it"
    exit 1
fi
chmod 600 "$USERLIST"

log_info "PostgreSQL auto-configuration:"
docker compose exec -T postgres psql -X -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-main}" \
    -v ON_ERROR_STOP=1 -c "SELECT name, current_setting(name) FROM pg_settings
        WHERE name IN ('shared_buffers', 'max_connections', 'random_page_cost') ORDER BY name"

# On a rerun an already running pooler must reload the credentials from disk.
if [ -n "$(docker compose ps --status running -q pgbouncer)" ]; then
    docker compose restart pgbouncer
fi
log_info "Starting the remaining services..."
docker compose up --wait
log_info "Waiting for Prometheus to scrape every monitoring target..."
bash "$SCRIPT_DIR/verify.sh" --wait-for-monitoring

# Step 14: Display service status
log_info "Service status:"
docker compose ps

# Step 15: Display access information
echo ""
echo "========================================="
log_info "Setup complete! Access services:"
echo "========================================="
echo ""
echo "Grafana on the host:      http://127.0.0.1:3000"
echo "  Username:        admin"
echo "  Password:        (value from GRAFANA_ADMIN_PASSWORD in .env)"
echo ""
echo "Prometheus on the host:   http://127.0.0.1:9090"
echo ""
echo "PostgreSQL (internal only):"
echo "  Host:            postgres on the Compose network, 127.0.0.1 on the host"
echo "  Port:            5432"
echo "  Database:        ${POSTGRES_DB:-main}"
echo "  User:            ${POSTGRES_USER:-postgres}"
echo "  Password:        (value from POSTGRES_PASSWORD in .env)"
echo ""
echo "PgBouncer (recommended for all connections):"
echo "  Host:            pgbouncer"
echo "  Port:            6432"
echo "  Connection:      postgresql://${POSTGRES_USER:-postgres}:PASSWORD@pgbouncer:6432/${POSTGRES_DB:-main}"
echo ""
echo "========================================="
echo ""

log_info "Next steps:"
echo "  1. Open the provisioned PostgreSQL + PgBouncer Overview dashboard in Grafana"
echo "  2. Configure and verify the backup method this workload needs (docs/ARCHITECTURE.md, Backup Strategy)"
echo "  3. Configure your microservices to connect via PgBouncer"
echo "  4. Run ./scripts/health-check.sh daily to monitor system"
echo ""

log_info "Run './scripts/verify.sh' to perform comprehensive health checks"
