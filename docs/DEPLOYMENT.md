# VPS deployment

Runs PostgreSQL, PgBouncer, Prometheus and Grafana on one server from `deployments/phase1-single-vps/`, with Coolify or plain Docker Compose. The example sizes fit a Hetzner CPX31 (4 vCPU, 8 GB RAM) on Ubuntu 24.04: PostgreSQL gets 5 GB, 170 connections (the `web` workload) and 2000 pooled clients over 25 server connections.

Other setups: [one database as a Coolify resource](COOLIFY.md), [the Compose stacks](PRODUCTION.md), and [a second server with manual failover](../deployments/phase2-dual-vps/README.md), which starts from a working copy of this one.

The example schedules no backups. Choose [a recovery method](ARCHITECTURE.md#backup-strategy) before storing data you need: [logical dumps](OPERATIONS.md#database-backup), or [pgBackRest](BACKUP-PGBACKREST.md) with `deployments/phase1-single-vps/pgbackrest/pgbackrest.conf.example`.

## Prepare the server

Install Docker with the Compose plugin, and curl. For Coolify, run [its installer](https://coolify.io/docs/get-started/installation) and finish its first-run setup.

Open only ports 22, 80 and 443, and allow SSH by key only. PostgreSQL, PgBouncer, Prometheus and Grafana publish on `127.0.0.1`; keep it that way.

Copy the whole `deployments/phase1-single-vps/` directory to the server, e.g. to `/opt/aza-pg-stack`:

```bash
cd /opt/aza-pg-stack
cp .env.example .env
# Set POSTGRES_PASSWORD, MONITORING_PASSWORD and GRAFANA_ADMIN_PASSWORD: openssl rand -base64 32
```

`POSTGRES_IMAGE` defaults to `ghcr.io/fluxo-kt/aza-pg:19`, which follows new builds. Pin it by digest for production.

## Start with Docker Compose

```bash
sudo ./scripts/setup.sh
```

The script creates the network, starts PostgreSQL, prepares the monitoring login and the PgBouncer credential, starts the rest and waits until Prometheus has scraped every target. It can be rerun: existing passwords and data stay as they are.

## Start with Coolify

1. Create a network named `aza-pg-network` with subnet `172.20.0.0/16` and [IPv6 off](#network). If the UI cannot turn IPv6 off, create it over SSH.
2. Create a Docker Compose resource from `docker-compose.yml`, copy the values of `.env` into its environment variables, and give it the files the compose file mounts: `prometheus/` and `grafana/provisioning/`.
3. Start PostgreSQL alone. Then, over SSH in the directory with the matching `.env`, create the monitoring login and the PgBouncer credential with the real name of the PostgreSQL container:

   ```bash
   sudo ./scripts/setup.sh --credentials-only postgres
   ```

4. Mount the resulting `pgbouncer/lookup.txt` where the compose file expects it, readable only by uid 70, and start the other services.
5. For an application in another Coolify stack, turn on "Connect to Predefined Network" and choose `aza-pg-network`.

In the guides, a command written as `docker exec postgres …` runs in Coolify's Terminal tab of that service without the `docker exec postgres` part. Commands for the host, and any for a stopped service, need SSH.

## Check it

```bash
./scripts/verify.sh         # logins, pooling with 50 clients, extensions, monitoring
./scripts/health-check.sh   # quick look; run it daily from cron
```

Grafana listens on the server's loopback only. Open a tunnel (`ssh -L 3000:127.0.0.1:3000 root@<server>`), go to `http://localhost:3000`, log in as `admin` with `GRAFANA_ADMIN_PASSWORD`, and open **PostgreSQL + PgBouncer Overview**. On first start Grafana needs outbound access to install the Prometheus plugin. In Coolify you can give the service a domain instead.

## Connect applications

```
postgresql://postgres:PASSWORD@pgbouncer:6432/main   # pooled: administrator and monitoring logins only
postgresql://USER:PASSWORD@postgres:5432/main        # direct: any role; also LISTEN/NOTIFY, advisory locks, SQL PREPARE
```

Keep each application's own pool small (about 10), since PgBouncer already pools for all of them.

### Application roles

An application role is safer than the superuser. This example's PgBouncer refuses it, because `aza_pool.credentials` (`deployments/phase1-single-vps/pgbouncer/credentials.psql`) answers for the administrator and monitoring logins only, so connect the role directly and count its connections against `max_connections`. The [primary stack](PRODUCTION.md) pools application roles.

```sql
CREATE USER app_user WITH PASSWORD '…';
GRANT CONNECT ON DATABASE main TO app_user;
GRANT USAGE ON SCHEMA public TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_user;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_user;
-- Tables and sequences created later by the role running this
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO app_user;
```

For a read-only role, grant only `SELECT` on tables and leave out the sequences.

### PgBouncer credential

`pgbouncer/lookup.txt` holds one generated password, which PgBouncer uses to check its clients' passwords in PostgreSQL. Never add clients to it: an entry there bypasses PostgreSQL's password expiry. If an older deployment has `pgbouncer/userlist.txt`, delete that file once logins work without it.

Keep the file across reruns of setup. To replace a lost or leaked password:

1. Let pooled clients finish, and move the old file aside if it exists.
2. Run `sudo ./scripts/setup.sh --credentials-only postgres`. If it is interrupted, run it again before letting clients in.
3. Recreate the PgBouncer container so it mounts the new file.

Setup creates the monitoring login only when it is missing. If it exists, make `MONITORING_PASSWORD` match it.

## Network

The network is IPv4 only because PostgreSQL listens on IPv4: with IPv6 on, PgBouncer can try an unreachable address first and delay new connections. Services in other stacks reach the database over it by name.

```bash
docker network create --driver bridge --ipv6=false --subnet 172.20.0.0/16 aza-pg-network
```

Do not delete a live network to change this. Plan a cutover with every attached service.

## Harden

```bash
sudo ./scripts/harden-security.sh
```

It narrows `pg_hba.conf` to the socket, loopback and `172.20.0.0/16`, restricts the credential files, adds firewall rules (you enable UFW yourself), installs unattended security updates and lists what is left to do by hand. It replaces `pg_hba.conf`, so on a server with a standby add the `replicator` line back.

### TLS

The published ports stay on loopback and the containers share a private network, so TLS matters when PostgreSQL is reachable from elsewhere, e.g. by a standby.

1. Put a certificate and key in `./ssl`, owned by uid 999, the key with mode 600. [`generate-ssl-certs.ts`](OPERATIONS.md#ssl-certificate-generation) makes a self-signed pair.
2. Mount it in the `postgres` service: `./ssl:/etc/postgresql/ssl:ro`, then recreate the container.
3. Turn it on:

   ```bash
   docker exec postgres psql -U postgres \
     -c "ALTER SYSTEM SET ssl_cert_file = '/etc/postgresql/ssl/server.crt'" \
     -c "ALTER SYSTEM SET ssl_key_file = '/etc/postgresql/ssl/server.key'" \
     -c "ALTER SYSTEM SET ssl = on" \
     -c "SELECT pg_reload_conf()"
   ```

Clients then use `sslmode=require` on port 5432. This covers PostgreSQL only: the example's PgBouncer accepts no TLS from clients.

## Day-to-day work

Failover, slow queries, a full disk, a suspected break-in and updates: [RUNBOOKS.md](RUNBOOKS.md).
