#!/bin/bash
# aza-pg-major-upgrade OLD_PGDATA NEW_PGDATA PENDING_FILE: upgrades a data directory made by the previous release's PostgreSQL
# major into NEW_PGDATA (empty or absent) with pg_upgrade, run as the server user. Only the entrypoint calls it, when it
# finds an older-major cluster beside an empty PGDATA, passing the server settings it owns (below).
#
# The old server comes from the release pinned in MANIFEST_METADATA.previousImage. Every store path of it that this
# image lacks is a symlink into $STORE (nix/image.nix); this script fills $STORE from that release's layers, so the
# old binaries run from their own absolute /nix/store paths although postgres cannot write the store.
# Data safety: keep startup fenced until transfer and cluster finalization finish. A caught pg_upgrade failure
# before post-transfer startup rolls back; with --link, the previous cluster is unsafe once the new server starts.
set -euo pipefail

: "${1:?usage: aza-pg-major-upgrade OLD_PGDATA NEW_PGDATA PENDING_FILE}" "${2:?missing NEW_PGDATA}" "${3:?missing PENDING_FILE}"
old_data=$1 new_data=$2 upgrade_pending=$3
STORE=/var/lib/postgresql/.aza-old-store
# Line 1: <registry>/<repo>; line 2: the old server's store path; then "<layer digest> <store path>" (nix/image.nix).
LAYERS=/usr/local/share/aza-pg/previous-layers
superuser=${POSTGRES_USER:-postgres}
# pg_upgrade starts both servers itself; timescaledb and pgaudit refuse to load unless preloaded, and pgsodium needs
# its key script; the entrypoint passes the values the server will run with. Neither server archives: their WAL belongs
# to no backup history, and a carried archive_command fails against the not yet upgraded pgBackRest stanza, its retries
# holding every server stop for about 4 s (measured: four such stops per upgrade).
server_opts="-c shared_preload_libraries=${SHARED_PRELOAD_LIBRARIES:?} -c pgsodium.getkey_script=${PGSODIUM_GETKEY_PATH:?} -c vault.getkey_script=${PGSODIUM_GETKEY_PATH:?} -c archive_mode=off"
log() { echo "[POSTGRES] [MAJOR-UPGRADE] $*" >&2; }

fetch_old_store() {
  local image ref digest path token="" tmp
  read -r image <"$LAYERS"
  ref=${image%%@*} && ref=${ref%:*} # registry/repo: the tag and digest dropped
  mkdir -p "$STORE"
  tmp=$(mktemp -d -p "$STORE")
  trap 'rm -rf "$tmp"' RETURN
  while read -r digest path; do
    # A real directory: this image ships the same path. Already in $STORE: fetched by an earlier, interrupted run.
    [ -L "/nix/store/$path" ] && [ ! -e "$STORE/$path" ] || continue
    # The registry is asked only for paths still missing, so a store filled by hand needs no network.
    [ -n "$token" ] || token=$(curl -fsS "https://${ref%%/*}/token?scope=repository:${ref#*/}:pull" |
      grep -o '"token":"[^"]*"' | cut -d'"' -f4) || fetch_failed "$ref" "$image"
    log "fetching ${path} from ${ref}"
    curl -fsSL -H "Authorization: Bearer $token" -o "$tmp/layer" "https://${ref%%/*}/v2/${ref#*/}/blobs/$digest" ||
      fetch_failed "$ref" "$image"
    echo "${digest#sha256:}  $tmp/layer" | sha256sum -c --quiet
    mkdir "$tmp/x"
    zstd -dcq "$tmp/layer" | tar -x -C "$tmp/x" --strip-components=2
    # Store directories arrive read-only (0555); moving a directory rewrites its "..", and cleanup deletes inside it.
    chmod -R u+w "$tmp/x/$path"
    mv "$tmp/x/$path" "$STORE/$path"
    rm -rf "$tmp/x" "$tmp/layer"
  done < <(tail -n +3 "$LAYERS")
}

