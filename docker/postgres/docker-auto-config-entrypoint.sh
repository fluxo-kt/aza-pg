#!/bin/bash
# AUTO-GENERATED FILE - DO NOT EDIT
# Generator: scripts/docker/generate-entrypoint.ts
# Template: docker/postgres/docker-auto-config-entrypoint.sh.template
# Manifest: docker/postgres/extensions.manifest.json
# To regenerate: bun run generate

# PostgreSQL Auto-Configuration Entrypoint
# Auto-detects RAM, CPU cores, and scales Postgres settings proportionally

set -euo pipefail

# The server and extensions are compiled for a CPU baseline (`baseline` in flake.nix: x86-64-v3, or Armv8.2-A with
# dot product, AES and SHA2). On an older CPU, or one whose hypervisor hides a feature, they would die with "illegal
# instruction" mid-query, so check the CPU before anything compiled for it runs. Only Bash builtins run here. These
# are /proc/cpuinfo's names for every feature GCC may emit for that baseline (x86-64-v3 includes v2: pni = SSE3,
# abm = LZCNT; Armv8.2-A includes 8.1's CRC32, LSE atomics and RDM); change both together. Take the list from the
# compiler, never from memory: `gcc -march=<baseline> -Q --help=target` prints every -m feature the target enables.
case "$HOSTTYPE" in
x86_64) required_cpu_features="cx16 lahf_lm popcnt pni sse4_1 sse4_2 ssse3 avx avx2 bmi1 bmi2 f16c fma abm movbe" ;;
aarch64) required_cpu_features="crc32 atomics asimdrdm asimddp aes sha2" ;;
*) required_cpu_features="" ;;
esac
cpu_features=""
while IFS= read -r line; do
    case "$line" in flags* | Features*) cpu_features=" ${line#*:} " && break ;; esac
done </proc/cpuinfo
missing_cpu_features=""
for feature in $required_cpu_features; do
    case "$cpu_features" in *" $feature "*) ;; *) missing_cpu_features+=" $feature" ;; esac
done
if [ -n "$missing_cpu_features" ]; then
    printf '%s\n' "[POSTGRES] ERROR: this CPU lacks features the image is compiled for:${missing_cpu_features}. It needs x86-64-v3 (Intel Haswell / AMD Zen or newer) or Armv8.2-A with dot product (Neoverse N1, Graviton2 or newer); if the host CPU has them, the hypervisor hides them (set the VM's CPU model to host)." >&2
    exit 1
fi

readonly DEFAULT_RAM_MB=1024

# Default preload set auto-generated from manifest (extensions with sharedPreload=true and defaultEnable=true).
# POSTGRES_SHARED_PRELOAD_LIBRARIES replaces this list (optional ones such as supautils are added that way).
# Note: pg_stat_monitor and pg_stat_statements can coexist in PG18 via pgsm aggregation
readonly DEFAULT_SHARED_PRELOAD_LIBRARIES="timescaledb,auto_explain,pg_cron,pg_net,pg_stat_monitor,pg_stat_statements,pgaudit,pgsodium,safeupdate,supabase_vault"

readonly SHARED_BUFFERS_CAP_MB=32768
readonly MAINTENANCE_WORK_MEM_CAP_MB=2048
readonly WORK_MEM_CAP_MB=32

# Additional caps for new parameters
readonly WORK_MEM_DW_CAP_MB=256
# Host RAM (no cgroup limit, no POSTGRES_MEMORY) also holds the OS and other services: the larger of this or 20% stays
# free. A cgroup limit or POSTGRES_MEMORY is PostgreSQL's own share, so only MEMORY_HEADROOM_PERCENT is kept back.
readonly OS_RESERVE_MB=512

# Memory model: max_connections and work_mem are sized so the busy share of all sessions fits the memory budget with
# no swap (the common deployment, a 2 GB VPS giving PostgreSQL 1-1.5 GB, has none, and an overrun OOM-kills backends).
# Measured at 1 GB, 2 CPUs, default preloads, sessions each running a sort, a parallel hash join and an aggregate:
# 20 MB server private memory with no sessions and about 3 MB more per idle session. A busy session adds about 1 MB
# private memory plus 3.4 x work_mem (25 sessions at work_mem 1 and 4 MB: 7.5 and 17.8 MB each), and about 3 MB of
# System V shared memory for its parallel plan's segment, the same at both work_mem values. Re-measure when preloads,
# hash_mem_multiplier or PostgreSQL's major version change: read memory.stat anon and memory.events oom_kill in the
# container's cgroup under a full busy pool (scripts/test/test-memory-fit.ts).
readonly MEMORY_HEADROOM_PERCENT=10 # kernel memory charged to the cgroup (page tables, sockets) and minimal page cache
readonly SERVER_PRIVATE_MB=32       # postmaster, checkpointer, WAL writer and the extensions' background workers
readonly SHARED_OVERHEAD_MB=38      # shared memory besides shared_buffers and STATEMENT_STATS_MB: locks, pg_stat_statements, WAL buffers
readonly SESSION_BASE_MB=3          # one connected session doing nothing
readonly BUSY_SESSION_MB=4          # a running query beyond work_mem: executor state and its parallel plan's segment
# work_mem a busy session may hold at once: a sort, a hash (hash_mem_multiplier 2 doubles it) and an aggregate.
# PostgreSQL has no per-session cap: a query with more sort or hash steps running together can exceed this.
readonly WORK_MEM_UNITS_PER_SESSION=4
readonly AUTOVACUUM_MAX_WORKERS=3     # PostgreSQL's default, set explicitly because the budget counts it
readonly AUTOVACUUM_WORK_MEM_CAP_MB=256 # dead tuple IDs per vacuum pass before it must scan the indexes again
# Fewest connections the fit may leave: 3 superuser-reserved slots (PostgreSQL's default) plus 7 ordinary ones. Below
# what fits, a higher floor would ship a configuration the container cannot hold.
readonly MIN_CONNECTIONS=10

# Fixed parameters
readonly CHECKPOINT_COMPLETION_TARGET="0.9"
readonly DEFAULT_STATISTICS_TARGET_DW=500
readonly DEFAULT_STATISTICS_TARGET_STANDARD=100

# Workload type lookup tables (associative arrays)
# work_mem each workload keeps before the memory model gives up connections for it (reason at
# calculate_max_connections).
declare -A WORKLOAD_WORK_MEM_TARGET_KB=(
    [web]=1024
    [oltp]=1024
    [mixed]=1024
    [dw]=8192
)

declare -A WORKLOAD_MAX_CONN=(
    [web]=200
    [oltp]=300
    [dw]=100
    [mixed]=120
)

declare -A WORKLOAD_MIN_WAL_MB=(
    [web]=1024
    [oltp]=2048
    [dw]=4096
    [mixed]=1024
)

declare -A WORKLOAD_MAX_WAL_MB=(
    [web]=4096
    [oltp]=8192
    [dw]=16384
    [mixed]=4096
)

# Storage type lookup tables
declare -A STORAGE_RANDOM_COST=(
    [ssd]=1.1
    [san]=1.1
    [hdd]=4.0
)

declare -A STORAGE_IO_CONCURRENCY=(
    [ssd]=200
    [san]=300
    [hdd]=2
)

declare -A STORAGE_MAINT_IO_CONCURRENCY=(
    [ssd]=20
    [san]=20
    [hdd]=10
)

# Compose puts its bootstrap before the server command. The parent holds the same lock through exec.
replica_bootstrap=""
if [ "${1:-}" = /usr/local/bin/replica-entrypoint.sh ]; then
    replica_bootstrap=$1
    shift
fi

if [ "$#" -eq 0 ]; then
    set -- postgres
elif [ "${1#-}" != "$1" ]; then
    set -- postgres "$@"
fi

if [ "$1" != "postgres" ]; then
    exec /usr/local/bin/docker-entrypoint.sh "$@"
fi

# PostgreSQL 18's initdb enables data checksums by default; they detect page corruption and let pg_rewind turn a
# failed primary into a replica. DISABLE_DATA_CHECKSUMS=true opts out (not recommended).
if [ "${DISABLE_DATA_CHECKSUMS:-false}" = "true" ]; then
    export POSTGRES_INITDB_ARGS="${POSTGRES_INITDB_ARGS:-} --no-data-checksums"
fi

# New clusters sort text with PostgreSQL's builtin provider: code-point order, defined by PostgreSQL itself, so a
# glibc or ICU upgrade never changes it and never forces a REINDEX. It is also the fastest comparison. PG_UNICODE_FAST
# gives full Unicode case mapping (upper('ß') = 'SS'). Language-aware order stays available per column or query with
# an ICU collation, e.g. COLLATE "en-US-x-icu". --locale=C.UTF-8 sets the libc categories to glibc's built-in locale.
# The operator's POSTGRES_INITDB_ARGS come last so their flags win (initdb takes the last value of a repeated flag).
# These settings are fixed once the cluster exists.
export POSTGRES_INITDB_ARGS="--encoding=UTF8 --locale-provider=builtin --builtin-locale=PG_UNICODE_FAST --locale=C.UTF-8 ${POSTGRES_INITDB_ARGS:-}"

detect_ram() {
    local ram_mb=0
    local source="unknown"

    if [ -n "${POSTGRES_MEMORY:-}" ]; then
        # No leading zero: bash arithmetic reads 01024 as octal (532) and 08192 as an error.
        if ! [[ "${POSTGRES_MEMORY}" =~ ^[1-9][0-9]*$ ]]; then
            echo "[POSTGRES] ERROR: POSTGRES_MEMORY must be an integer value in MB: positive, without leading zeros" >&2
            exit 1
        fi
        if [ "${POSTGRES_MEMORY}" -gt 1048576 ]; then
            echo "[POSTGRES] ERROR: POSTGRES_MEMORY exceeds maximum (1TB = 1048576 MB)" >&2
            exit 1
        fi
        ram_mb=${POSTGRES_MEMORY}
        source="manual"
        echo "$ram_mb:$source"
        return
    fi

    if [ -f /sys/fs/cgroup/memory.max ]; then
        local limit
        limit=$(cat /sys/fs/cgroup/memory.max 2>/dev/null || echo "max")
        if [ "$limit" != "max" ] && [ -n "$limit" ]; then
            ram_mb=$((limit / 1024 / 1024))
            source="cgroup-v2"
            # Docker accepts a limit above the host's RAM (--memory 8g on a 2 GB host); tuning to it would overrun the
            # host, so the host's RAM, shared with its OS, applies instead.
            local host_kb
            host_kb=$(awk '/^MemTotal:/ {print $2}' /proc/meminfo 2>/dev/null || echo 0)
            if [ "${host_kb:-0}" -gt 0 ] && [ "$ram_mb" -gt $(( host_kb / 1024 )) ]; then
                ram_mb=$(( host_kb / 1024 ))
                source="meminfo"
            fi
            echo "$ram_mb:$source"
            return
        fi
    fi

    if [ -r /proc/meminfo ]; then
        local mem_total_kb
        mem_total_kb=$(awk '/MemTotal/ {print $2}' /proc/meminfo 2>/dev/null || echo "0")
        if [ "$mem_total_kb" -gt 0 ]; then
            ram_mb=$((mem_total_kb / 1024))
            source="meminfo"
            echo "$ram_mb:$source"
            return
        fi
    fi

    ram_mb=$DEFAULT_RAM_MB
    source="default"
    echo "$ram_mb:$source"
}

