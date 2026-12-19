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

admin=${POSTGRES_USER:-postgres}
monitor=${MONITORING_USER:-monitoring}
if [[ "$admin" == "$monitor" || "$admin" == aza_pool_lookup || "$monitor" == aza_pool_lookup ]]; then
    log_error "POSTGRES_USER, MONITORING_USER and aza_pool_lookup must be distinct"
    exit 1
fi
if [[ $# != 0 && ( $# != 2 || $1 != --credentials-only || $2 == -* ) ]]; then
    log_error "Usage: setup.sh [--credentials-only POSTGRES_CONTAINER]"
    exit 1
fi

log_info "All required variables are set"

cd "$DEPLOY_DIR"

prepare_credentials() (
    # Replace the private file only after the transaction succeeds. A failed rerun must never truncate a live mount.
    umask 077
    if [[ -d pgbouncer/lookup.txt ]]; then
        log_error "Expected a file at pgbouncer/lookup.txt. Move the directory aside before setup."
        exit 1
    fi
    credential=$(mktemp pgbouncer/.lookup.XXXXXXXX)
    trap 'rm -f "$credential"' EXIT
    # Check ownership before rotating anything in PostgreSQL.
    chown 70:70 "$credential"
    MONITORING_USER="$monitor" MONITORING_PASSWORD="$MONITORING_PASSWORD" \
        docker exec -i -e MONITORING_USER -e MONITORING_PASSWORD "$1" \
        psql -XAtq -U "$admin" -d "${POSTGRES_DB:-main}" -v ON_ERROR_STOP=1 -v admin_user="$admin" \
        < pgbouncer/credentials.psql > "$credential"
    test -s "$credential"
    mv -f "$credential" pgbouncer/lookup.txt
)

if [[ ${1:-} == --credentials-only ]]; then
    prepare_credentials "${2:?Specify the running PostgreSQL container}"
    log_info "Recreate PgBouncer to mount the new lookup credential."
    exit 0
fi

# Step 4: Create Docker network
log_info "Creating Docker network 'aza-pg-network'..."
if ipv6=$(docker network inspect aza-pg-network --format '{{.EnableIPv6}}' 2>/dev/null); then
    log_info "Network already exists"
    if [[ "$ipv6" == true ]]; then
        log_warn "PgBouncer may try IPv6 for IPv4-only PostgreSQL. See docs/DEPLOYMENT.md §3.1 before changing a shared network."
    fi
else
    docker network create --driver bridge --ipv6=false --subnet 172.20.0.0/16 aza-pg-network
    log_info "Network created successfully"
fi

# Pull images
log_info "Pulling Docker images..."
docker compose pull

# Let the configured health check reject the temporary initdb server before preparing dependent services.
log_info "Starting PostgreSQL..."
docker compose up --wait postgres

log_info "Preparing monitoring and PgBouncer credentials..."
prepare_credentials "$(docker compose ps -q postgres)"

log_info "PostgreSQL auto-configuration:"
docker compose exec -T postgres psql -X -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-main}" \
    -v ON_ERROR_STOP=1 -c "SELECT name, current_setting(name) FROM pg_settings
        WHERE name IN ('shared_buffers', 'max_connections', 'random_page_cost') ORDER BY name"

# A running pooler still has the old file mounted after the atomic rename.
docker compose up -d --no-deps --force-recreate --wait pgbouncer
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