# Store paths this image links to $STORE that are not there yet.
missing_paths() {
  local _digest path
  while read -r _digest path; do
    if [ -L "/nix/store/$path" ] && [ ! -e "$STORE/$path" ]; then printf '/nix/store/%s ' "$path"; fi
  done < <(tail -n +3 "$LAYERS")
}

# Without the registry (an offline host, an outage) nothing has touched the data yet: stop with the one command that
# fills $STORE from the previous image itself, which holds exactly these paths; the next start then skips the fetch.
fetch_failed() { # registry/repo, pinned image
  log "ERROR: cannot download the previous release's server from $1. Copy it from that image instead, then start again:"
  echo "  docker run --rm -v <your data volume>:/var/lib/postgresql --entrypoint sh $2 -c 'mkdir -p $STORE && cp -a $(missing_paths)$STORE/'" >&2
  exit 1
}

# Older releases made template1 refuse connections, and pg_upgrade needs every database but template0 to accept
# them; single-user mode ignores the flag, so it is lifted on the old cluster and put back on the new one.
set_template1_connections() { # bindir datadir true|false
  echo "ALTER DATABASE template1 ALLOW_CONNECTIONS $3" | "$1/postgres" --single -D "$2" -j postgres >/dev/null
}

restore_old() {
  # pg_upgrade writes why it failed into NEW_PGDATA (problem lists such as loadable_libraries.txt, the servers' logs),
  # which the cleanup below deletes: show them first, or the operator learns only that it failed.
  local report
  for report in "$new_data"/pg_upgrade_output.d/*/*.txt "$new_data"/pg_upgrade_output.d/*/log/*.log; do
    [ -f "$report" ] && { echo "--- ${report##*/}:"; tail -n 40 "$report"; } >&2
  done
  # Keep the startup fence if any cleanup step fails. The directory itself is the entrypoint's lock.
  trap - ERR
  find "$new_data" -mindepth 1 -delete
  if [ -f "$old_data/global/pg_control.old" ] && [ ! -f "$old_data/global/pg_control" ]; then
    mv "$old_data/global/pg_control.old" "$old_data/global/pg_control"
  fi
  [ "${template1_closed:-no}" = no ] || set_template1_connections "$old_bin" "$old_data" false
  # Say what the cluster's state is, never what the restore meant to do: a rename that failed leaves a cluster no
  # server opens, and the operator then needs the one manual step, not a promise.
  if [ -f "$old_data/global/pg_control" ]; then
    rm "$upgrade_pending"
    log "ERROR: upgrade failed; discarded the incomplete target and restored ${old_data}; $(sed -n 1p "$LAYERS") starts on it"
  else
    log "ERROR: upgrade failed and ${old_data}/global/pg_control.old was not renamed back; rename it to pg_control, then start the previous image"
  fi
}

