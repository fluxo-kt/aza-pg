# Documentation Index

Quick navigation for aza-pg documentation.

## Core

| Document                                             | Description                           |
| ---------------------------------------------------- | ------------------------------------- |
| [ARCHITECTURE.md](ARCHITECTURE.md)                   | System design, component overview     |
| [EXTENSIONS.md](EXTENSIONS.md)                       | Extension catalog, categories, counts |
| [ENVIRONMENT-VARIABLES.md](ENVIRONMENT-VARIABLES.md) | All env vars for configuration        |

## Development

| Document                                       | Description                          |
| ---------------------------------------------- | ------------------------------------ |
| [BUILD.md](BUILD.md)                           | Building images, CI/CD workflows     |
| [TESTING.md](TESTING.md)                       | Test patterns, session isolation     |
| [TOOLING.md](TOOLING.md)                       | Tech decisions, Bun-first approach   |
| [VERSION-MANAGEMENT.md](VERSION-MANAGEMENT.md) | Version procedures, manifest updates |
| [CHANGELOG-RULES.md](CHANGELOG-RULES.md)       | What goes in CHANGELOG.md, and where |

## Deployment

| Document                       | Description                                        |
| ------------------------------ | -------------------------------------------------- |
| [PRODUCTION.md](PRODUCTION.md) | Running the Compose stacks, image tags, signatures |
| [COOLIFY.md](COOLIFY.md)       | One database as a Coolify resource                 |
| [DEPLOYMENT.md](DEPLOYMENT.md) | Database, pooler and monitoring on one VPS         |

## Operations

| Document                                       | Description                                        |
| ---------------------------------------------- | -------------------------------------------------- |
| [OPERATIONS.md](OPERATIONS.md)                 | Backup, restore, promotion and certificate scripts |
| [RUNBOOKS.md](RUNBOOKS.md)                     | Failover, slow queries, full disk, break-in        |
| [PGSODIUM-SETUP.md](PGSODIUM-SETUP.md)         | pgsodium root key: where it lives, backing it up   |
| [BACKUP-PGBACKREST.md](BACKUP-PGBACKREST.md)   | pgBackRest backup configuration                    |
| [MONITORING-GRAFANA.md](MONITORING-GRAFANA.md) | Grafana dashboards, metrics                        |
| [UPGRADING.md](UPGRADING.md)                   | Upgrade procedures, migration                      |

## Extension-Specific

| Document                                 | Description                                                 |
| ---------------------------------------- | ----------------------------------------------------------- |
| [PGFLOW.md](PGFLOW.md)                   | pgflow workflow orchestration, Supabase compatibility layer |
| [TIMESCALEDB-TSL.md](TIMESCALEDB-TSL.md) | TimescaleDB TSL license features                            |

## Generated

| Document                                               | Description                        |
| ------------------------------------------------------ | ---------------------------------- |
| [.generated/docs-data.json](.generated/docs-data.json) | Live counts (extensions, preloads) |

---

**Entry point**: Start with [ARCHITECTURE.md](ARCHITECTURE.md) for system overview.

**AI agents**: See [AGENTS.md](../AGENTS.md) for development context.
