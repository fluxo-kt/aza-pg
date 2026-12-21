#!/bin/bash
# Edit healthcheck.sh.template and the extensions manifest, then run bun run generate.
# Restored and replicated databases must satisfy this image's extension requirements
# even when the original initialization history is absent.

set -euo pipefail

# Check as the superuser, in the database initdb created and the init scripts filled, resolved like the official
# entrypoint's file_env: each variable, else its *_FILE's content; POSTGRES_USER defaults to postgres, POSTGRES_DB to
# the user. An operator's own PGUSER/PGDATABASE is overridden: the extensions live only in POSTGRES_DB, and
# shared_preload_libraries is superuser-only.
PGUSER=${POSTGRES_USER:-}
if [[ -z $PGUSER && -n ${POSTGRES_USER_FILE:-} ]]; then
    PGUSER=$(cat -- "$POSTGRES_USER_FILE")
fi
export PGUSER="${PGUSER:-postgres}"
PGDATABASE=${POSTGRES_DB:-}
if [[ -z $PGDATABASE && -n ${POSTGRES_DB_FILE:-} ]]; then
    PGDATABASE=$(cat -- "$POSTGRES_DB_FILE")
fi
export PGDATABASE="${PGDATABASE:-$PGUSER}"

# The temporary server answers SQL and can itself be adopted by tini. Only after
# exec is postgres the sole child. Avoid scanning every backend on each check.
initializing() {
    local children=/proc/1/task/1/children command interpreter
    if [[ -r $children && $(</proc/1/comm) == tini && $(<"$children") =~ ^([0-9]+)[[:space:]]*$ ]] &&
       IFS= read -r -d '' interpreter < "/proc/${BASH_REMATCH[1]}/cmdline" &&
       [[ $interpreter == postgres ]]; then
        return 1
    fi

    # Other supervisors and kernels may not expose that layout. Only shells
    # count here because tini retains the entrypoint path even after exec.
    for command in /proc/[0-9]*/cmdline; do
        IFS= read -r -d '' interpreter < "$command" || continue
        case "$interpreter" in bash|*/bash|sh|*/sh) ;; *) continue ;; esac
        if grep -qsaE '/docker-(auto-config-)?entrypoint[.]sh' "$command"; then return 0; fi
    done
    return 1
}
if initializing; then
    echo "FAIL: initialization still running (entrypoint has not started the final server)" >&2
    exit 1
fi

# The catalog query proves connectivity and execution in one administrator session.
export PGCONNECT_TIMEOUT="${PGCONNECT_TIMEOUT:-3}"
if ! result=$(psql -XqAt -v ON_ERROR_STOP=1 -v role="${POSTGRES_ROLE:-primary}" <<'SQL'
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
WITH expected(name, library) AS (
  VALUES
    (E'pg_cron', E'pg_cron'),
    (E'pg_net', E'pg_net'),
    (E'pg_stat_monitor', E'pg_stat_monitor'),
    (E'pg_stat_statements', E'pg_stat_statements'),
    (E'pg_trgm', NULL),
    (E'pgaudit', E'pgaudit'),
    (E'pgmq', NULL),
    (E'pgsodium', E'pgsodium'),
    (E'plpgsql', NULL),
    (E'supabase_vault', E'supabase_vault'),
    (E'timescaledb', E'timescaledb'),
    (E'vector', NULL),
    (E'vectorscale', NULL)
), checked AS (
  SELECT name FROM expected
  WHERE library IS NULL OR library = ANY(string_to_array(replace(current_setting('shared_preload_libraries'), ' ', ''), ','))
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
