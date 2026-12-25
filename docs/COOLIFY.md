# One database in Coolify

Runs the image as a [Coolify](https://coolify.io) PostgreSQL resource. For a database with a pooler and monitoring, use the [VPS deployment](DEPLOYMENT.md).

1. Create a PostgreSQL resource (Databases → PostgreSQL) with the image `ghcr.io/fluxo-kt/aza-pg:19`.
2. **In Persistent Storage, change the Destination Path to `/var/lib/postgresql`.** Coolify's default `/var/lib/postgresql/data` is the layout from before PostgreSQL 18; with it the image refuses to start.
3. Set the environment variables below. At least `POSTGRES_PASSWORD` and `POSTGRES_BIND_IP=0.0.0.0`.
4. Start it.

| Variable                 | Set it to                                                                                                                                                                          |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POSTGRES_PASSWORD`      | A strong password (required)                                                                                                                                                       |
| `POSTGRES_BIND_IP`       | `0.0.0.0`. The default `127.0.0.1` accepts connections only from inside the container, so no application could connect. The port is public only if you add it under Ports Mappings |
| `POSTGRES_USER`          | Superuser name, `postgres` by default                                                                                                                                              |
| `POSTGRES_DB`            | First database, `postgres` by default. The preinstalled extensions are created there                                                                                               |
| `POSTGRES_MEMORY`        | The resource's memory limit in MB, e.g. `2048`, when the log says that no limit was detected                                                                                       |
| `POSTGRES_WORKLOAD_TYPE` | `mixed` (default), `web`, `oltp` or `dw`                                                                                                                                           |
| `POSTGRES_STORAGE_TYPE`  | `ssd` (default), `hdd` or `san`                                                                                                                                                    |

Set a memory limit on the resource, 512 MB or more: PostgreSQL tunes itself to it. The startup log shows the result (`[AUTO-CONFIG] RAM: …`), and the README explains [the rules](../README.md#auto-config). All variables: [ENVIRONMENT-VARIABLES.md](ENVIRONMENT-VARIABLES.md).

Keep the image's own health check. A plain connection test can succeed against the temporary server that exists during initialization.

## Backups and extensions

Use Coolify's scheduled PostgreSQL backups or [another method](ARCHITECTURE.md#backup-strategy), copy [the pgsodium root key](PGSODIUM-SETUP.md#the-root-key) as well, because no dump contains it, and [restore one](RUNBOOKS.md#backup-verification) before you rely on it.

`vector`, `timescaledb`, `pg_cron` and others exist from the first start; create the rest with `CREATE EXTENSION` ([catalogue](EXTENSIONS.md)).

## TLS

Applications on the same server connect over Docker's private network and need none. For connections from outside, mount a certificate and a key that uid 999 owns, with mode 600 on the key, and turn TLS on as in [OPERATIONS.md](OPERATIONS.md#ssl-certificate-generation). Certificates that Coolify mounts belong to root, and PostgreSQL then fails with `changing ownership of '…/server.key': Operation not permitted`: copy them to a directory owned by uid 999 and mount that one.

## Moving existing data

- **From an aza-pg 18 image:** back up, change `:18` to `:19` and keep the volume. The first start upgrades the data. Read [the major upgrade guide](UPGRADING.md#postgresql-major-version-upgrades) first.
- **From another PostgreSQL image:** create a second resource with a new volume, and move the data with a dump. Delete the old resource only after checking the new one.

  ```bash
  docker exec OLD pg_dumpall -U postgres --roles-only > roles.sql
  docker exec OLD pg_dump -U postgres -d DATABASE > data.sql
  docker exec -i NEW psql -U postgres < roles.sql
  docker exec -i NEW psql -U postgres -v ON_ERROR_STOP=1 -d DATABASE < data.sql
  ```

## When it does not start or connect

- `in 18+, these Docker images are configured to store database data…`, or `OCI runtime exec failed`: the storage path (step 2). The container's log has the cause.
- `Connection refused` from an application: `POSTGRES_BIND_IP` is not `0.0.0.0`, or the two are not on the same Coolify network.
- `Using /proc/meminfo fallback for RAM detection`: no memory limit was found. Set one, or `POSTGRES_MEMORY`.