detect_cpu() {
    local cpu_cores=0
    local source="unknown"

    if [ -f /sys/fs/cgroup/cpu.max ]; then
        local cpu_quota
        local cpu_period
        cpu_quota=$(cut -d' ' -f1 /sys/fs/cgroup/cpu.max 2>/dev/null || echo "max")
        cpu_period=$(cut -d' ' -f2 /sys/fs/cgroup/cpu.max 2>/dev/null || echo "100000")

        if [ "$cpu_quota" != "max" ] && [ -n "$cpu_quota" ] && [ "$cpu_quota" != "0" ]; then
            cpu_cores=$(( (cpu_quota + cpu_period - 1) / cpu_period ))
            [ "$cpu_cores" -lt 1 ] && cpu_cores=1
            source="cgroup-v2"
        fi
    fi

    if [ "$cpu_cores" -eq 0 ]; then
        cpu_cores=$(nproc 2>/dev/null || echo "1")
        source="nproc"
    fi

    echo "$cpu_cores:$source"
}

get_workload_type() {
    local workload="${POSTGRES_WORKLOAD_TYPE:-mixed}"

    case "$workload" in
        web|oltp|dw|mixed)
            echo "$workload"
            ;;
        *)
            echo "[POSTGRES] WARNING: Invalid POSTGRES_WORKLOAD_TYPE='$workload' - defaulting to 'mixed'" >&2
            echo "mixed"
            ;;
    esac
}

get_storage_type() {
    local storage="${POSTGRES_STORAGE_TYPE:-ssd}"

    case "$storage" in
        ssd|hdd|san)
            echo "$storage"
            ;;
        *)
            echo "[POSTGRES] WARNING: Invalid POSTGRES_STORAGE_TYPE='$storage' - defaulting to 'ssd'" >&2
            echo "ssd"
            ;;
    esac
}

RAM_INFO=$(detect_ram)
TOTAL_RAM_MB=$(echo "$RAM_INFO" | cut -d: -f1)
RAM_SOURCE=$(echo "$RAM_INFO" | cut -d: -f2)

# Warn if using fallback RAM detection (may reflect host instead of container)
if [ "$RAM_SOURCE" = "meminfo" ]; then
    echo "[POSTGRES] WARNING: Using /proc/meminfo fallback for RAM detection (no cgroup limit or POSTGRES_MEMORY set)" >&2
    echo "[POSTGRES] WARNING: This may reflect host RAM instead of container allocation - set POSTGRES_MEMORY to override" >&2
fi

CPU_INFO=$(detect_cpu)
CPU_CORES=$(echo "$CPU_INFO" | cut -d: -f1)
CPU_SOURCE=$(echo "$CPU_INFO" | cut -d: -f2)

# Warn if using fallback CPU detection
if [ "$CPU_SOURCE" = "nproc" ]; then
    echo "[POSTGRES] WARNING: Using nproc fallback for CPU detection (no cgroup quota set)" >&2
fi

# Sanity check: Clamp CPU cores between 1-128 to prevent misconfiguration
if [ "$CPU_CORES" -lt 1 ]; then
    echo "[POSTGRES] WARNING: Detected CPU cores ($CPU_CORES) below minimum - clamping to 1" >&2
    CPU_CORES=1
elif [ "$CPU_CORES" -gt 128 ]; then
    echo "[POSTGRES] WARNING: Detected CPU cores ($CPU_CORES) exceeds maximum (128) - clamping to 128" >&2
    CPU_CORES=128
fi

if [ "$TOTAL_RAM_MB" -lt 512 ]; then
    echo "[POSTGRES] FATAL: Detected ${TOTAL_RAM_MB}MB RAM - minimum 512MB REQUIRED"
    echo "[POSTGRES] Set memory limit: docker run -m 512m OR compose mem_limit: 512m"
    exit 1
fi

# Operator values beat auto-tuning, in PostgreSQL's own order (lowest first): the config file and its includes <
# postgresql.auto.conf (ALTER SYSTEM, also applied on reload) < command-line -c. So the tuned values go into a
# generated config file that first includes the operator's config file and then sets them: they beat postgresql.conf
# — where initdb writes max_connections, shared_buffers, max_wal_size, min_wal_size and listen_addresses='*' into every
# data directory, so letting it win would switch auto-tuning off — while ALTER SYSTEM and the operator's own -c win.
# data_directory and hba_file defaults derive from -D/PGDATA, not from config_file, so they stay where they were.
shift # "postgres"
DATA_DIR="${PGDATA:-}"
OPERATOR_CONFIG=""
declare -A OPERATOR_SET=() # setting name → value the operator passed on the command line
OPERATOR_ARGS=()
STARTS_SERVER=true
while [ "$#" -gt 0 ]; do
    arg="$1"
    shift
    case "$arg" in
        -c) pair="${1:-}"; [ "$#" -gt 0 ] && shift ;;
        -c*) pair="${arg#-c}" ;;
        --*=*) pair="${arg#--}" ;;
        -'?' | --help | --describe-config | -V | --version) exec postgres "$arg" ;;
        -C) STARTS_SERVER=false; query="${1:?expected a setting after -C}"; shift; continue ;;
        -C*) STARTS_SERVER=false; query="${arg#-C}"; continue ;;
        -D) DATA_DIR="${1:?expected a data directory after -D}"; shift; continue ;;
        -D*) DATA_DIR="${arg#-D}"; continue ;;
        *) OPERATOR_ARGS+=("$arg"); continue ;;
    esac
    # PostgreSQL accepts --config-file and -c config_file alike, and matches names case-insensitively.
    name="${pair%%=*}"
    name="${name//-/_}"
    name="${name,,}"
    if [ "$name" = "config_file" ]; then
        OPERATOR_CONFIG="${pair#*=}"
        continue
    fi
    OPERATOR_SET[$name]="${pair#*=}"
    OPERATOR_ARGS+=(-c "$pair")
done

# initdb, key management and the upstream entrypoint all use PGDATA. Forwarding
# -D to postgres alone can initialize one directory while locking another.
export PGDATA="${DATA_DIR:?set PGDATA or pass -D with the cluster directory}"
OPERATOR_CONFIG="${OPERATOR_CONFIG:-${DATA_DIR}/postgresql.conf}"
as_postgres() { if (( EUID == 0 )); then gosu postgres "$@"; else "$@"; fi; }
# aza-pg-major-upgrade sets this to the old major and runs this script on the old cluster with the old server first in
# PATH: everything up to and including the first-start migration below then applies to that server, and the script ends
# there. One implementation brings a cluster up to its server, whichever release made the cluster. PG_MAJOR stays this
# image's: the paths it names exist only for that major.
MIGRATE_ONLY=${AZA_PG_MIGRATE_ONLY:-}
SERVER_MAJOR=${MIGRATE_ONLY:-$PG_MAJOR}
# A fixed path, not pg_config's sharedir: it is where docs/PGSODIUM-SETUP.md tells operators to mount their own script,
# and the Nix image's sharedir is a read-only store path. The getkey_script settings below point the server at it.
PGSODIUM_GETKEY_PATH="/usr/share/postgresql/${PG_MAJOR}/extension/pgsodium_getkey"
SHARED_PRELOAD_LIBRARIES=${POSTGRES_SHARED_PRELOAD_LIBRARIES:-$DEFAULT_SHARED_PRELOAD_LIBRARIES}
# The official entrypoint resolves the superuser and database names only after this script has run, with file_env:
# POSTGRES_DB (or the content of POSTGRES_DB_FILE), else the superuser's name, POSTGRES_USER (or POSTGRES_USER_FILE),
# else postgres. The same resolution is repeated here.
env_or_file() {
    local file_var="${1}_FILE"
    if [ -n "${!1:-}" ]; then printf '%s' "${!1}"; elif [ -n "${!file_var:-}" ]; then cat "${!file_var}"; fi
}
# The OS account stays postgres even when initdb created a differently named database administrator.
cluster_admin="$(env_or_file POSTGRES_USER)"
cluster_admin="${cluster_admin:-postgres}"
# One server per data directory, across containers. PostgreSQL's own guard (postmaster.pid and a System V shared memory
# key) compares PIDs and IPC keys, which another container's namespaces hide, so without a lock a second container on the
# same volume starts a second postmaster on the same files and corrupts them. A flock lives in the host kernel, so it
# reaches every container on this host (measured on a local volume). Unmeasured: other hosts sharing a network disk. The descriptor stays open through upstream's
# exec into postgres, so the server holds the lock for its whole life and the kernel frees it on any death. The
# directory itself is locked: a file inside it would make initdb refuse the directory as not empty. Neither
# stale PID removal nor a clone is safe without proving exclusive access first.
if [ "$STARTS_SERVER" = true ]; then
    mkdir -p "$DATA_DIR"
    exec {data_dir_lock}<"$DATA_DIR"
    lock_rc=0
    flock -n -E 100 "$data_dir_lock" || lock_rc=$?
    if [ "$lock_rc" = 100 ]; then
        echo "[POSTGRES] [AUTO-CONFIG] another container runs a server on ${DATA_DIR}; waiting until it stops, since two servers on one data directory corrupt it" >&2
        # In the background: tini signals only this shell, and a shell waiting on a foreground child acts on SIGINT or
        # SIGTERM only once that child exits, so `docker stop` would hang to its timeout. The lock belongs to the open
        # descriptor this shell shares, so it stays held after flock exits.
        flock "$data_dir_lock" &
        wait "$!"
    elif [ "$lock_rc" != 0 ]; then
        echo "[POSTGRES] ERROR: cannot lock $DATA_DIR (flock exited $lock_rc). Check permissions and use a volume that supports flock." >&2
        exit 1
    fi
