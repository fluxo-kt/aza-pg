# Running the Compose stacks in production

`stacks/primary` is PostgreSQL with PgBouncer and exporters, `stacks/replica` a streaming standby for it, `stacks/single` PostgreSQL with one exporter. For a complete VPS setup with Grafana see [DEPLOYMENT.md](DEPLOYMENT.md), for Coolify [COOLIFY.md](COOLIFY.md).

Before you rely on a stack:

- Set every password in `.env` (`openssl rand -base64 32`) and `chmod 600 .env`.
- Set `POSTGRES_IMAGE` to a digest. A tag can move; note the release tag next to it so you know what runs.
- Give PostgreSQL a memory limit that leaves the host room: `POSTGRES_MEMORY_LIMIT` in `.env`. Auto-config tunes to that limit ([how](../README.md#auto-config)).
- Set up [backups](ARCHITECTURE.md#backup-strategy) and [restore one](RUNBOOKS.md#backup-verification).
- Decide [who can reach the ports](#network-access), and turn on [TLS](OPERATIONS.md#ssl-certificate-generation) if connections leave the host.
- Load the [alert rules](../examples/prometheus/alerts.yml).

## Deploy

The primary and replica stacks' exporters join an external Docker network, so that one Prometheus can scrape several stacks. Create it once per host; without it Compose stops with `network monitoring declared as external, but could not be found`.

```bash
docker network create monitoring

cd stacks/primary          # or stacks/single, which needs no monitoring network
cp .env.example .env       # then edit it
docker compose up -d --wait
```

### Replica

The primary must be running with `PG_REPLICATION_PASSWORD` set. In the replica stack's `.env` set `PRIMARY_HOST` and the same `PG_REPLICATION_PASSWORD`, then `docker compose up -d`. The first start copies the primary. The stack joins the primary stack's Docker network (`POSTGRES_NETWORK_NAME`); on another host create a network of that name first, and publish the primary's port on an address the replica reaches.

```bash
docker exec aza-pg-postgres-primary psql -U postgres -c "SELECT client_addr, state, sync_state FROM pg_stat_replication"
docker exec aza-pg-replica-postgres-replica psql -U postgres -c "SELECT status, sender_host FROM pg_stat_wal_receiver"
```

Replication is asynchronous: if the primary is lost, the last moments of writes can be lost with it. To make each commit wait for the standby, run this on the primary (stored in the data directory, so it survives an update of the stack files):

```sql
ALTER SYSTEM SET synchronous_standby_names = 'walreceiver';  -- the name the stack's standby reports
SELECT pg_reload_conf();
```

`pg_stat_replication` then shows `sync`. The price: commits are slower, and with one standby they **hang** whenever it is down.

## Monitoring

Each exporter publishes a port on the host's loopback, and joins the `monitoring` network where noted above.

| Stack   | postgres_exporter | pgbouncer_exporter |
| ------- | ----------------- | ------------------ |
| Primary | 9187              | 9127               |
| Replica | 9188              | -                  |
| Single  | 9189              | -                  |

A Prometheus configuration and alert rules are in [`examples/prometheus/`](../examples/prometheus/prometheus.yml), dashboards in [MONITORING-GRAFANA.md](MONITORING-GRAFANA.md).

## Network access

By default the ports are published on `127.0.0.1` only. In the stacks PostgreSQL itself always listens on the stack's Docker networks, and `POSTGRES_BIND_IP` in `.env` is the host address its port is published on. For a container started on its own with `docker run`, `POSTGRES_BIND_IP` is PostgreSQL's listen address.

To let other hosts in, publish on a private address (or `0.0.0.0`) and restrict the port in the firewall. Docker's published ports bypass UFW's rules, so check from another machine. The stacks' `pg_hba.conf` accepts password logins from every private range (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`); narrow it to your own subnets, and use `hostssl` to require TLS.

## When something does not work

- **PgBouncer rejects logins:** `docker logs aza-pg-pgbouncer-primary`. `PGBOUNCER_AUTH_PASS` must match the password of the `pgbouncer_auth` role, which is set when the database is first created; after changing it in `.env`, change the role too.
- **The replica does not connect:** from it, `pg_isready -h <PRIMARY_HOST>` shows whether the network works. Then compare the password with the primary's `replicator` role, and check its slot in `pg_replication_slots`.
- **Auto-config uses the wrong memory size:** `docker logs <container> | grep AUTO-CONFIG` names the source. `meminfo` means Docker applied no limit: set one, or `POSTGRES_MEMORY=<MB>`.
- **A library is not preloaded:** `SHOW shared_preload_libraries`. The list comes from the image or `POSTGRES_SHARED_PRELOAD_LIBRARIES`; a value in `postgresql.conf` does not apply.

Slow queries, disk space, failover: [RUNBOOKS.md](RUNBOOKS.md). Updates: [UPGRADING.md](UPGRADING.md).

## Image tags

Images are published as `ghcr.io/fluxo-kt/aza-pg`, for linux/amd64 and linux/arm64:

| Tag                                          | Moves                                       |
| -------------------------------------------- | ------------------------------------------- |
| `19.0-202612250140-single-node` (an example) | Never: one release, named by its build time |
| `19.0`, `19.0-single-node`                   | With each release of PostgreSQL 19.0        |
| `19`, `19-single-node`                       | With each release of PostgreSQL 19          |

`single-node` is part of the name only: every stack runs the same image.

### Verification

All published images are:

- **Cryptographically signed** with Cosign (keyless, OIDC-based)
- **Scanned for vulnerabilities**: vulnix checks every package of the image against NVD (an untriaged CVE blocks the release), and Trivy checks the Rust crates and bundled JavaScript (CRITICAL/HIGH blocked). Trivy alone sees no C library in this image, since a Nix image has no OS package database for it to read
- **Multi-platform**: linux/amd64 and linux/arm64
- **Provenance-enabled**: SLSA attestations included
- **SBOM-enabled**: Software Bill of Materials included

**Verify image signature** (cosign 3; cosign 2 reports "no signatures found" unless you add `--new-bundle-format`, because the images are signed in the Sigstore bundle format):

```bash
cosign verify \
  --certificate-identity-regexp="^https://github.com/fluxo-kt/aza-pg/.*$" \
  --certificate-oidc-issuer="https://token.actions.githubusercontent.com" \
  ghcr.io/fluxo-kt/aza-pg:<tag>-single-node
```

**Verify SLSA build provenance attestation:**

```bash
# Using GitHub CLI (recommended)
gh attestation verify oci://ghcr.io/fluxo-kt/aza-pg@sha256:<digest> --repo fluxo-kt/aza-pg --signer-workflow fluxo-kt/aza-pg/.github/workflows/publish.yml

# Using Cosign: the provenance is SLSA v1, so `--type slsaprovenance` (v0.2) matches nothing
cosign verify-attestation \
  --type slsaprovenance1 \
  --certificate-identity-regexp="^https://github.com/fluxo-kt/aza-pg/.*$" \
  --certificate-oidc-issuer="https://token.actions.githubusercontent.com" \
  ghcr.io/fluxo-kt/aza-pg@sha256:<digest>
```

**Verify the per-platform SPDX SBOM attestations:**

```bash
bun scripts/release/verify-sbom.ts --image ghcr.io/fluxo-kt/aza-pg@sha256:<digest>
```