# A previous-image container still running on OLD_PGDATA (releases before the entrypoint flock never lock it) would see
# its files change under it; pg_upgrade checks only postmaster.pid, which the other container may not have written yet.
# The pinned old server runs only its own major's clusters; Nix names its store path <hash>-postgresql-and-plugins-<version>.
old_major=$(sed -n 2p "$LAYERS") && old_major=${old_major##*-} && old_major=${old_major%%.*}
[ "$(cat "$old_data/PG_VERSION")" = "$old_major" ] || {
  log "ERROR: ${old_data} is PostgreSQL $(cat "$old_data/PG_VERSION"); this image upgrades only from PostgreSQL ${old_major}. Start a PostgreSQL ${old_major} release on it first"
  exit 1
}
exec {old_lock}<"$old_data"
flock -n "$old_lock" || { log "ERROR: another container uses ${old_data}; stop it first"; exit 1; }
# An initdb failure invokes cleanup. Only an initially empty target belongs to this attempt.
mkdir -p "$new_data"
target_entry=$(find "$new_data" -mindepth 1 -maxdepth 1 -print -quit)
[ -z "$target_entry" ] || { log "ERROR: upgrade target is not empty: ${new_data}; move it aside before retrying"; exit 1; }
fetch_old_store
old_bin="/nix/store/$(sed -n 2p "$LAYERS")/bin"
new_bin=$(dirname "$(readlink -f "$(command -v postgres)")")
# The entrypoint brings any cluster of the old major up to the pinned release, as an image change within that major
# does: extension versions (pg_upgrade needs the same TimescaleDB library on both sides), the published pgsodium key as
# a file, indexes fixed by a minor release. Starting and stopping the server also recovers a cluster whose container was
# killed, which pg_upgrade refuses. It takes the data-directory lock itself, so ours is released for that time.
log "bringing ${old_data} up to $(sed -n 1p "$LAYERS") first"
exec {old_lock}<&-
AZA_PG_MIGRATE_ONLY=$old_major PGDATA=$old_data PATH="$old_bin:$PATH" docker-auto-config-entrypoint.sh postgres
exec {old_lock}<"$old_data"
flock -n "$old_lock" || { log "ERROR: another container uses ${old_data}; stop it first"; exit 1; }
checksums=--no-data-checksums
LC_ALL=C "$old_bin/pg_controldata" "$old_data" | grep '^Data page checksum version: *[1-9]' >/dev/null && checksums=--data-checksums
old_sql() { echo "$1" | "$old_bin/postgres" --single -D "$old_data" -j postgres; }
# PostgreSQL 19 reads every string literal as standard: switching this silently would change what the operator's SQL
# means, so it is theirs to change. escape_string_warning only printed warnings, so dropping it loses nothing.
if old_sql "SELECT 1 AS blocked FROM pg_db_role_setting WHERE EXISTS (SELECT FROM unnest(setconfig) c WHERE lower(c) = 'standard_conforming_strings=off')" | grep 'blocked = "1"' >/dev/null; then
  log "ERROR: a role or database sets standard_conforming_strings=off, which this PostgreSQL major removed. Start $(sed -n 1p "$LAYERS"), find it with \\drds, adapt that SQL, then ALTER ROLE or ALTER DATABASE … RESET standard_conforming_strings"
  exit 1
fi
old_sql "UPDATE pg_db_role_setting SET setconfig = array(SELECT c FROM unnest(setconfig) c WHERE lower(c) NOT LIKE 'escape_string_warning=%') WHERE lower(setconfig::text) LIKE '%escape_string_warning=%'" >/dev/null
old_sql "DELETE FROM pg_db_role_setting WHERE setconfig = '{}'" >/dev/null

# Commit the fence before changing either cluster. It lives outside PGDATA so initdb still gets an empty directory.
(set -o noclobber; printf '%s\n%s\n' "$old_data" "$new_data" > "$upgrade_pending")
sync "$upgrade_pending" "$(dirname "$upgrade_pending")"

trap restore_old ERR
template1_closed=$(echo "SELECT datallowconn FROM pg_database WHERE datname = 'template1'" |
  "$old_bin/postgres" --single -D "$old_data" -j postgres | grep 'datallowconn = "f"' >/dev/null && echo yes || echo no)
[ "$template1_closed" = no ] || set_template1_connections "$old_bin" "$old_data" true
# --no-sync: pg_upgrade flushes the whole directory at its end, and until then the pending marker keeps it from being served.
initdb --no-sync -D "$new_data" -U "$superuser" "$checksums" >/dev/null
# pg_upgrade moves relation data only. Everything else at OLD_PGDATA's top level is the operator's state and travels:
# configuration (pg_hba.conf's scram rules, ALTER SYSTEM's postgresql.auto.conf), pgsodium's root key (a new one
# would leave every encrypted value unreadable), the migration marker, TLS files. Copied before pg_upgrade starts the
# new server, so the key script finds the old key instead of minting one, and a setting the new major rejects fails
# inside pg_upgrade, which rolls back. PostgreSQL's own directories and runtime files stay behind.
shopt -s dotglob nullglob
for entry in "$old_data"/*; do
  # PostgreSQL's directories are base, global and pg_*; pg_hba.conf and pg_ident.conf share the prefix but are files.
  [ -d "$entry" ] && case ${entry##*/} in base | global | pg_*) true ;; *) false ;; esac && continue
  case ${entry##*/} in
    PG_VERSION | postmaster.pid | postmaster.opts | current_logfiles) ;;
    *) cp -a "$entry" "$new_data/" ;;
  esac
