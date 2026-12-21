#!/bin/bash
# Enhanced PostgreSQL healthcheck with functional validation
# AUTO-GENERATED from extensions manifest
#
# Design: Verifies actual database state matches THIS version's expectations
# - Works correctly after database restores (verifies actual extensions)
# - Works correctly on replicas (inherited state is validated)
# - Uses status table for diagnostic context when available

set -euo pipefail

# Check as the superuser, in the database initdb created and the init scripts filled, resolved like the official
# entrypoint's file_env: each variable, else its *_FILE's content; POSTGRES_USER defaults to postgres, POSTGRES_DB to
# the user. An operator's own PGUSER/PGDATABASE is overridden: the extensions live only in POSTGRES_DB, and
# shared_preload_libraries is superuser-only.
env_or_file() {
    local file_var="${1}_FILE"
    if [ -n "${!1:-}" ]; then printf '%s' "${!1}"; elif [ -n "${!file_var:-}" ]; then cat "${!file_var}"; fi
}
PGUSER="$(env_or_file POSTGRES_USER)"
export PGUSER="${PGUSER:-postgres}"
PGDATABASE="$(env_or_file POSTGRES_DB)"
export PGDATABASE="${PGDATABASE:-$PGUSER}"

# Extensions this aza-pg version precreates (from manifest), each as name:preload-library (empty: needs none)
EXPECTED_EXTENSIONS=("pg_cron:pg_cron" "pg_net:pg_net" "pg_stat_monitor:pg_stat_monitor" "pg_stat_statements:pg_stat_statements" "pg_trgm:" "pgaudit:pgaudit" "pgmq:" "pgsodium:pgsodium" "plpgsql:" "supabase_vault:supabase_vault" "timescaledb:timescaledb" "vector:" "vectorscale:")

# On a new data directory the official entrypoint runs initdb and the init scripts against a temporary server that
# accepts socket connections and queries, then stops it and starts the final one by replacing itself with it (exec).
# The auto-config shell sources upstream; tini retains the wrapper's name even after exec postgres.
# Inspect shell processes only, so the supervisor's arguments cannot keep a ready server unhealthy.
for command in /proc/[0-9]*/cmdline; do
    IFS= read -r -d "" interpreter < "$command" || continue
    case "$interpreter" in bash|*/bash|sh|*/sh) ;; *) continue ;; esac
    if grep -qsaE '/docker-(auto-config-)?entrypoint[.]sh' "$command"; then
        echo "FAIL: initialization still running (entrypoint has not started the final server)" >&2
        exit 1
    fi
done

export PGCONNECT_TIMEOUT="${PGCONNECT_TIMEOUT:-3}"
if ! result=$(psql -XqAt -v ON_ERROR_STOP=1 -v expected="${EXPECTED_EXTENSIONS[*]}" -v role="${POSTGRES_ROLE:-primary}" <<'SQL'
SELECT to_regclass('pg_aza_status') IS NOT NULL AS has_status \gset
-- Restores may lack the status table or any rows. Only reference it when present.
\set state unknown
\set failed none
\if :has_status
  -- Aggregate the latest row so an empty history still supplies one row to gset.
  SELECT coalesce(max(status), 'unknown') AS state,
         coalesce(max(array_to_string(failed_extensions, ', ')), 'none') AS failed
  FROM (SELECT status, failed_extensions FROM pg_aza_status ORDER BY init_timestamp DESC LIMIT 1) latest
  \gset
\endif

-- Init skips extensions whose required library the operator omitted.
WITH expected AS (
  SELECT split_part(pair, ':', 1) AS name, split_part(pair, ':', 2) AS library
  FROM unnest(string_to_array(:'expected', ' ')) AS pair
), checked AS (
  SELECT name FROM expected
  WHERE library = '' OR library = ANY(string_to_array(replace(current_setting('shared_preload_libraries'), ' ', ''), ','))
)
SELECT CASE
  WHEN count(*) > count(extname) THEN
    format('FAIL: Missing %s/%s expected extensions: %s. Check initialization, restore and version. Init status: %s, Failed: %s',
           count(*) - count(extname), count(*),
           string_agg(name, ' ') FILTER (WHERE extname IS NULL), :'state', :'failed')
  WHEN :'state' = 'in_progress' THEN 'FAIL: Initialization still in progress (not yet complete)'
  WHEN :'state' = 'failed' THEN 'FAIL: Initialization failed. Failed extensions: ' || :'failed'
  WHEN :'role' <> 'replica' AND pg_is_in_recovery() THEN 'FAIL: Database in recovery mode but configured as primary/single-node'
  WHEN :'state' = 'partial' THEN 'WARNING: Initialization partially failed. Some extensions missing: ' || :'failed'
  ELSE 'OK'
END
FROM checked LEFT JOIN pg_extension ON extname = name;
SQL
); then
    echo "FAIL: PostgreSQL health query failed" >&2
    exit 1
fi
case "$result" in
    OK) ;;
    WARNING:*) echo "$result" >&2 ;;
    FAIL:*) echo "$result" >&2; exit 1 ;;
    *) echo "FAIL: Unexpected PostgreSQL health query result" >&2; exit 1 ;;
esac