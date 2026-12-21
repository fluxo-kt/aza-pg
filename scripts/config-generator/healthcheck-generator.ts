/**
 * Healthcheck Generator
 * Generates healthcheck script from manifest to eliminate duplication
 * and ensure version-specific validation
 */

import type { ManifestEntry } from "../extensions/manifest-data";
import { preloadLibraryName } from "./manifest-loader";

/**
 * Generate healthcheck script that verifies initialization state
 *
 * Design principles:
 * 1. Version-specific: Expected extensions baked into healthcheck
 * 2. Ground truth: Verifies actual extension state, not just init status
 * 3. Audit context: Uses status table for detailed error reporting when available
 * 4. Edge-case resilient: Works correctly for restores, replicas, upgrades
 *
 * @param extensionsToEnable - Array of manifest entries for auto-created extensions
 * @returns Healthcheck shell script content
 */
export function generateHealthcheckScript(extensionsToEnable: ManifestEntry[]): string {
  const lines: string[] = [];
  // Each extension with the library it needs preloaded: init cannot create it when the operator's
  // POSTGRES_SHARED_PRELOAD_LIBRARIES leaves that library out, so the check skips it then.
  const expected = extensionsToEnable.map(
    (e) => `${e.name}:${e.runtime?.sharedPreload ? preloadLibraryName(e) : ""}`
  );

  lines.push("#!/bin/bash");
  lines.push("# Enhanced PostgreSQL healthcheck with functional validation");
  lines.push("# AUTO-GENERATED from extensions manifest");
  lines.push("#");
  lines.push("# Design: Verifies actual database state matches THIS version's expectations");
  lines.push("# - Works correctly after database restores (verifies actual extensions)");
  lines.push("# - Works correctly on replicas (inherited state is validated)");
  lines.push("# - Uses status table for diagnostic context when available");
  lines.push("");
  lines.push("set -euo pipefail");
  lines.push("");
  lines.push(
    "# Check as the superuser, in the database initdb created and the init scripts filled, resolved like the official"
  );
  lines.push(
    "# entrypoint's file_env: each variable, else its *_FILE's content; POSTGRES_USER defaults to postgres, POSTGRES_DB to"
  );
  lines.push(
    "# the user. An operator's own PGUSER/PGDATABASE is overridden: the extensions live only in POSTGRES_DB, and"
  );
  lines.push("# shared_preload_libraries is superuser-only.");
  lines.push("env_or_file() {");
  lines.push('    local file_var="${1}_FILE"');
  lines.push(
    '    if [ -n "${!1:-}" ]; then printf \'%s\' "${!1}"; elif [ -n "${!file_var:-}" ]; then cat "${!file_var}"; fi'
  );
  lines.push("}");
  lines.push('PGUSER="$(env_or_file POSTGRES_USER)"');
  lines.push('export PGUSER="${PGUSER:-postgres}"');
  lines.push('PGDATABASE="$(env_or_file POSTGRES_DB)"');
  lines.push('export PGDATABASE="${PGDATABASE:-$PGUSER}"');
  lines.push("");

  // Version-specific expectations (baked in from manifest)
  lines.push(
    "# Extensions this aza-pg version precreates (from manifest), each as name:preload-library (empty: needs none)"
  );
  lines.push(`EXPECTED_EXTENSIONS=(${expected.map((e) => `"${e}"`).join(" ")})`);
  lines.push("");

  // Tier 0: the official entrypoint's temporary initdb server answers queries before the final server starts.
  lines.push(
    "# On a new data directory the official entrypoint runs initdb and the init scripts against a temporary server that"
  );
  lines.push(
    "# accepts socket connections and queries, then stops it and starts the final one by replacing itself with it (exec)."
  );
  lines.push(
    "# The auto-config shell sources upstream; tini retains the wrapper's name even after exec postgres."
  );
  lines.push(
    "# Inspect shell processes only, so the supervisor's arguments cannot keep a ready server unhealthy."
  );
  lines.push("for command in /proc/[0-9]*/cmdline; do");
  lines.push('    IFS= read -r -d "" interpreter < "$command" || continue');
  lines.push('    case "$interpreter" in bash|*/bash|sh|*/sh) ;; *) continue ;; esac');
  lines.push("    if grep -qsaE '/docker-(auto-config-)?entrypoint[.]sh' \"$command\"; then");
  lines.push(
    '        echo "FAIL: initialization still running (entrypoint has not started the final server)" >&2'
  );
  lines.push("        exit 1");
  lines.push("    fi");
  lines.push("done");
  lines.push("");

  // A successful catalog query already proves connectivity and query execution.
  // Keep the entire check on one backend so every step shares one admin slot.
  lines.push(
    'export PGCONNECT_TIMEOUT="${PGCONNECT_TIMEOUT:-3}"',
    'if ! result=$(psql -XqAt -v ON_ERROR_STOP=1 -v expected="${EXPECTED_EXTENSIONS[*]}" -v role="${POSTGRES_ROLE:-primary}" <<\'SQL\'',
    String.raw`SELECT to_regclass('pg_aza_status') IS NOT NULL AS has_status \gset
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
SQL`,
    "); then",
    '    echo "FAIL: PostgreSQL health query failed" >&2',
    "    exit 1",
    "fi",
    'case "$result" in',
    "    OK) ;;",
    '    WARNING:*) echo "$result" >&2 ;;',
    '    FAIL:*) echo "$result" >&2; exit 1 ;;',
    '    *) echo "FAIL: Unexpected PostgreSQL health query result" >&2; exit 1 ;;',
    "esac"
  );

  return lines.join("\n");
}
