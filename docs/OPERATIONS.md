# Operator tools

Four scripts in `scripts/tools/`, run from a checkout of this repository with [Bun](https://bun.sh). What to do in an incident is in [RUNBOOKS.md](RUNBOOKS.md).

The backup and restore scripts connect over the network with the usual PostgreSQL variables (`PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, or `~/.pgpass`). They need `pg_dump` and `psql` of major version 19 or newer, because `pg_dump` refuses a server newer than itself, and `gzip`.

## Database backup

```bash
# The stacks publish PostgreSQL on 127.0.0.1:5432
export PGHOST=127.0.0.1 PGUSER=postgres PGPASSWORD=…
bun scripts/tools/backup-postgres.ts mydb                 # backup_mydb_<UTC time>.sql.gz
bun scripts/tools/backup-postgres.ts mydb mydb.sql.gz     # a file you name; never overwritten

# Every night from cron
0 2 * * * cd /opt/aza-pg && bun scripts/tools/backup-postgres.ts mydb /backups/mydb_$(date +\%Y\%m\%d).sql.gz
```

The file is plain SQL: the server's roles with their password hashes (a restore creates only the missing ones), then the database with owners and grants. Protect it like the database itself.

**It does not contain the pgsodium root key** (`$PGDATA/pgsodium_root.key`, or your `PGSODIUM_KEY_FILE`). Keep a separate copy, or Vault secrets and pgsodium-encrypted values cannot be decrypted after a restore: [PGSODIUM-SETUP.md](PGSODIUM-SETUP.md#the-root-key).

Dumps of a large database are slow to make and slower to restore, and lose every write since the last one. [pgBackRest](BACKUP-PGBACKREST.md) copies the files and archives WAL instead. How often to back up and how long to keep copies: [recovery design](ARCHITECTURE.md#backup-strategy).

## Database restore

```bash
# Try it in a new database first
psql -c "CREATE DATABASE restore_test"
bun scripts/tools/restore-postgres.ts mydb.sql.gz restore_test
```

- It replaces every object the backup holds with the backup's version, and leaves other objects alone.
- It runs as one transaction: a failed restore changes nothing.
- It asks before it starts, but takes no backup of the target. Make one first.
- The target database must exist. On a new server, start it with `PGSODIUM_KEY_FILE` pointing at your copy of the root key before restoring.

Then [check that the application can use the result](RUNBOOKS.md#backup-verification).

## Replica promotion

```bash
bun scripts/tools/promote-replica.ts                      # the replica stack's standby
bun scripts/tools/promote-replica.ts -c my-replica -y     # another container, no question asked
```

**Stop the old primary first, and make sure it cannot come back as a writer.** Two servers accepting writes diverge, and one side's writes are lost. The script refuses while the standby still streams from its primary (`--force` skips that check), but a primary that is only cut off by the network looks the same as a dead one.

Promotion cannot be undone: the old primary can only return [as a new replica](RUNBOOKS.md#rebuild-the-old-primary-as-a-replica). Replication slots of the old primary do not exist on the new one. A replica that followed the promoted server keeps following it; one that followed the old primary must be pointed at the new one (`primary_conninfo`). The whole procedure with its checks: [Failover](RUNBOOKS.md#failover).

If `pg_ctl` reports `server did not promote in time`, promotion is still running: watch `docker logs <container>` and run the script again. `not a running standby (unreadable)` means the container is stopped or the name is wrong.

## SSL certificate generation

The script makes a self-signed certificate, which encrypts traffic but lets clients check the server's identity only if they are given `ca.crt`. For production use one from a CA your clients trust.

```bash
# 1. Create server.key, server.crt and ca.crt, valid 365 days
POSTGRES_HOSTNAME=db.example.com bun scripts/tools/generate-ssl-certs.ts stacks/primary/certs 365

# 2. PostgreSQL refuses a key it does not own or that others can read; in the container it runs as uid 999
sudo chown 999:999 stacks/primary/certs/server.key stacks/primary/certs/server.crt

# 3. Under the postgres service's volumes in stacks/primary/compose.yml add
#      - ./certs:/etc/postgresql/certs:ro
#    and recreate the container
cd stacks/primary && docker compose up -d

# 4. Turn TLS on. ALTER SYSTEM is stored in the data directory, so it survives an update of the stack files.
#    One -c per statement: ALTER SYSTEM cannot run inside a transaction.
docker exec aza-pg-postgres-primary psql -U postgres \
  -c "ALTER SYSTEM SET ssl_cert_file = '/etc/postgresql/certs/server.crt'" \
  -c "ALTER SYSTEM SET ssl_key_file = '/etc/postgresql/certs/server.key'" \
  -c "ALTER SYSTEM SET ssl = on" \
  -c "SELECT pg_reload_conf()"

# 5. Check it
psql "host=localhost user=postgres sslmode=require" -c "SELECT ssl, version FROM pg_stat_ssl WHERE pid = pg_backend_pid()"
```

- **Refuse unencrypted connections:** change `host` to `hostssl` in `stacks/primary/configs/pg_hba.conf` and reload. PgBouncer already prefers TLS to the server (`PGBOUNCER_SERVER_SSLMODE`); the postgres exporter needs `sslmode=require` in its `DATA_SOURCE_NAME`.
- **Renew:** replace the files, repeat step 2 and run `SELECT pg_reload_conf()`. No restart is needed. `openssl x509 -in server.crt -noout -enddate` shows when a certificate ends.
- **Check the server's identity:** clients use `sslmode=verify-full` with `sslrootcert=ca.crt`, or a CA they already trust.
- **Client certificates** need your own CA: set `ssl_ca_file` with `ALTER SYSTEM` and `clientcert=verify-full` in `pg_hba.conf` ([PostgreSQL docs](https://www.postgresql.org/docs/current/ssl-tcp.html)).
