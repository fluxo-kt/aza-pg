#!/usr/bin/env bash
set -euo pipefail

# aza-pg Phase 1 Setup Script for Coolify
# Validates configs and prints deployment checklist - does NOT run docker compose
# (Coolify manages container lifecycle)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(dirname "$SCRIPT_DIR")"

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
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

log_step() {
    echo -e "${BLUE}[STEP]${NC} $1"
}

echo ""
echo "========================================="
echo "aza-pg Coolify Setup Validator"
echo "========================================="
echo ""

# Step 1: Check .env file exists
log_step "Checking .env configuration..."
if [ ! -f "$DEPLOY_DIR/.env" ]; then
    if [ -f "$DEPLOY_DIR/.env.example" ]; then
        log_info "Creating .env from .env.example..."
        cp "$DEPLOY_DIR/.env.example" "$DEPLOY_DIR/.env"
        log_warn "IMPORTANT: Edit .env and update all CHANGE_ME values!"
        log_warn "Generate passwords with: openssl rand -base64 32"
        echo ""
        log_error "Please edit .env file, then re-run this script."
        exit 1
    else
        log_error ".env.example not found. Cannot continue."
        exit 1
    fi
fi

# Step 2: Validate .env has required variables
log_info "Validating .env configuration..."
# shellcheck source=/dev/null
source "$DEPLOY_DIR/.env"

required_vars=(
    "POSTGRES_PASSWORD"
    "MONITORING_PASSWORD"
    "GRAFANA_ADMIN_PASSWORD"
)

errors=0
for var in "${required_vars[@]}"; do
    if [ -z "${!var:-}" ]; then
        log_error "$var is not set in .env"
        errors=$((errors + 1))
    elif [[ "${!var}" == *"CHANGE_ME"* ]]; then
        log_error "$var still contains CHANGE_ME. Please update .env with secure values."
        errors=$((errors + 1))
    else
        log_info "$var ✓"
    fi
done

if [ $errors -gt 0 ]; then
    echo ""
    log_error "$errors configuration errors found. Fix .env and re-run."
    exit 1
fi

log_info "All required variables are set ✓"
echo ""

if [ ! -r "$DEPLOY_DIR/pgbouncer/credentials.psql" ]; then
    log_error "Copy the pgbouncer directory alongside scripts before provisioning."
    exit 1
fi

# Step 4: Check Prometheus config
log_step "Checking Prometheus configuration..."
if [ -f "$DEPLOY_DIR/prometheus/prometheus.yml" ]; then
    log_info "prometheus/prometheus.yml exists ✓"
else
    log_warn "prometheus/prometheus.yml not found"
fi

# Step 5: Check Grafana provisioning
log_step "Checking Grafana configuration..."
if [ -d "$DEPLOY_DIR/grafana/provisioning" ]; then
    log_info "grafana/provisioning/ exists ✓"
else
    log_warn "grafana/provisioning/ not found"
fi

echo ""
echo "========================================="
log_info "Configuration validation complete!"
echo "========================================="
echo ""

# Print Coolify deployment checklist
echo -e "${BLUE}COOLIFY DEPLOYMENT CHECKLIST${NC}"
echo ""
echo "1. CREATE NETWORK in Coolify:"
echo "   • Go to: Networks → Create"
echo "   • Name: aza-pg-network"
echo "   • Subnet: 172.20.0.0/16, IPv4 only to match the PostgreSQL listener"
echo ""
echo "2. DEPLOY POSTGRESQL:"
echo "   • Go to: Services → + Create"
echo "   • Select: Docker Compose"
echo "   • Paste docker-compose.yml postgres service section"
echo "   • Environment variables (from .env):"
for var in POSTGRES_PASSWORD POSTGRES_DB POSTGRES_USER POSTGRES_MEMORY POSTGRES_WORKLOAD_TYPE POSTGRES_STORAGE_TYPE POSTGRES_ACTIVE_CONNECTIONS_PERCENT POSTGRES_IMAGE; do
    if [ -n "${!var:-}" ]; then
        echo "     - $var"
    fi
done
echo "   • Connect to network: aza-pg-network"
echo "   • Deploy"
echo ""
echo "3. PREPARE MONITORING AND POOL ACCESS on the host after PostgreSQL is healthy:"
echo "   • From the deployment directory with matching .env, substitute the actual container name:"
echo "     sudo ./scripts/setup.sh --credentials-only postgres"
echo ""
echo "4. Mount pgbouncer/lookup.txt read-only for uid 70. Keep both Compose configs."
echo ""
echo "5. DEPLOY PGBOUNCER:"
echo "   • Recreate PgBouncer on every credential rotation"
echo "   • Connect to network: aza-pg-network"
echo ""
echo "6. DEPLOY MONITORING STACK:"
echo "   • Deploy postgres-exporter, pgbouncer-exporter"
echo "   • Deploy Prometheus with prometheus.yml config"
echo "   • Deploy Grafana with provisioning directory"
echo "   • All on network: aza-pg-network"
echo ""
echo "7. VERIFY DEPLOYMENT:"
echo "   • Check all services are healthy in Coolify UI"
echo "   • Access Grafana via Coolify proxy"
echo "   • Import PostgreSQL dashboard (ID: 14114)"
echo ""
echo "========================================="
echo ""
log_info "Environment values to copy into Coolify:"
echo ""
echo "Copy POSTGRES_PASSWORD, MONITORING_PASSWORD and GRAFANA_ADMIN_PASSWORD privately from .env."
echo "POSTGRES_DB=${POSTGRES_DB:-main}"
echo "POSTGRES_USER=${POSTGRES_USER:-postgres}"
echo "POSTGRES_MEMORY=${POSTGRES_MEMORY:-5120}"
echo "POSTGRES_WORKLOAD_TYPE=${POSTGRES_WORKLOAD_TYPE:-web}"
echo "POSTGRES_STORAGE_TYPE=${POSTGRES_STORAGE_TYPE:-ssd}"
echo "POSTGRES_ACTIVE_CONNECTIONS_PERCENT=${POSTGRES_ACTIVE_CONNECTIONS_PERCENT:-100}"
echo "MONITORING_USER=${MONITORING_USER:-monitoring}"
[ -n "${POSTGRES_IMAGE:-}" ] && echo "POSTGRES_IMAGE=${POSTGRES_IMAGE}"
echo ""
echo "========================================="
log_info "For bare VPS deployment (without Coolify), use: ./scripts/setup.sh"
echo ""
