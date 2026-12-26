# Two servers: a standby with manual failover

A second copy of [the VPS deployment](../../docs/DEPLOYMENT.md) follows the first one by streaming replication. Clients connect to a virtual IP that Keepalived puts on whichever server is a writable primary. Promotion is always manual. Whether a standby is worth its cost: [recovery design](../../docs/ARCHITECTURE.md#backup-strategy).

```
primary 10.0.0.2          replica 10.0.0.3
PostgreSQL (read-write)   PostgreSQL (standby, read-only)
PgBouncer, monitoring     PgBouncer, monitoring
Keepalived                Keepalived
        └── virtual IP 10.0.0.100 ──┘   always on the writable primary, or on neither
```

You need both servers on one private network (here `10.0.0.0/24`), and the VPS deployment working on the primary. In Coolify, run the SQL in the service's Terminal tab; everything else below runs on the hosts over SSH.

## 1. Let the replica reach the primary

In the primary's `docker-compose.yml`, publish PostgreSQL on the private address, then run `docker compose up -d postgres`:

```yaml
postgres:
  ports:
    - "10.0.0.2:5432:5432"
```

Create the replication login, admit it from both servers, and keep some WAL so that a replica that was briefly away can catch up. The copy inherits `pg_hba.conf`, so after a failover the old primary can follow the new one:

```bash
docker exec -i postgres psql -U postgres <<'SQL'
CREATE USER replicator WITH REPLICATION PASSWORD 'REPLICATION_PASSWORD';
ALTER SYSTEM SET wal_keep_size = '1GB';
SQL
docker exec postgres bash -c 'printf "host replication replicator %s/32 scram-sha-256\n" 10.0.0.2 10.0.0.3 >> "$PGDATA/pg_hba.conf"'
docker exec postgres psql -U postgres -c "SELECT pg_reload_conf()"
```

The image already sets the other replication settings. Never lower `wal_level`: with a logical slot present PostgreSQL refuses to start.

## 2. Copy the primary

On the replica, create [the Docker network](../../docs/DEPLOYMENT.md#network) and put a copy (`cp -a`, `rsync -a`) of the primary's deployment directory, `.env` and `pgbouncer/lookup.txt` included, in `/opt/aza-pg-stack`. Publish PostgreSQL on `10.0.0.3`, and add `POSTGRES_ROLE=replica` to `.env`, or the health check treats the standby as broken and PgBouncer never starts. Before the first start, copy the primary into the volume that directory's Compose file will mount. It must be empty; if one exists with data, keep it and use another name.

```bash
# Use the image the primary runs. -R writes standby.signal and primary_conninfo
docker run --rm \
  -v aza-pg-stack_postgres_data:/var/lib/postgresql \
  -e PGHOST=10.0.0.2 -e PGUSER=replicator -e PGPASSWORD='REPLICATION_PASSWORD' \
  ghcr.io/fluxo-kt/aza-pg:19 \
  bash -c 'pg_basebackup -D "$PGDATA" -R -v -P'

docker compose up -d
docker exec postgres psql -U postgres -c "SELECT status, sender_host FROM pg_stat_wal_receiver"   # streaming
```

If it does not stream, `docker logs postgres` on the replica says why, and `pg_stat_replication` on the primary shows whether it ever connected.

## 3. Virtual IP

Keepalived runs on each host, not in a container: its check runs `docker exec` against `postgres`, and moving an address needs the host's network.

```bash
apt update && apt install -y keepalived
cp keepalived/primary.conf /etc/keepalived/keepalived.conf   # on the replica: keepalived/replica.conf
# Set auth_pass (the same on both), the network interface and the virtual IP
systemctl enable --now keepalived
ip addr show eth0 | grep 10.0.0.100                          # on the primary only
```

- While the primary is down and the standby is not promoted, neither server has the address. Clients then fail to connect instead of reaching a read-only server.
- Both start as `BACKUP` with `nopreempt`, so an old primary that returns does not take the address back. It can still accept writes on its own address: rebuild it as a replica before its PostgreSQL starts again.
- If the address does not follow a promotion, read `journalctl -u keepalived` and check that `virtual_router_id` and `auth_pass` match on both.

## 4. Practise the failover

On a pair you can throw away: stopping Keepalived on the primary must not move the address to the standby. Then run [the failover](../../docs/RUNBOOKS.md#failover) once and [rebuild the old primary](../../docs/RUNBOOKS.md#rebuild-the-old-primary-as-a-replica).

## Monitoring

To watch both servers from one Prometheus, publish the exporters (9187, 9127) on the private addresses too, and add those targets to `prometheus/prometheus.yml`.
