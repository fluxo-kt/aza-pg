#!/bin/bash
# Edit healthcheck.sh.template and the extensions manifest, then run bun run generate.
# Restored and replicated databases must satisfy this image's extension requirements
# even when the original initialization history is absent.

set -euo pipefail

# Check as the superuser, in the database initdb created and the init scripts filled, resolved like the official
# entrypoint's file_env: each variable, else its *_FILE's content; POSTGRES_USER defaults to postgres, POSTGRES_DB to
# the user. Override PGUSER/PGDATABASE because the extensions live in POSTGRES_DB.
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

# A client service or numeric address can redirect even an explicit socket
# to a healthy peer. Keep the container's PGHOST and PGPORT authoritative.
unset PGSERVICE PGHOSTADDR
export PGCONNECT_TIMEOUT="${PGCONNECT_TIMEOUT:-3}"
# Killing psql can leave its backend waiting for a maintenance lock in an admin
# slot. Bound that wait on the server within the five-second container check,
# allowing three seconds to connect and one for scheduling and query execution.
# An application schema ahead of pg_catalog can supply its own pg_extension.
export PGOPTIONS="${PGOPTIONS:+$PGOPTIONS }-c lock_timeout=1s -c search_path=pg_catalog"
if ! result=$(psql -XqAt -v ON_ERROR_STOP=1 -v role="${POSTGRES_ROLE:-primary}" <<'SQL'
-- Restores may lack history. A changed search path must never hide a failed
-- initialization or substitute an application table with the same name.
SELECT to_regclass('public.pg_aza_status') IS NOT NULL AS has_status \gset

-- PostgreSQL resolves quoted names and paths. Match the loaded file because
-- module_name can be absent (pg_cron) or different (timescaledb-loader).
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
), extensions AS (
  SELECT count(*) AS total, count(*) - count(extname) AS missing,
         string_agg(name, ' ') FILTER (WHERE extname IS NULL) AS names
  FROM expected LEFT JOIN pg_extension ON extname = name
  WHERE library IS NULL OR library || '.so' IN (SELECT file_name FROM pg_catalog.pg_get_loaded_modules())
), latest AS (
  -- Read history in the same snapshot as the catalog. Only the existence
  -- check must run first because PostgreSQL resolves tables before execution.
  \if :has_status
    SELECT status, coalesce(array_to_string(failed_extensions, ', '), 'none') AS failed
    FROM public.pg_aza_status ORDER BY init_timestamp DESC LIMIT 1
  \else
    SELECT NULL AS status, NULL AS failed
  \endif
)
SELECT CASE
  WHEN missing > 0 THEN
    format('FAIL: Missing %s/%s expected extensions: %s. Check initialization, restore and version. Init status: %s, Failed: %s',
           missing, total, names, coalesce(status, 'unknown'), coalesce(failed, 'none'))
  WHEN status = 'in_progress' THEN 'FAIL: Initialization still in progress (not yet complete)'
  WHEN status = 'failed' THEN 'FAIL: Initialization failed. Failed extensions: ' || failed
  WHEN :'role' <> 'replica' AND pg_is_in_recovery() THEN 'FAIL: Database in recovery mode but configured as primary/single-node'
  WHEN status = 'partial' THEN 'WARNING: Initialization partially failed. Some extensions missing: ' || failed
  ELSE 'OK'
END
FROM extensions LEFT JOIN latest ON true;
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
