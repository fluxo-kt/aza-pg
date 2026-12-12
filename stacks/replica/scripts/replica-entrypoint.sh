#!/bin/bash
# Clone before tuning so the image sees standby.signal and raises limits to the primary's values.
# An initdb hook would run after choosing settings and throw away the fresh database.
#
# Never deletes database files: a data directory without PG_VERSION that is not empty makes pg_basebackup stop with
# "exists but is not empty", and the operator decides what that directory is.
set -euo pipefail

# The image runs as postgres (USER postgres); an operator's user: root still gets a postgres-owned clone.
as_postgres() { if [ "$(id -u)" = 0 ]; then gosu postgres "$@"; else "$@"; fi; }

: "${PGDATA:?PGDATA is unset; it comes from the postgres base image}"
pending=/var/lib/postgresql/.aza-replica-pending
if [ -e "$pending" ] && { [ -e "$PGDATA/PG_VERSION" ] || [ "${1:-}" != --clone-only ]; }; then
    echo "[REPLICA] ERROR: incomplete clone in $PGDATA. Keep this volume and clone onto a fresh one." >&2
    exit 1
fi
if [ ! -s "$PGDATA/PG_VERSION" ]; then
    : "${PRIMARY_HOST:?PRIMARY_HOST is required}"
    : "${PG_REPLICATION_PASSWORD:?PG_REPLICATION_PASSWORD is required}"
    port="${PRIMARY_PORT:-5432}"
    slot="${REPLICATION_SLOT_NAME:-replica_slot_1}"
    install -d -o postgres -g postgres -m 0700 "$PGDATA"

    # The primary stack may still be starting; a bounded wait gives one clear error instead of a restart loop.
    echo "[REPLICA] Waiting for the primary at ${PRIMARY_HOST}:${port}..."
    for attempt in $(seq 60); do
        pg_isready -q -h "$PRIMARY_HOST" -p "$port" && break
        if [ "$attempt" -eq 60 ]; then
            echo "[REPLICA] ERROR: primary ${PRIMARY_HOST}:${port} not ready after 120 s" >&2
            exit 1
        fi
        sleep 2
    done

    # -R writes standby.signal and primary_conninfo; -S streams through the slot the primary's initdb created
    # (the image's 02-replication.sh), so the primary keeps the WAL this replica has not received yet.
    # The role name is fixed: 02-replication.sh creates only "replicator", and the primary's pg_hba.conf admits
    # replication connections for that role alone.
    echo "[REPLICA] Cloning ${PRIMARY_HOST}:${port} through replication slot ${slot}..."
    # A killed backup may already contain PG_VERSION. Keep the marker outside the empty backup target.
    # Only the lock owner may retry an empty target after a failed attempt.
    if [ "${1:-}" != --clone-only ] || [ ! -d "$pending" ]; then mkdir "$pending"; fi
    PGPASSWORD="$PG_REPLICATION_PASSWORD" as_postgres pg_basebackup \
        -h "$PRIMARY_HOST" -p "$port" -U replicator -D "$PGDATA" -X stream -R -S "$slot" -c fast
    if [ ! -s "$PGDATA/PG_VERSION" ] || [ ! -f "$PGDATA/standby.signal" ]; then
        echo "[REPLICA] ERROR: incomplete backup in $PGDATA. Keep the volume and clone onto a fresh one." >&2
        exit 1
    fi
    rmdir "$pending"
    echo "[REPLICA] Clone complete"
fi

# Older images dispatch this script as a normal command and still need the handoff.
if [ "${1:-}" = --clone-only ]; then exit 0; fi
exec /usr/local/bin/docker-auto-config-entrypoint.sh "$@"