fi
# An empty data directory beside another major's cluster (PGDATA paths carry the major) is an upgrade, never a fresh
# initdb that would leave the operator's data behind. Images built with shipMajorUpgrade (manifest) carry the upgrade;
# others stop instead. A standby is never upgraded: pg_upgrade cannot carry its replication state, it is re-cloned.
# Clusters are told apart by the major in their path, against this image's: the highest one below it is the upgrade
# source (lower ones are rollback copies earlier upgrades kept); one above it was made by a newer image, so this image is
# the rollback of that upgrade and must never treat it as its own past. The path, not PG_VERSION, so a test can place a
# same-major cluster at the major-below path.
if [ "$STARTS_SERVER" = true ]; then
    upgrade_pending=/var/lib/postgresql/.aza-upgrade-pending
    # initdb writes PG_VERSION before pg_upgrade transfers the data. A killed upgrade must never serve that target.
    if [ -e "$upgrade_pending" ]; then
        echo "[POSTGRES] [MAJOR-UPGRADE] ERROR: incomplete upgrade recorded in ${upgrade_pending}. Keep both data directories and restore from a verified backup or finish recovery before removing this marker." >&2
        exit 1
    fi
    old_data="" old_major=0 newer=""
    for dir in /var/lib/postgresql/*/docker; do
        major=${dir#/var/lib/postgresql/} && major=${major%/docker}
        case $major in '' | *[!0-9]*) continue ;; esac
        [ "$dir" != "$DATA_DIR" ] && [ -f "${dir}/PG_VERSION" ] || continue
        if [ "$major" -gt "$SERVER_MAJOR" ]; then newer=$dir; elif [ "$major" -gt "$old_major" ]; then old_data=$dir old_major=$major; fi
    done
    die() { echo "[POSTGRES] [MAJOR-UPGRADE] ERROR: found the PostgreSQL $(cat "${1}/PG_VERSION") cluster ${1} beside ${DATA_DIR}: ${2}" >&2; exit 1; }
    # With PGDATA empty, a newer cluster holds the newest data: upgrading an older copy or running initdb would hide it.
    [ -z "$newer" ] || [ -f "${DATA_DIR}/PG_VERSION" ] ||
        die "$newer" "it is newer than this PostgreSQL ${PG_MAJOR} image; run the image that made it"
    if [ -n "$old_data" ] && [ ! -f "${DATA_DIR}/PG_VERSION" ]; then
        [ -z "$replica_bootstrap" ] || die "$old_data" "keep this cluster and clone the replica onto a fresh volume"
        [ ! -f "${old_data}/standby.signal" ] || die "$old_data" "a standby is not upgraded; upgrade the primary, then re-clone this replica from it"
        [ ! -f "${old_data}/recovery.signal" ] || die "$old_data" "its restore is not finished; finish it on the previous image first"
        command -v aza-pg-major-upgrade >/dev/null || die "$old_data" "this image does not upgrade from that major; keep running the image that made it"
        # Before anything below reads PGDATA: the upgrade brings the operator's ALTER SYSTEM values, which size memory,
        # and the pgsodium key, which the key checks judge.
        as_postgres env POSTGRES_USER="$cluster_admin" SHARED_PRELOAD_LIBRARIES="$SHARED_PRELOAD_LIBRARIES" PGSODIUM_GETKEY_PATH="$PGSODIUM_GETKEY_PATH" \
            aza-pg-major-upgrade "$old_data" "$DATA_DIR" "$upgrade_pending" || exit 1
    elif [ -n "$old_data" ] && [ "${old_data}/global/pg_control" -nt "${DATA_DIR}/global/pg_control" ]; then
        # The older cluster ran after this one was made: a rollback to the previous image. Starting here would serve the
        # copy taken at the upgrade, silently missing every write made since the rollback. (--link leaves no pg_control there to
        # compare.) File times, not a recorded checkpoint (Unmeasured: tar and rsync -a copies keep them); a false
        # refusal costs one choice the message names, while a recorded LSN needs stored state and an old-major control reader.
        die "$old_data" "it ran after ${DATA_DIR} was upgraded from it, so each may hold writes the other lacks. To upgrade it again, delete ${DATA_DIR} (losing writes made there since the upgrade); to keep ${DATA_DIR}, delete ${old_data}"
    fi
    # A direct server start bypasses the replica script and must never serve a partial backup.
    if [ -z "$replica_bootstrap" ] && [ -e /var/lib/postgresql/.aza-replica-pending ]; then
        echo "[REPLICA] ERROR: incomplete clone in $DATA_DIR. Keep this volume and clone onto a fresh one." >&2
        exit 1
    fi
    require_locked_directory() {
        # Compare directory identity so symlink aliases keep working.
        if ! [ "$1" -ef "/proc/self/fd/$data_dir_lock" ]; then
            echo "[POSTGRES] ERROR: data_directory '$1' differs from locked PGDATA '$DATA_DIR'. Set PGDATA to the cluster directory and use --config-file for a separate configuration." >&2
            exit 1
        fi
    }
    if [ -n "${OPERATOR_SET[data_directory]+set}" ]; then
        require_locked_directory "${OPERATOR_SET[data_directory]}"
    fi
    if [ -n "$replica_bootstrap" ]; then
        "$replica_bootstrap" --clone-only
    fi
    # Let PostgreSQL resolve includes and ALTER SYSTEM itself. Even the private
    # migration server reads this file without the final server's command line.
    if [ -f "$OPERATOR_CONFIG" ]; then
        configured_dir=$(as_postgres postgres -C data_directory -c "config_file=$OPERATOR_CONFIG")
        require_locked_directory "$configured_dir"
    fi
fi

ALTER_SYSTEM_FILE="${DATA_DIR}/postgresql.auto.conf"

# Size memory and explain overrides from the same snapshot. Only PostgreSQL's
# machine-written ALTER SYSTEM file has this one-assignment-per-line format.
declare -A ALTERED=()
if [ -r "$ALTER_SYSTEM_FILE" ]; then
    while IFS= read -r line; do
        [[ "$line" == [a-zA-Z_]*" = "* ]] || continue
        ALTERED["${line%% = *}"]="${line#* = }"
    done < "$ALTER_SYSTEM_FILE"
fi

# Command-line values win. Only the two numeric memory inputs need unquoting.
operator_value() {
    if [ -n "${OPERATOR_SET[$1]+set}" ]; then
        printf '%s' "${OPERATOR_SET[$1]}"
    else
        local value="${ALTERED[$1]-}"
        printf '%s' "${value//\'/}"
    fi
}

# A memory setting in kB (PostgreSQL's units; a bare number is kB), or nothing when it is not a plain integer with a
# unit, which the memory model then leaves to PostgreSQL to accept or refuse.
memory_kb() {
    local v="${1// /}" n
    n="${v%[kKmMgGtT][bB]}"
    [[ "$n" =~ ^[0-9]+$ ]] || return 0
    case "${v: -2}" in
        [mM][bB]) echo $(( n * 1024 )) ;;
        [gG][bB]) echo $(( n * 1048576 )) ;;
        [tT][bB]) echo $(( n * 1073741824 )) ;;
        *) echo "$n" ;;
    esac
}

OPERATOR_MAX_CONNECTIONS=$(operator_value max_connections)
[[ "$OPERATOR_MAX_CONNECTIONS" =~ ^[0-9]+$ ]] || OPERATOR_MAX_CONNECTIONS=""
OPERATOR_WORK_MEM=$(operator_value work_mem)
OPERATOR_WORK_MEM_KB=$(memory_kb "$OPERATOR_WORK_MEM")
[ -n "$OPERATOR_WORK_MEM" ] && [ -z "$OPERATOR_WORK_MEM_KB" ] &&
    echo "[POSTGRES] [AUTO-CONFIG] WARNING: work_mem '${OPERATOR_WORK_MEM}' is not a whole number with a unit (e.g. 1536kB), so the memory fit sizes max_connections without it; the memory verdict below may be wrong" >&2

# A server recovering WAL (standby.signal: a replica; recovery.signal: a backup restore) refuses to start with any of
# five limits below the value the primary ran with, which pg_control records (see RAISE_ARGS). max_connections also
# sizes work_mem, so the memory fit takes the primary's as its floor instead of being raised past the fit afterwards.
PRIMARY_CONTROLDATA=""
PRIMARY_MAX_CONNECTIONS=0
if [ "$STARTS_SERVER" = true ] && { [ -f "${DATA_DIR}/standby.signal" ] || [ -f "${DATA_DIR}/recovery.signal" ]; }; then
    PRIMARY_CONTROLDATA=$(as_postgres pg_controldata -D "$DATA_DIR") || PRIMARY_CONTROLDATA=""
    PRIMARY_MAX_CONNECTIONS=$(awk -F ': *' '$1 == "max_connections setting" { print $2 }' <<<"$PRIMARY_CONTROLDATA")
    # Unreadable: no floor here; the RAISE_ARGS block names the problem and stops.
    [[ "$PRIMARY_MAX_CONNECTIONS" =~ ^[0-9]+$ ]] || PRIMARY_MAX_CONNECTIONS=0
fi

# The share of max_connections assumed to run queries at the same moment. 100 (default) sizes work_mem so every
# connection can be busy at once without an OOM kill; a lower value gives each query more memory, for apps whose pools
# hold many idle connections, at the risk of OOM-killed backends when more than that share is busy together.
ACTIVE_CONNECTIONS_PERCENT="${POSTGRES_ACTIVE_CONNECTIONS_PERCENT:-100}"
if ! [[ "$ACTIVE_CONNECTIONS_PERCENT" =~ ^[1-9][0-9]?$|^100$ ]]; then
    echo "[POSTGRES] ERROR: POSTGRES_ACTIVE_CONNECTIONS_PERCENT must be a whole number from 1 to 100 (percent of max_connections busy at once), got '${ACTIVE_CONNECTIONS_PERCENT}'" >&2
    exit 1
fi

# max_connections the workload asks for before the memory model caps it.
workload_connections() {
    local workload=$(get_workload_type)
    local base_conn=${WORKLOAD_MAX_CONN[$workload]}

    # Scale for small VPS (shared resources)
    if [ "$TOTAL_RAM_MB" -lt 2048 ]; then
        base_conn=$(( base_conn * 50 / 100 ))
    elif [ "$TOTAL_RAM_MB" -lt 4096 ]; then
        base_conn=$(( base_conn * 70 / 100 ))
    elif [ "$TOTAL_RAM_MB" -lt 8192 ]; then
        base_conn=$(( base_conn * 85 / 100 ))
    fi

    # Minimum 20 connections
    [ "$base_conn" -lt 20 ] && base_conn=20

    echo "$base_conn"
}

calculate_shared_buffers() {
    local ratio

    if [ "$TOTAL_RAM_MB" -le 1024 ]; then
        ratio=25
    elif [ "$TOTAL_RAM_MB" -le 8192 ]; then
        ratio=25
    elif [ "$TOTAL_RAM_MB" -le 32768 ]; then
        ratio=20
    else
        ratio=15
    fi

    local value=$((TOTAL_RAM_MB * ratio / 100))

    [ "$value" -lt 64 ] && value=64
    [ "$value" -gt "$SHARED_BUFFERS_CAP_MB" ] && value=$SHARED_BUFFERS_CAP_MB

    echo "$value"
}

calculate_effective_cache() {
    # Account for OS (512MB minimum) + other services (20% of RAM)
    local other_usage=$(( TOTAL_RAM_MB * 20 / 100 ))
    [ "$other_usage" -lt "$OS_RESERVE_MB" ] && other_usage=$OS_RESERVE_MB

    # Available for OS page cache
    local cache_avail=$(( TOTAL_RAM_MB - SHARED_BUFFERS_MB - other_usage ))

    # Use 70% of that (conservative)
    local value=$(( cache_avail * 70 / 100 ))

    # Minimum: 2× shared_buffers
    local min_value=$(( SHARED_BUFFERS_MB * 2 ))
    [ "$value" -lt "$min_value" ] && value=$min_value
    [ "$value" -lt 0 ] && value=0

    echo "$value"
}

calculate_maintenance_work_mem() {
    local workload=$(get_workload_type)
    local value

    if [ "$workload" = "dw" ]; then
        # DW: 12.5% of RAM
        value=$(( TOTAL_RAM_MB / 8 ))
    else
        # Others: 6.25% of RAM
        value=$(( TOTAL_RAM_MB / 16 ))
    fi

    [ "$value" -lt 32 ] && value=32
    [ "$value" -gt "$MAINTENANCE_WORK_MEM_CAP_MB" ] && value=$MAINTENANCE_WORK_MEM_CAP_MB

    echo "$value"
}

# pg_stat_monitor claims all of pgsm_max from the container at start, used or not. Its default of 256 MB is half of a
# 512 MB container. 10 MB, the least it accepts, holds 3224 entries shared by its ten one-minute buckets, and a query
# takes one entry in every minute it runs: a steady load fits about 320 different queries a minute. When it is full, new
# entries are dropped until a bucket expires, clients see a warning, and each unrecorded query pays for the failed insert.
# 1% of RAM accepts that on servers with an unusually wide query mix, because a larger share costs all others connections.
calculate_statement_stats() {
    local value=$(( TOTAL_RAM_MB / 100 ))
    [ "$value" -lt 10 ] && value=10
    [ "$value" -gt 256 ] && value=256
    echo "$value"
}

# Memory left for sessions (MB): the budget minus what the server holds however many sessions run.
calculate_session_pool() {
    local budget other
    if [ "$RAM_SOURCE" = "cgroup-v2" ] || [ "$RAM_SOURCE" = "manual" ]; then
        budget=$(( TOTAL_RAM_MB * (100 - MEMORY_HEADROOM_PERCENT) / 100 ))
    else
        other=$(( TOTAL_RAM_MB * 20 / 100 ))
        [ "$other" -lt "$OS_RESERVE_MB" ] && other=$OS_RESERVE_MB
        budget=$(( TOTAL_RAM_MB - other ))
    fi
    echo $(( budget - SHARED_BUFFERS_MB - SHARED_OVERHEAD_MB - STATEMENT_STATS_MB - SERVER_PRIVATE_MB - MAINTENANCE_WORK_MEM_MB \
        - AUTOVACUUM_MAX_WORKERS * AUTOVACUUM_WORK_MEM_MB ))
}

# Sessions that may run a query at once: the active share of max_connections, rounded up, plus parallel workers
# (each one is a process with its own work_mem).
busy_sessions() {
    echo $(( ($1 * ACTIVE_CONNECTIONS_PERCENT + 99) / 100 + MAX_PARALLEL_WORKERS ))
}

# The workload's connection count, lowered only as far as its work_mem target needs. web, oltp and mixed target
# 1 MB: a missing connection slot is an error for the application while a small work_mem only spills sorts to disk,
# so slots are kept and work_mem gives way. dw runs few large queries, so its 8 MB target keeps memory per query
# and gives up connections first.
calculate_max_connections() {
    [ -n "$OPERATOR_MAX_CONNECTIONS" ] && { echo "$OPERATOR_MAX_CONNECTIONS"; return; }
    local wanted fits target_kb busy_kb base_kb=$(( SESSION_BASE_MB * 1024 ))
    wanted=$(workload_connections)
    target_kb=${WORKLOAD_WORK_MEM_TARGET_KB[$(get_workload_type)]}
    # n × base + (n × share + workers) × units × target + workers × base <= pool, solved for n (in kB).
    busy_kb=$(( BUSY_SESSION_MB * 1024 + WORK_MEM_UNITS_PER_SESSION * target_kb ))
    fits=$(( (SESSION_POOL_MB * 1024 - MAX_PARALLEL_WORKERS * (base_kb + busy_kb)) * 100 \
        / (base_kb * 100 + busy_kb * ACTIVE_CONNECTIONS_PERCENT) ))
    [ "$fits" -lt "$wanted" ] && wanted=$fits
    [ "$wanted" -lt "$MIN_CONNECTIONS" ] && wanted=$MIN_CONNECTIONS
    echo "$wanted"
}

# In kB: whole MB would truncate 1.95 MB to 1 and leave half the session memory unused.
calculate_work_mem() {
    [ -n "$OPERATOR_WORK_MEM_KB" ] && { echo "$OPERATOR_WORK_MEM_KB"; return; }
    local workload=$(get_workload_type)
    local busy=$(busy_sessions "$MAX_CONNECTIONS")
    local free=$(( SESSION_POOL_MB - (MAX_CONNECTIONS + MAX_PARALLEL_WORKERS) * SESSION_BASE_MB - busy * BUSY_SESSION_MB ))
    local value=$(( free * 1024 / (busy * WORK_MEM_UNITS_PER_SESSION) ))

    # Minimum 1MB: below it hashes and sorts of a few thousand rows spill to disk
    [ "$value" -lt 1024 ] && value=1024

    # RAM-tiered caps based on workload
    local cap=$WORK_MEM_CAP_MB

    if [ "$workload" = "dw" ] || [ "$workload" = "mixed" ]; then
        if [ "$TOTAL_RAM_MB" -ge 32768 ]; then
            cap=$WORK_MEM_DW_CAP_MB  # 256MB for 32GB+ RAM
        elif [ "$TOTAL_RAM_MB" -ge 8192 ]; then
            cap=128  # 128MB for 8-32GB RAM
        elif [ "$TOTAL_RAM_MB" -ge 2048 ]; then
            cap=64   # 64MB for 2-8GB RAM
        fi
    fi

    [ "$value" -gt $(( cap * 1024 )) ] && value=$(( cap * 1024 ))

    echo "$value"
}

calculate_wal_buffers() {
    # wal_buffers = 3% of shared_buffers, min 32KB (expressed as fraction of MB), max 16MB
    local value=$(( (SHARED_BUFFERS_MB * 3) / 100 ))

    # Minimum: 32KB = 0.03125 MB, but we work in MB, so minimum 1MB is practical
    [ "$value" -lt 1 ] && value=1

    # Maximum: 16MB
    [ "$value" -gt 16 ] && value=16

    # Special rounding: if between 14-16MB, round up to 16MB
    if [ "$value" -gt 14 ] && [ "$value" -lt 16 ]; then
        value=16
    fi

    echo "$value"
}

calculate_io_workers() {
    # io_workers: scale with CPU cores, minimum 1 for small systems
    local value=$(( CPU_CORES / 4 ))
    
    # Maximum: 32, the most PostgreSQL accepts; a higher value stops the server from starting.
    [ "$value" -lt 1 ] && value=1
    [ "$value" -gt 32 ] && value=32
    echo "$value"
}

SHARED_BUFFERS_MB=$(calculate_shared_buffers)
EFFECTIVE_CACHE_MB=$(calculate_effective_cache)
MAINTENANCE_WORK_MEM_MB=$(calculate_maintenance_work_mem)
# Half of maintenance_work_mem: three autovacuum workers each holding the full amount (PostgreSQL's default of -1)
# would reserve most of a small container for vacuum, which since PostgreSQL 17 allocates its dead-tuple store as it
# grows instead of up front, so the reservation is worst case, never the typical cost.
AUTOVACUUM_WORK_MEM_MB=$(( MAINTENANCE_WORK_MEM_MB / 2 ))
[ "$AUTOVACUUM_WORK_MEM_MB" -gt "$AUTOVACUUM_WORK_MEM_CAP_MB" ] && AUTOVACUUM_WORK_MEM_MB=$AUTOVACUUM_WORK_MEM_CAP_MB

# Leave CPU headroom for other services
# For smaller systems (<=4 cores): CPU + 1
# For larger systems: CPU × 1.5
if [ "$CPU_CORES" -le 4 ]; then
    MAX_WORKER_PROCESSES=$(( CPU_CORES + 1 ))
else
    MAX_WORKER_PROCESSES=$(( CPU_CORES + CPU_CORES / 2 ))
fi
# Minimum 8 workers to support all background workers:
# TimescaleDB (2-3), pg_cron (1), logical replication (1), telemetry (1), plus headroom
# Allow override via POSTGRES_MAX_WORKER_PROCESSES environment variable
MAX_WORKER_PROCESSES=${POSTGRES_MAX_WORKER_PROCESSES:-$MAX_WORKER_PROCESSES}
[ "$MAX_WORKER_PROCESSES" -lt 8 ] && MAX_WORKER_PROCESSES=8
[ "$MAX_WORKER_PROCESSES" -gt 64 ] && MAX_WORKER_PROCESSES=64

# Set parallel workers based on CPU cores
# For <4 cores: limit parallel workers to prevent resource exhaustion
if [ "$CPU_CORES" -ge 4 ]; then
    MAX_PARALLEL_WORKERS=$CPU_CORES
    MAX_PARALLEL_WORKERS_PER_GATHER=$(( CPU_CORES / 2 ))
    [ "$MAX_PARALLEL_WORKERS_PER_GATHER" -lt 1 ] && MAX_PARALLEL_WORKERS_PER_GATHER=1

    # PostgreSQL 11+ feature
    MAX_PARALLEL_MAINTENANCE_WORKERS=$(( CPU_CORES / 2 ))
    [ "$MAX_PARALLEL_MAINTENANCE_WORKERS" -gt 4 ] && MAX_PARALLEL_MAINTENANCE_WORKERS=4
else
    # Low-core systems: set conservative parallel worker limits
    MAX_PARALLEL_WORKERS=$CPU_CORES
    MAX_PARALLEL_WORKERS_PER_GATHER=1
    MAX_PARALLEL_MAINTENANCE_WORKERS=1
fi

# Memory the sessions need when the active share of them is busy (MB).
sessions_need_mb() {
    echo $(( (MAX_CONNECTIONS + MAX_PARALLEL_WORKERS) * SESSION_BASE_MB \
        + $(busy_sessions "$MAX_CONNECTIONS") * (BUSY_SESSION_MB * 1024 + WORK_MEM_UNITS_PER_SESSION * WORK_MEM_KB) / 1024 ))
}

STATEMENT_STATS_MB=$(calculate_statement_stats)

# Sized last: both depend on the memory every other setting above has claimed. When even the connection floor at
# 1 MB does not fit (512 MB, or dw's larger maintenance_work_mem on a small container), vacuum and maintenance
# memory are halved toward their floors before the tuning gives up and warns: they only slow vacuum and index builds.
while :; do
    SESSION_POOL_MB=$(calculate_session_pool)
    MAX_CONNECTIONS=$(calculate_max_connections)
    TUNED_MAX_CONNECTIONS=$MAX_CONNECTIONS
    [ "$MAX_CONNECTIONS" -lt "$PRIMARY_MAX_CONNECTIONS" ] && MAX_CONNECTIONS=$PRIMARY_MAX_CONNECTIONS
    WORK_MEM_KB=$(calculate_work_mem)
    [ "$(sessions_need_mb)" -le "$SESSION_POOL_MB" ] && break
    if [ "$AUTOVACUUM_WORK_MEM_MB" -gt 8 ]; then
        AUTOVACUUM_WORK_MEM_MB=$(( AUTOVACUUM_WORK_MEM_MB / 2 ))
    elif [ "$MAINTENANCE_WORK_MEM_MB" -gt 32 ]; then
        MAINTENANCE_WORK_MEM_MB=$(( MAINTENANCE_WORK_MEM_MB / 2 ))
    else
        break
    fi
done

# Calculate new parameters
WORKLOAD_TYPE=$(get_workload_type)
STORAGE_TYPE=$(get_storage_type)

WAL_BUFFERS_MB=$(calculate_wal_buffers)
IO_WORKERS=$(calculate_io_workers)

# Workload-based parameters
MIN_WAL_SIZE_MB=${WORKLOAD_MIN_WAL_MB[$WORKLOAD_TYPE]}
MAX_WAL_SIZE_MB=${WORKLOAD_MAX_WAL_MB[$WORKLOAD_TYPE]}

if [ "$WORKLOAD_TYPE" = "dw" ]; then
    DEFAULT_STATISTICS_TARGET=$DEFAULT_STATISTICS_TARGET_DW
else
    DEFAULT_STATISTICS_TARGET=$DEFAULT_STATISTICS_TARGET_STANDARD
fi

# Storage-based parameters
RANDOM_PAGE_COST=${STORAGE_RANDOM_COST[$STORAGE_TYPE]}
MAINTENANCE_IO_CONCURRENCY=${STORAGE_MAINT_IO_CONCURRENCY[$STORAGE_TYPE]}
EFFECTIVE_IO_CONCURRENCY=${STORAGE_IO_CONCURRENCY[$STORAGE_TYPE]}

# The getkey script is never run here: on a new data directory it creates the key file, and initdb (which runs
# after this script) refuses a non-empty directory. Its failures surface when the server starts.
PG_SHAREDIR=$(pg_config --sharedir)
# pg1-path is by definition the data directory this server runs (pgBackRest takes the environment over its config
# file), so archive_command and stanza-upgrade below hold even with a custom PGDATA or an old path in the config.
[ -z "$DATA_DIR" ] || export PGBACKREST_PG1_PATH="$DATA_DIR"

# WAL level configuration (logical for CDC, replica for replication, minimal for single-node)
# Default: logical (safest, enables CDC extensions like wal2json)
# Override: Set POSTGRES_WAL_LEVEL to 'minimal' (single-node) or 'replica' (read replica)
WAL_LEVEL=${POSTGRES_WAL_LEVEL:-logical}

# Validate wal_level value
case "$WAL_LEVEL" in
    minimal|replica|logical)
        ;;
    *)
        echo "[POSTGRES] ERROR: Invalid POSTGRES_WAL_LEVEL='$WAL_LEVEL' (must be: minimal, replica, or logical)" >&2
        exit 1
        ;;
esac

# Logical decoding output plugins that slots may use. Since PostgreSQL 18.6 (CVE-2026-6471) any
# plugin missing from output_plugin_libraries is refused, superusers included, and the built-in
# default lists only pgoutput and test_decoding — the shipped wal2json would stop working for CDC.
# Keep pgoutput in any override (here, -c or ALTER SYSTEM): built-in logical replication needs it.
OUTPUT_PLUGIN_LIBRARIES=${POSTGRES_OUTPUT_PLUGIN_LIBRARIES:-pgoutput,test_decoding,wal2json}

# listen_addresses comes from POSTGRES_BIND_IP and defaults to 127.0.0.1. Inside a container that means only processes
# in the same container can connect: no published port and no other container reaches it. The default stays closed on
# purpose: `-p 5432:5432` publishes on every host interface and bypasses host firewalls such as ufw, so one copied
# `docker run` would expose the database. Reaching it takes an explicit POSTGRES_BIND_IP=0.0.0.0 (or a specific
# address), which the stacks set; the log line below names that fix, because the failure is otherwise only
# "connection refused".
LISTEN_ADDR="${POSTGRES_BIND_IP:-127.0.0.1}"
# Always set listen_addresses explicitly: initdb writes listen_addresses='*' into postgresql.conf
if [ "$LISTEN_ADDR" != "127.0.0.1" ]; then
    echo "[POSTGRES] [AUTO-CONFIG] Network mode enabled → listen_addresses=${LISTEN_ADDR}"
else
    echo "[POSTGRES] [AUTO-CONFIG] Secure mode (localhost only) → listen_addresses=${LISTEN_ADDR}; only this container can connect. Set POSTGRES_BIND_IP=0.0.0.0 to accept connections through a published port or from other containers"
fi

echo "[POSTGRES] [AUTO-CONFIG] RAM: ${TOTAL_RAM_MB}MB ($RAM_SOURCE), CPU: ${CPU_CORES} cores ($CPU_SOURCE), Workload: ${WORKLOAD_TYPE}, Storage: ${STORAGE_TYPE} → shared_buffers=${SHARED_BUFFERS_MB}MB, effective_cache_size=${EFFECTIVE_CACHE_MB}MB, maintenance_work_mem=${MAINTENANCE_WORK_MEM_MB}MB, work_mem=${WORK_MEM_KB}kB, max_connections=${MAX_CONNECTIONS}, wal_buffers=${WAL_BUFFERS_MB}MB, checkpoint_completion_target=${CHECKPOINT_COMPLETION_TARGET}, min_wal_size=${MIN_WAL_SIZE_MB}MB, max_wal_size=${MAX_WAL_SIZE_MB}MB, random_page_cost=${RANDOM_PAGE_COST}, default_statistics_target=${DEFAULT_STATISTICS_TARGET}, io_workers=${IO_WORKERS}, wal_level=${WAL_LEVEL}"

# The memory model's verdict, so an operator sees what the tuning guarantees and what breaks it.
SESSIONS_NEED_MB=$(sessions_need_mb)
[ "$MAX_CONNECTIONS" -gt "$TUNED_MAX_CONNECTIONS" ] &&
    echo "[POSTGRES] [AUTO-CONFIG] max_connections: raised from ${TUNED_MAX_CONNECTIONS} to the primary's ${MAX_CONNECTIONS} (recovery cannot start below it); work_mem is fitted to it"
echo "[POSTGRES] [AUTO-CONFIG] Memory: ${ACTIVE_CONNECTIONS_PERCENT}% of max_connections busy at once (POSTGRES_ACTIVE_CONNECTIONS_PERCENT) needs ${SESSIONS_NEED_MB}MB of the ${SESSION_POOL_MB}MB left for sessions"
if [ "$SESSIONS_NEED_MB" -gt "$SESSION_POOL_MB" ]; then
    echo "[POSTGRES] [AUTO-CONFIG] WARNING: max_connections=${MAX_CONNECTIONS} with work_mem=${WORK_MEM_KB}kB can use more memory than this container has: backends may be OOM-killed when that many queries run together. Lower max_connections or work_mem, set POSTGRES_ACTIVE_CONNECTIONS_PERCENT to the share really busy at once, or give the container more memory" >&2
fi

# pg_cron lives in the database initdb creates: POSTGRES_DB, else the superuser's name (env_or_file).
CRON_DATABASE="$(env_or_file POSTGRES_DB)"
CRON_DATABASE="${CRON_DATABASE:-$cluster_admin}"

AUTO_SETTINGS=(
    "shared_buffers=${SHARED_BUFFERS_MB}MB"
    "effective_cache_size=${EFFECTIVE_CACHE_MB}MB"
    "maintenance_work_mem=${MAINTENANCE_WORK_MEM_MB}MB"
    "work_mem=${WORK_MEM_KB}kB"
    "max_connections=${MAX_CONNECTIONS}"
    "pg_stat_monitor.pgsm_max=${STATEMENT_STATS_MB}MB"
    "autovacuum_max_workers=${AUTOVACUUM_MAX_WORKERS}"
    "autovacuum_work_mem=${AUTOVACUUM_WORK_MEM_MB}MB"
    "max_worker_processes=${MAX_WORKER_PROCESSES}"
    "wal_level=${WAL_LEVEL}"
    "output_plugin_libraries=${OUTPUT_PLUGIN_LIBRARIES}"
    "shared_preload_libraries=${SHARED_PRELOAD_LIBRARIES}"
    "cron.database_name=${CRON_DATABASE}"
    "checkpoint_completion_target=${CHECKPOINT_COMPLETION_TARGET}"
    "wal_buffers=${WAL_BUFFERS_MB}MB"
    "min_wal_size=${MIN_WAL_SIZE_MB}MB"
    "max_wal_size=${MAX_WAL_SIZE_MB}MB"
    "random_page_cost=${RANDOM_PAGE_COST}"
    "default_statistics_target=${DEFAULT_STATISTICS_TARGET}"
    "maintenance_io_concurrency=${MAINTENANCE_IO_CONCURRENCY}"
    "listen_addresses=${LISTEN_ADDR}"
    "max_parallel_workers=${MAX_PARALLEL_WORKERS}"
    "max_parallel_workers_per_gather=${MAX_PARALLEL_WORKERS_PER_GATHER}"
    "max_parallel_maintenance_workers=${MAX_PARALLEL_MAINTENANCE_WORKERS}"
    "effective_io_concurrency=${EFFECTIVE_IO_CONCURRENCY}"
    # Set explicitly so the path does not depend on how pgsodium resolves its share directory.
    "pgsodium.getkey_script=${PGSODIUM_GETKEY_PATH}"
    # Parallel queries and index builds keep their shared state in dynamic shared memory. PostgreSQL's Linux default,
    # posix, puts it in /dev/shm, which Docker, Kubernetes and CI runners mount at 64 MB: a parallel hash join or a
    # parallel pgvector HNSW build (sized by maintenance_work_mem) then fails with "could not resize shared memory
    # segment … No space left on device". System V segments come from RAM under the container's memory limit, the limit
    # auto-tuning already sizes against; a container's own IPC namespace has the kernel defaults (shmmax and shmall
    # effectively unlimited, 4096 segments). posix stays one -c away for --ipc=host on a host with low SysV limits.
    # Rejected: shm_size in compose (docker run and Kubernetes still fail; any size is a guess); mmap (writes the
    # shared pages to the data volume); serial builds when /dev/shm is small (hash joins still fail).
    "dynamic_shared_memory_type=sysv"
)
# Vault's default names the old major's share directory, which this image lacks, so the old server would not start.
[ -z "$MIGRATE_ONLY" ] || AUTO_SETTINGS+=("vault.getkey_script=${PGSODIUM_GETKEY_PATH}")
# PostgreSQL 19 replaced io_workers with a pool that grows under load, by default from 2 to 8 workers. The memory fit
# counts no workers beyond this limit: 8 of them raised the peak at 512 MB by about 11 MB.
if [ "$SERVER_MAJOR" -ge 19 ]; then
    AUTO_SETTINGS+=("io_min_workers=1" "io_max_workers=${IO_WORKERS}")
else
    AUTO_SETTINGS+=("io_workers=${IO_WORKERS}")
fi
# wal_level=minimal requires max_wal_senders=0 (no replication)
if [ "$WAL_LEVEL" = "minimal" ]; then
    AUTO_SETTINGS+=("max_wal_senders=0")
fi

# pgsodium root key, read by the image's pgsodium_getkey (its header explains where it lives). The operator's
# PGSODIUM_KEY_FILE is checked here so a wrong path or content stops the container naming it, before the
# server would stop on it with a less direct message.
# Images before per-database keys shipped one fixed key, published in this repository. A data directory they
# created may hold data encrypted with it, and a new key would make that data unreadable, so it keeps that key
# as its key file and every start warns until the operator rotates it (docs/PGSODIUM-SETUP.md).
# An operator who mounts their own pgsodium_getkey owns the key, so none of this applies: the image's script
# differs from the pristine copy the image keeps beside it.
readonly PUBLISHED_PGSODIUM_KEY=4670bdf714d653c15779e67e0bb6012f1e229c86edbdf75285f3c592670cece2
pgsodium_key_file=""
if cmp -s "$PGSODIUM_GETKEY_PATH" /usr/local/share/aza-pg/pgsodium_getkey; then
    image_getkey=true
elif [ $? -eq 1 ]; then
    image_getkey=false
else # cmp could not read one of them: the image is broken, and guessing either way could pick the wrong key
    printf '%s\n' "[POSTGRES] [AUTO-CONFIG] ERROR: cannot compare pgsodium_getkey with the image's copy" >&2
    exit 1
fi
if [ "$image_getkey" = false ] || [ "$STARTS_SERVER" = false ]; then
    : # A configuration query must never create a key or change its recorded source.
elif [ -n "${PGSODIUM_KEY_FILE:-}" ]; then
    operator_key=$(as_postgres cat "$PGSODIUM_KEY_FILE" 2>/dev/null | tr -d '[:space:]' || true)
    if ! [[ "$operator_key" =~ ^[0-9a-fA-F]{64}$ ]]; then
        printf '%s\n' "[POSTGRES] [AUTO-CONFIG] ERROR: PGSODIUM_KEY_FILE=${PGSODIUM_KEY_FILE} must be readable by postgres and hold 64 hex characters; create one with: head -c 32 /dev/urandom | od -An -v -tx1 | tr -d ' \\n'" >&2
        exit 1
    fi
    pgsodium_key_file="$PGSODIUM_KEY_FILE"
    # An existing data directory already has a key, and data encrypted under it is unreadable under any other, so
    # the file must hold that same key. Its key is the data-directory key file when present, else (a directory made
    # by an image that predates per-database keys and never started on a later one) the published key. A directory
    # created with PGSODIUM_KEY_FILE has no key the entrypoint can read; one created with the operator's own
    # getkey needs that getkey.
    key_source=$(as_postgres cat "${PGDATA}/pgsodium_key_source" 2>/dev/null || true)
    if [ ! -f "${PGDATA}/PG_VERSION" ] || [ "$key_source" = "PGSODIUM_KEY_FILE" ]; then
        :
    elif [ "$key_source" = "pgsodium_getkey" ]; then
        printf '%s\n' "[POSTGRES] [AUTO-CONFIG] ERROR: this data directory was created with your own pgsodium_getkey, which is not mounted now; mount it again (docs/PGSODIUM-SETUP.md)" >&2
        exit 1
    else
        directory_key_file="${PGDATA}/pgsodium_root.key"
        if [ -e "$directory_key_file" ]; then
            directory_key=$(as_postgres cat "$directory_key_file" 2>/dev/null | tr -d '[:space:]' || true)
            directory_key_name="the key in ${directory_key_file}"
        elif [ -z "$key_source" ]; then
            directory_key="$PUBLISHED_PGSODIUM_KEY"
            directory_key_name="the key older aza-pg images published"
        else
            printf '%s\n' "[POSTGRES] [AUTO-CONFIG] ERROR: ${directory_key_file} is missing, but this data directory was created with it; restore it from a backup: data encrypted under it cannot be read without it (docs/PGSODIUM-SETUP.md)" >&2
            exit 1
        fi
        if [ "${operator_key,,}" != "${directory_key,,}" ]; then
            printf '%s\n' "[POSTGRES] [AUTO-CONFIG] ERROR: PGSODIUM_KEY_FILE=${PGSODIUM_KEY_FILE} holds a different key than this data directory uses (${directory_key_name}); data encrypted under that key would be unreadable. Put that key in the file, or unset PGSODIUM_KEY_FILE; to change the key, see docs/PGSODIUM-SETUP.md, section \"Rotating the published key\"" >&2
            exit 1
        fi
        # The same key: from now on it comes from the operator's file, so the copy in the data directory may go.
        # shellcheck disable=SC2016 # $1 is the inner sh's argument
        as_postgres sh -c 'printf "%s\n" PGSODIUM_KEY_FILE > "$1"' sh "${PGDATA}/pgsodium_key_source"
    fi
else
    pgsodium_key_file="${PGDATA}/pgsodium_root.key"
    if [ -f "${PGDATA}/PG_VERSION" ] && [ ! -e "$pgsodium_key_file" ]; then
        # Data directories this image creates record their key's home (initdb script 00-pgsodium-key.sh); with that
        # record present a missing key is an operator error, and the published key would silently replace it.
        key_source=$(as_postgres cat "${PGDATA}/pgsodium_key_source" 2>/dev/null || true)
        if [ "$key_source" = "PGSODIUM_KEY_FILE" ]; then
            printf '%s\n' "[POSTGRES] [AUTO-CONFIG] ERROR: this data directory was created with PGSODIUM_KEY_FILE, which is not set now; set it to the same key file (docs/PGSODIUM-SETUP.md)" >&2
            exit 1
        elif [ "$key_source" = "pgsodium_getkey" ]; then
            printf '%s\n' "[POSTGRES] [AUTO-CONFIG] ERROR: this data directory was created with your own pgsodium_getkey, which is not mounted now; mount it again (docs/PGSODIUM-SETUP.md)" >&2
            exit 1
        elif [ -n "$key_source" ]; then
            printf '%s\n' "[POSTGRES] [AUTO-CONFIG] ERROR: ${pgsodium_key_file} is missing, but this data directory was created with it; restore it from a backup: data encrypted under it cannot be read without it (docs/PGSODIUM-SETUP.md)" >&2
            exit 1
        fi
        # shellcheck disable=SC2016 # $1/$2 are the inner sh's arguments
        as_postgres sh -c 'umask 077 && printf "%s\n" "$1" > "$2"' sh "$PUBLISHED_PGSODIUM_KEY" "$pgsodium_key_file"
    fi
fi
current_key=""
[ -z "$pgsodium_key_file" ] || current_key=$(as_postgres cat "$pgsodium_key_file" 2>/dev/null | tr -d '[:space:]' || true)
if [ "${current_key,,}" = "$PUBLISHED_PGSODIUM_KEY" ]; then
    echo "[POSTGRES] [AUTO-CONFIG] WARNING: pgsodium uses the key older aza-pg images published (${pgsodium_key_file}); anyone can decrypt data encrypted with it. Rotate it: docs/PGSODIUM-SETUP.md, section \"Rotating the published key\"" >&2
fi

# A config-file string literal doubles single quotes and treats backslash as an escape character.
conf_line() {
    local q="'" text="${2//\\/\\\\}"
    printf "%s '%s'\n" "$1" "${text//$q/$q$q}"
}

# /var/run/postgresql is PostgreSQL's socket directory, writable even on read-only root filesystems.
AUTO_CONFIG_DIR=/var/run/postgresql
[ -w "$AUTO_CONFIG_DIR" ] || AUTO_CONFIG_DIR="${TMPDIR:-/tmp}"
AUTO_CONFIG_FILE="${AUTO_CONFIG_DIR}/aza-auto-config.conf"
{
    echo "# Written at every start by docker-auto-config-entrypoint.sh; edits here are lost."
    echo "# Override a value with ALTER SYSTEM or -c name=value; postgresql.conf values below are replaced."
    # Later lines win, so the order is the precedence: aza-pg's base settings (logging, telemetry off, …) for every
    # container, then WAL defaults, the operator's file and auto-tuning. A plain include, not include_if_exists: the image ships
    # the file, and a missing one should stop the server rather than silently drop the base settings.
    echo "include '/etc/postgresql/postgresql-base.conf'"
    # WAL can live on another device. CoW can make zero filling and reuse costly,
    # but write savings do not predict latency. Opt in per deployment, never in PGDATA.
    case "${POSTGRES_WAL_PROFILE:-default}" in
        default) ;;
        zfs)
            conf_line "wal_init_zero =" off
            conf_line "wal_recycle =" off
            conf_line "wal_compression =" zstd
            ;;
        *)
            echo "[POSTGRES] ERROR: Set POSTGRES_WAL_PROFILE to default or zfs for the WAL filesystem." >&2
            exit 1
            ;;
    esac
    conf_line include "$OPERATOR_CONFIG"
    for setting in "${AUTO_SETTINGS[@]}"; do
        conf_line "${setting%%=*} =" "${setting#*=}"
    done
} > "$AUTO_CONFIG_FILE"
chmod 0644 "$AUTO_CONFIG_FILE"

# One log line per tuned setting that does not take the tuned value, so no operator value is silently overridden
# or silently ignored. postgresql.conf values are compared through `postgres -C`, which prints PostgreSQL's base
# units (8kB pages, kB) and needs an initialised data directory, so the check skips the very first start. A file
# value equal to what initdb writes is indistinguishable from initdb's own lines, and one equal to the tuned value
# changes nothing; neither is reported. initdb writes the image's postgresql.conf.sample (listen_addresses = '*' — the
# official image sets it there) plus lines holding the built-in default (max_connections = 100, …), so that sample is
# the baseline.
for setting in "${AUTO_SETTINGS[@]}"; do
    name="${setting%%=*}"
    tuned="${setting#*=}"
    # The memory fit takes an operator's max_connections or work_mem as an input, so no tuned value exists to override.
    fitted=""
    [ "$name" = max_connections ] && fitted=$OPERATOR_MAX_CONNECTIONS
    [ "$name" = work_mem ] && [ -n "$OPERATOR_WORK_MEM_KB" ] && fitted=$OPERATOR_WORK_MEM
    if [ -n "$fitted" ]; then
        echo "[POSTGRES] [AUTO-CONFIG] ${name}: operator value ${fitted} used as given; the memory fit sizes the rest around it"
        continue
    fi
    if [ -n "${OPERATOR_SET[$name]+set}" ]; then
        echo "[POSTGRES] [AUTO-CONFIG] ${name}: -c ${OPERATOR_SET[$name]} overrides auto-tuned ${tuned}"
        continue
    fi
    altered="${ALTERED[$name]-}"
    if [ -n "$altered" ]; then
        echo "[POSTGRES] [AUTO-CONFIG] ${name}: ALTER SYSTEM ${altered} overrides auto-tuned ${tuned}"
        continue
    fi
    [ -f "${DATA_DIR}/PG_VERSION" ] || continue
    in_file=$(as_postgres postgres -D "$DATA_DIR" -c "config_file=${OPERATOR_CONFIG}" -C "$name" 2>/dev/null) || continue
    initdb_value=$(as_postgres postgres -D "$DATA_DIR" -c "config_file=${PG_SHAREDIR}/postgresql.conf.sample" -C "$name" 2>/dev/null) || continue
    [ "$in_file" != "$initdb_value" ] || continue
    applied=$(as_postgres postgres -D "$DATA_DIR" -c config_file=/dev/null -c "${name}=${tuned}" -C "$name" 2>/dev/null) || applied="$tuned"
    if [ "$in_file" != "$applied" ]; then
        echo "[POSTGRES] [AUTO-CONFIG] ${name}: ${in_file} from ${OPERATOR_CONFIG} is ignored, auto-tuned ${applied} applies (base units; override with ALTER SYSTEM or -c)"
    fi
done

if [ "$STARTS_SERVER" = false ]; then
    # Upstream treats -C as a server start and runs initdb on an empty volume.
    # Pass the query first so other flags cannot consume it as their argument.
    as_postgres postgres -C "$query" -c "config_file=${AUTO_CONFIG_FILE}" "${OPERATOR_ARGS[@]}"
    exit
fi

# A server recovering WAL (standby.signal: a replica; recovery.signal: a backup restore) refuses to start with
# "insufficient parameter settings" when any of these five is below the value the primary ran with: they size
# shared-memory arrays that replayed WAL must fit into. pg_control records the primary's values. Auto-tuning sizes
# max_connections and max_worker_processes from this container's RAM and CPUs, so a replica smaller than its primary
# never started. Each one below the primary's is raised to it, as -c after every operator argument because nothing
# lower can work; `postgres -C` with the same arguments gives the value the server would otherwise use.
RAISE_ARGS=()
if [ -f "${DATA_DIR}/standby.signal" ] || [ -f "${DATA_DIR}/recovery.signal" ]; then
    for pair in max_connections:max_connections max_worker_processes:max_worker_processes \
        max_wal_senders:max_wal_senders max_prepared_transactions:max_prepared_xacts \
        max_locks_per_transaction:max_locks_per_xact; do
        name="${pair%%:*}"
        primary=$(awk -F ': *' -v l="${pair#*:} setting" '$1 == l { print $2 }' <<<"$PRIMARY_CONTROLDATA")
        current=$(as_postgres postgres -D "$DATA_DIR" -c "config_file=${AUTO_CONFIG_FILE}" "${OPERATOR_ARGS[@]}" -C "$name")
        if ! [[ "$primary" =~ ^[0-9]+$ && "$current" =~ ^[0-9]+$ ]]; then
            echo "[POSTGRES] [AUTO-CONFIG] ERROR: cannot compare ${name} with the primary's (pg_controldata: '${primary}', postgres -C: '${current}'); the line format of pg_controldata -D ${DATA_DIR} may have changed" >&2
            exit 1
        fi
        if [ "$current" -lt "$primary" ]; then
            echo "[POSTGRES] [AUTO-CONFIG] ${name}: raised from ${current} to the primary's ${primary} (recovery cannot start below it)"
            RAISE_ARGS+=(-c "${name}=${primary}")
        fi
    done
fi

# The first start on a different image fixes, before the server serves clients, what an image change breaks in an
# existing data directory. The data directory records the image it last did this for (aza-pg-image); the key is the
# resolved server binary: nixpkgs' withPackages wraps bin/postgres in the env's own store path, which changes with
# any extension as well as with glibc, ICU or anything else the server links, so other starts cost one file read. A private socket and a
# trust-only hba_file keep clients out and need no password whatever pg_hba.conf says. Standbys get these fixes through
# WAL from their primary; a restore gets them on the next start once it has finished. Connections go to database
# postgres, as pgflow-upgrade's do: releases made template1 refuse connections.
# 1. TimescaleDB's loader opens the library of each database's INSTALLED version (timescaledb-<version>.so) and the
#    image ships only its own, so a database on an older one fails every statement except
#    `ALTER EXTENSION timescaledb UPDATE`, which must be the session's first and needs timescaledb preloaded (hence the
#    image's config file). VERBOSITY=sqlstate makes "not installed in this database" (42704) exact; it is the last
#    line, after any connection-time warning, which client_min_messages does not reach.
# 2. A libc collation's version is glibc's, and glibc can change sort order between versions (2.28 did), so a text
#    index built under the old glibc can silently miss rows under the new one. en_US.utf8 (every release's default)
#    between glibc versions measured to sort it the same only records the new version, so the move from Debian's
#    glibc to the Nix image's costs no rebuild. Any other libc collation version change rebuilds every index
#    that orders, or filters, by such a collation, then records the new version: correct by construction, at the cost
#    of startup time. Range partitions and CHECKs that compare text in that order cannot be rebuilt, so they stop the
#    container naming the fix. One DO per database: all of it lands or none. ICU collations are left alone: their
#    versions track order changes too, and PostgreSQL warns where one is used.
IMAGE_MIGRATED_FILE="${DATA_DIR}/aza-pg-image"
REBUILD_FOR_GLIBC=$(cat <<'SQL'
DO $$DECLARE same text[] := '{2.41,2.44}'; colls oid[]; idx regclass[]; i regclass; c regcollation; bad text; BEGIN
    -- en_US between glibc versions in "same" only records the version; refreshed first, they are no longer stale
    -- below, so only unmeasured changes are rebuilt. A version joins "same" only on a "same" verdict from
    -- scripts/nix/compare-en-us-order.ts, which sorts in PostgreSQL itself: any other sorter (coreutils sort, ICU,
    -- a language runtime) orders differently and measures nothing about these indexes. A wrong entry corrupts silently.
    FOR c IN SELECT oid FROM pg_collation WHERE collprovider = 'c' AND collcollate LIKE 'en\_US.%'
        AND collversion <> pg_collation_actual_version(oid) AND collversion = ANY (same)
        AND pg_collation_actual_version(oid) = ANY (same) LOOP
        EXECUTE format('ALTER COLLATION %s REFRESH VERSION', c);
    END LOOP;
    IF (SELECT datlocprovider = 'c' AND datcollate LIKE 'en\_US.%' AND datcollversion <> pg_database_collation_actual_version(oid)
            AND datcollversion = ANY (same) AND pg_database_collation_actual_version(oid) = ANY (same)
            FROM pg_database WHERE datname = current_database()) THEN
        EXECUTE format('ALTER DATABASE %I REFRESH COLLATION VERSION', current_database());
    END IF;
    SELECT array_agg(oid) INTO colls FROM pg_collation
        WHERE collprovider = 'c' AND collversion IS DISTINCT FROM pg_collation_actual_version(oid);
    IF (SELECT datlocprovider = 'c' AND datcollversion IS DISTINCT FROM pg_database_collation_actual_version(oid)
            FROM pg_database WHERE datname = current_database()) THEN
        colls := colls || 100::oid; -- "default": the collation of the database itself
    END IF;
    IF colls IS NULL THEN RETURN; END IF;
    SELECT string_agg(o, ', ') INTO bad FROM (
        SELECT format('range partitioning of %s', partrelid::regclass) o FROM pg_partitioned_table
            WHERE partstrat = 'r' AND partcollation::oid[] && colls
        UNION ALL
        SELECT format('CHECK %I on %s', con.conname, con.conrelid::regclass) FROM pg_constraint con
            WHERE con.contype = 'c' AND EXISTS (SELECT FROM pg_attribute a WHERE a.attrelid = con.conrelid
                AND a.attnum = ANY (con.conkey) AND a.attcollation = ANY (colls))
            -- Operators come from the stored expression: pg_depend records none on builtin (pinned) operators.
            AND EXISTS (SELECT FROM regexp_matches(con.conbin::text, ':opno (\d+)', 'g') m JOIN pg_operator op
                ON op.oid = m[1]::oid JOIN pg_type t ON t.oid = op.oprleft
                WHERE op.oprname IN ('<', '<=', '>', '>=') AND t.typcollation <> 0)) s;
    IF bad IS NOT NULL THEN
        RAISE EXCEPTION 'database %: % compare text in a libc collation order that changed with glibc, and no rebuild re-sorts them. Re-create them (docs/UPGRADING.md), then start the container again', current_database(), bad;
    END IF;
    -- Key or expression collations, plus every column an index reads (the predicate of a partial index included).
    SELECT array_agg(DISTINCT x.indexrelid::regclass) INTO idx FROM pg_index x WHERE x.indcollation::oid[] && colls
        OR EXISTS (SELECT FROM pg_depend d JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
            WHERE d.classid = 'pg_class'::regclass AND d.objid = x.indexrelid AND d.refclassid = 'pg_class'::regclass
            AND a.attcollation = ANY (colls));
    PERFORM set_config('client_min_messages', 'notice', true);
    RAISE NOTICE '[POSTGRES] [AUTO-CONFIG] database %: glibc changed its libc collation order; rebuilt % index(es) that depend on it', current_database(), coalesce(cardinality(idx), 0);
    FOREACH i IN ARRAY coalesce(idx, '{}') LOOP EXECUTE format('REINDEX INDEX %s', i); END LOOP;
    FOR c IN SELECT oid FROM pg_collation WHERE oid = ANY (colls) AND oid <> 100 LOOP
        EXECUTE format('ALTER COLLATION %s REFRESH VERSION', c);
    END LOOP;
    IF 100 = ANY (colls) THEN EXECUTE format('ALTER DATABASE %I REFRESH COLLATION VERSION', current_database()); END IF;
END$$
SQL
)
# Extensions created in this database whose SQL version differs from the one the image ships: a new library over old
# SQL is buggy (fixes live in the update scripts) or fails outright. Only CREATEd extensions are listed, so opt-in ones
# nobody enabled stay absent, and one the image no longer ships has no pg_available_extensions row and is left alone.
# TimescaleDB is excluded: its update must be the session's first command (migrate_database). With no upstream update
# path (plpgsql_check), DROP + CREATE in the same schema rebuilds it; DROP deletes member tables, so an extension owning
# any stops the container instead, and DROP without CASCADE refuses, naming them, when user objects depend on it.
UPDATE_EXTENSIONS=$(cat <<'SQL'
DO $$DECLARE e record; t record; has_rows boolean; BEGIN
    FOR e IN SELECT x.oid, x.extname, x.extversion, n.nspname, a.default_version FROM pg_extension x
        JOIN pg_namespace n ON n.oid = x.extnamespace JOIN pg_available_extensions a ON a.name = x.extname
        WHERE x.extversion <> a.default_version AND x.extname <> 'timescaledb' LOOP
        PERFORM set_config('client_min_messages', 'notice', true);
        IF EXISTS (SELECT FROM pg_extension_update_paths(e.extname)
                WHERE source = e.extversion AND target = e.default_version AND path IS NOT NULL) THEN
            RAISE NOTICE '[POSTGRES] [AUTO-CONFIG] database %: extension % % -> %', current_database(), e.extname, e.extversion, e.default_version;
            EXECUTE format('ALTER EXTENSION %I UPDATE', e.extname);
        ELSIF EXISTS (SELECT FROM pg_depend d JOIN pg_class c ON c.oid = d.objid WHERE d.classid = 'pg_class'::regclass
                AND d.refclassid = 'pg_extension'::regclass AND d.refobjid = e.oid AND d.deptype = 'e' AND c.relkind IN ('r', 'p')) THEN
            RAISE EXCEPTION 'database %: extension % has no update path from % to % and owns tables, so it cannot be recreated without losing them. Export its data, run DROP EXTENSION % and CREATE EXTENSION %, restore, then start the container again', current_database(), e.extname, e.extversion, e.default_version, e.extname, e.extname;
        ELSE
            RAISE NOTICE '[POSTGRES] [AUTO-CONFIG] database %: extension % % -> % (recreated: upstream ships no update path)', current_database(), e.extname, e.extversion, e.default_version;
            EXECUTE format('DROP EXTENSION %I', e.extname);
            EXECUTE format('CREATE EXTENSION %I SCHEMA %I', e.extname, e.nspname);
        END IF;
    END LOOP;
    -- An extension the image no longer ships (its control file is gone) breaks every later use and every pg_dump
    -- restore. Dropping it loses nothing when its own tables hold no rows; otherwise the operator decides.
    FOR e IN SELECT x.oid, x.extname FROM pg_extension x
        WHERE NOT EXISTS (SELECT FROM pg_available_extensions a WHERE a.name = x.extname) LOOP
        PERFORM set_config('client_min_messages', 'notice', true);
        FOR t IN SELECT c.oid::regclass AS rel FROM pg_depend d JOIN pg_class c ON c.oid = d.objid
                WHERE d.classid = 'pg_class'::regclass AND d.refclassid = 'pg_extension'::regclass
                AND d.refobjid = e.oid AND d.deptype = 'e' AND c.relkind IN ('r', 'p') LOOP
            EXECUTE format('SELECT EXISTS (SELECT FROM %s)', t.rel) INTO has_rows;
            IF has_rows THEN
                RAISE EXCEPTION 'database %: extension % is no longer in this image and its table % holds rows. Export them, run DROP EXTENSION %, then start the container again (or keep the previous image)', current_database(), e.extname, t.rel, e.extname;
            END IF;
        END LOOP;
        RAISE NOTICE '[POSTGRES] [AUTO-CONFIG] database %: extension % dropped (no longer in this image; its tables were empty)', current_database(), e.extname;
        EXECUTE format('DROP EXTENSION %I', e.extname);
    END LOOP;
END$$
SQL
)
image_key=$(readlink -f "$(command -v postgres)")
previous_image=$(as_postgres cat "$IMAGE_MIGRATED_FILE" 2>/dev/null || true)
# PostgreSQL 18.7 fixed two index corruptions without repairing existing indexes (its release notes order a REINDEX):
# btree de-duplication on unconstrained bpchar columns (CHAR(n) is safe) returned wrong index-only results, and pg_trgm
# GiST entries could lose their format flag. Rebuilt once, when the previous image ran an older server: the marker
# holds that image's server path, which Nix names <hash>-postgresql-and-plugins-<version>; markers written by
# Debian-built images name no version and count as older. Expression keys are not inspected (none ships bpchar ones).
previous_server=$(printf '%s' "$previous_image" | sed -n 's#.*-postgresql-and-plugins-\([0-9.]*\)/.*#\1#p')
if [ "$(printf '%s\n' "${previous_server:-0}" 18.7 | sort -V | head -n1)" != 18.7 ]; then
    REINDEX_FOR_18_7=$(cat <<'SQL'
DO $$DECLARE i regclass; BEGIN
    FOR i IN SELECT x.indexrelid::regclass FROM pg_index x JOIN pg_class c ON c.oid = x.indexrelid
        JOIN pg_am am ON am.oid = c.relam
        WHERE (am.amname = 'btree' AND EXISTS (SELECT FROM pg_attribute a WHERE a.attrelid = x.indrelid
                AND a.attnum = ANY (x.indkey) AND a.atttypid = 'bpchar'::regtype AND a.atttypmod = -1))
            OR EXISTS (SELECT FROM pg_opclass o WHERE o.oid = ANY (x.indclass) AND o.opcname = 'gist_trgm_ops') LOOP
        PERFORM set_config('client_min_messages', 'notice', true);
        RAISE NOTICE '[POSTGRES] [AUTO-CONFIG] database %: rebuilding % (index corruption fixed in PostgreSQL 18.7)', current_database(), i;
        EXECUTE format('REINDEX INDEX %s', i);
    END LOOP;
END$$
SQL
)
fi
migrate_sql() { # database, then psql arguments; failures are collected, the container stops after the server does
    local db="$1" out
    shift
    out=$(PGOPTIONS="-c client_min_messages=error" as_postgres psql -X -q -U "$cluster_admin" -h "$update_dir" -d "$db" -v ON_ERROR_STOP=1 "$@" 2>&1) ||
        { [ "${out##*$'\n'}" = "ERROR:  42704" ] && return; update_failed+="${db}: ${out}"$'\n'; return; }
    [ -z "$out" ] || printf '%s\n' "${out//NOTICE:  /}" >&2 # REBUILD_FOR_GLIBC's report
}
migrate_database() {
    migrate_sql "$1" -v VERBOSITY=sqlstate -c "ALTER EXTENSION timescaledb UPDATE"
    migrate_sql "$1" -c "$UPDATE_EXTENSIONS"
    migrate_sql "$1" -c "$REBUILD_FOR_GLIBC"
    [ -z "${REINDEX_FOR_18_7:-}" ] || migrate_sql "$1" -c "$REINDEX_FOR_18_7"
}
# A postmaster.pid left by an unclean stop (OOM kill, docker kill, stop timeout) names a PID that a fresh container
# reuses: tini is PID 1, which older images' postmaster recorded, and later PIDs come back in the same order.
# PostgreSQL ignores a stale lock only when that PID is its own or its parent's, so the temporary server below (a
# pg_ctl child) would refuse to start on every such data directory. Nothing in this container runs postgres yet, and the
# flock above keeps any other container's server off this directory, so a lock not naming a live postgres here is
# stale.
if [ -f "${DATA_DIR}/postmaster.pid" ]; then
    lock_pid="" lock_comm=""
    read -r lock_pid <"${DATA_DIR}/postmaster.pid" || true
    read -r lock_comm 2>/dev/null <"/proc/${lock_pid:-0}/comm" || true
    if [ "$lock_comm" != postgres ]; then
        rm -f "${DATA_DIR}/postmaster.pid"
        echo "[POSTGRES] [AUTO-CONFIG] removed the stale postmaster.pid an unclean stop left (PID ${lock_pid:-unknown} is not a running server)" >&2
    fi
fi
if [ -f "${DATA_DIR}/PG_VERSION" ] && [ ! -f "${DATA_DIR}/standby.signal" ] &&
    [ ! -f "${DATA_DIR}/recovery.signal" ] && { [ "$previous_image" != "$image_key" ] || [ -n "$MIGRATE_ONLY" ]; }; then
    update_dir=$(as_postgres mktemp -d)
    # shellcheck disable=SC2016 # $1 is the inner sh's argument
    as_postgres sh -c 'printf "local all all trust\n" > "$1/pg_hba.conf"' sh "$update_dir"
    as_postgres pg_ctl -D "$DATA_DIR" -w -l "${update_dir}/server.log" -o "-c config_file=${AUTO_CONFIG_FILE} -c listen_addresses= -c unix_socket_directories=${update_dir} -c hba_file=${update_dir}/pg_hba.conf" start >/dev/null ||
        { cat "${update_dir}/server.log" >&2; exit 1; }
    update_failed=""
    echo "[POSTGRES] [AUTO-CONFIG] first start on this image: updating extensions and rebuilding indexes whose text order changed with glibc; clients wait until it is done" >&2
    # Each pgBackRest stanza records the cluster's system id and major; after a major upgrade archive_command fails
    # until stanza-upgrade, so it runs before the steps below write WAL (the archiver would retry every segment and
    # stall this start). It is a no-op otherwise ("already up to date"), so it runs on every image change, retried
    # with the rest until it succeeds, and no state records whether an upgrade happened. `pgbackrest info` lists no
    # stanzas (exit 0) where pgBackRest is not configured; its "stanza: <name>" lines name the configured ones.
    if stanzas=$(as_postgres pgbackrest info 2>&1); then
        for stanza in $(printf '%s\n' "$stanzas" | sed -n 's/^stanza: //p'); do
            # Exit 0 means the stanza now matches this cluster (upgraded or already so): the operator's proof that
            # backups follow it.
            if out=$(as_postgres pgbackrest --stanza="$stanza" --pg1-socket-path="$update_dir" stanza-upgrade 2>&1); then
                echo "[POSTGRES] [AUTO-CONFIG] pgBackRest stanza '${stanza}' matches this cluster" >&2
            else
                update_failed+="pgbackrest --stanza=${stanza} stanza-upgrade: ${out}"$'\n'
            fi
        done
    else
        update_failed+="pgbackrest info (its repository must be reachable to keep backups working): ${stanzas}"$'\n'
    fi
    # postgres first: until then an older timescaledb there fails the queries below too. A command substitution, not
    # `< <(…)`: a failed listing must stop the container, never read as "no databases". template0 records no version.
    migrate_database postgres
    # A database refusing connections (releases made template1 so) only records the version: no session ever put a
    # user index in it, and catalog indexes sort by C, which glibc does not change.
    migrate_sql postgres -c "DO \$\$DECLARE d name; BEGIN
        FOR d IN SELECT datname FROM pg_database WHERE NOT datallowconn AND datlocprovider = 'c'
            AND datcollversion <> pg_database_collation_actual_version(oid) LOOP
            EXECUTE format('ALTER DATABASE %I REFRESH COLLATION VERSION', d);
        END LOOP; END\$\$"
    databases=$(PGOPTIONS="-c client_min_messages=error" as_postgres psql -X -U "$cluster_admin" -h "$update_dir" -d postgres -tA \
        -c "SELECT datname FROM pg_database WHERE datallowconn AND datname <> 'postgres'")
    while IFS= read -r db; do
        [ -z "$db" ] || migrate_database "$db"
    done <<<"$databases"
    # pg_upgrade carries planner statistics since PostgreSQL 18 but not extended ones (CREATE STATISTICS), so after a
    # major upgrade the first queries would plan blind. --missing-stats-only makes it a no-op otherwise, so like
    # stanza-upgrade above it runs on every image change.
    as_postgres vacuumdb -U "$cluster_admin" -h "$update_dir" --all --analyze-in-stages --missing-stats-only -q ||
        update_failed+="vacuumdb --analyze-in-stages failed"$'\n'
    as_postgres pg_ctl -D "$DATA_DIR" -w -m fast stop >/dev/null
    if [ -n "$update_failed" ]; then
        printf '%s\n%s' "[POSTGRES] [AUTO-CONFIG] ERROR: the first start on this image could not bring these databases up to it, so the server was not started; every step is idempotent and the next start retries them all:" "$update_failed" >&2
        exit 1
    fi
    # shellcheck disable=SC2016 # $1/$2/$3 are the inner sh's arguments
    as_postgres sh -c 'printf "%s\n" "$1" > "$2" && rm -rf "$3"' sh "$image_key" "$IMAGE_MIGRATED_FILE" "$update_dir"
    echo "[POSTGRES] [AUTO-CONFIG] data directory brought up to ${MIGRATE_ONLY:+the pinned PostgreSQL }${MIGRATE_ONLY:-this image}: extensions at the shipped versions, en_US collation versions current"
fi
[ -z "$MIGRATE_ONLY" ] || exit 0

# Keep the superuser password out of the server's environment. Upstream file_env exports POSTGRES_PASSWORD (or the
# content of POSTGRES_PASSWORD_FILE) and its final `exec "$@"` hands it to postgres, so the postmaster kept the
# secret in /proc/<pid>/environ for its whole life, readable by any process running as postgres. The password is needed only while initialising an empty
# data directory, by functions in the same shell. Upstream supports being sourced (`_is_sourced`), so source it and
# un-export the variable right after docker_setup_env: init still sees it as a shell variable; exec'd postgres does
# not inherit it. Root is skipped on purpose: upstream then re-executes itself as postgres via gosu and needs the
# exported value, so a container started as root keeps upstream behaviour; the image's default user is postgres.
# Upstream is written for `set -Eeo pipefail`, not nounset: its functions test optional variables bare.
set +u
# shellcheck source=/dev/null
source /usr/local/bin/docker-entrypoint.sh
eval "upstream_$(declare -f docker_setup_env)"
docker_setup_env() {
    upstream_docker_setup_env
    if (( EUID != 0 )); then export -n POSTGRES_PASSWORD; fi
}
_main postgres -c "config_file=${AUTO_CONFIG_FILE}" "${OPERATOR_ARGS[@]}" "${RAISE_ARGS[@]}"