done
shopt -u dotglob nullglob
# A setting the new major removed stops its server ("unrecognized configuration parameter"): switch off those carried
# from the old cluster, and name each one so the operator can choose its replacement.
settings() { "$1/postgres" --describe-config | cut -f1 | sort; }
while read -r name; do
  for conf in "$new_data/postgresql.conf" "$new_data/postgresql.auto.conf"; do
    grep -qiE "^[[:space:]]*${name}[[:space:]=]" "$conf" || continue
    sed -i -E "s/^[[:space:]]*${name}[[:space:]=].*/# removed in this PostgreSQL major: &/I" "$conf"
    log "WARNING: $name no longer exists in this PostgreSQL major; switched it off in ${conf##*/}"
  done
done < <(comm -23 <(settings "$old_bin") <(settings "$new_bin"))
cd /tmp # pg_upgrade writes its logs and delete_old_cluster.sh to the working directory
# --clone (reflinks: OLD_PGDATA stays a usable rollback, no extra space) needs the filesystem to clone between the two
# directories, which is what cp --reflink=always does (a file probe costs milliseconds, a pg_upgrade --check probe a
# second full consistency pass). Else --link, which hard-links and so needs both on one filesystem. Else --copy (a
# per-major mount): slower and needs the space, but OLD_PGDATA stays a complete rollback.
mode=--copy
if cp --reflink=always "$old_data/PG_VERSION" "$new_data/.clone-probe" 2>/dev/null; then
  mode=--clone
elif [ "$(stat -c %d "$old_data")" = "$(stat -c %d "$new_data")" ]; then
  mode=--link
fi
rm -f "$new_data/.clone-probe"
log "upgrading ${old_data} into ${new_data} (pg_upgrade ${mode})"
pg_upgrade -b "$old_bin" -B "$new_bin" -d "$old_data" -D "$new_data" -U "$superuser" -o "$server_opts" -O "$server_opts" "$mode" >&2
trap - ERR
# The carried marker tells the entrypoint's first-start migration which server the data last ran on. A cluster pg_upgrade
# just made has never been migrated by this image, so a marker naming this very server (previous release built from the
# same server, as in the same-major upgrade suite) would skip that migration: drop it, and the migration runs.
[ "$(cat "$new_data/aza-pg-image" 2>/dev/null)" != "$(readlink -f "$(command -v postgres)")" ] || rm "$new_data/aza-pg-image"
[ "$template1_closed" = no ] || set_template1_connections "$new_bin" "$new_data" false
# Commit the transfer before reclaiming binaries. A cache deletion failure cannot invalidate the finalized cluster.
rm "$upgrade_pending"
sync "$(dirname "$upgrade_pending")"
if ! (chmod -R u+w "$STORE" && rm -rf "$STORE"); then
  log "WARNING: upgrade completed but could not reclaim previous binaries in ${STORE}"
fi
# OLD_PGDATA stays: --clone and --link share its blocks or files with NEW_PGDATA, so deleting it frees little, and it is
# the rollback (with --link only until the new server starts: pg_upgrade docs). Rolling back is guarded at the next start
# of this image (entrypoint: an older cluster newer than PGDATA stops it).
rollback="$(sed -n 1p "$LAYERS") starts on it"
[ "$mode" != --link ] || rollback="unusable once the new server starts (--link)"
log "done: ${new_data} holds the upgraded cluster; ${old_data} is kept (${rollback}): delete it when you no longer need it"
