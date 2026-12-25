# pgsodium & Vault Setup Guide

pgsodium and supabase_vault are preloaded by default and work without configuration. This guide covers where their root key lives, how to supply your own, and how to move a database off the key older images published.

## The Root Key

pgsodium derives every key it uses (Vault secrets, `derive_key`, Transparent Column Encryption) from one 32-byte root key. The server reads it at every start; it never appears in SQL.

| Situation                          | Root key                                                                                     |
| ---------------------------------- | -------------------------------------------------------------------------------------------- |
| New data directory (default)       | Random, created at the first start in `$PGDATA/pgsodium_root.key` (mode 600, owner postgres) |
| `PGSODIUM_KEY_FILE` is set         | That file: 64 hex characters, readable by postgres; nothing is created in the data directory |
| Your own `pgsodium_getkey` mounted | Whatever it prints; the image creates, checks and warns about nothing                        |
| Data directory from an older image | The key older images published, written to `$PGDATA/pgsodium_root.key`; every start warns    |

A new data directory records which of the first three it was created with (`$PGDATA/pgsodium_key_source`). If that source is gone at a later start — the key file deleted, `PGSODIUM_KEY_FILE` unset, your getkey no longer mounted — or `PGSODIUM_KEY_FILE` holds a key other than the one the data directory already uses, the container stops and names it, instead of starting with another key under which existing encrypted data is unreadable.

**What carries the key:** file-level copies of the data directory do — volume backups, `pg_basebackup` (so replicas decrypt what the primary encrypted) and pgBackRest backups. `pg_dump` output does not: restoring a dump into a new container gives it a new key, and values encrypted under the old one cannot be decrypted. Keep a copy of the key file, and start the new server with `PGSODIUM_KEY_FILE` pointing at that copy before restoring the dump (a new data directory cannot be seeded with the file, because initdb needs it empty). Never commit a key file to version control.

**A wrong `PGSODIUM_KEY_FILE`** (unreadable, or not 64 hex characters) stops the container with `ERROR: PGSODIUM_KEY_FILE=<path> must be readable by postgres and hold 64 hex characters`.

## Supplying Your Own Key

```bash
head -c 32 /dev/urandom | od -An -v -tx1 | tr -d ' \n' > pgsodium.key   # or: openssl rand -hex 32
chmod 644 pgsodium.key   # postgres in the container must read it

docker run -d \
  -e POSTGRES_PASSWORD=secure_password \
  -e PGSODIUM_KEY_FILE=/run/secrets/pgsodium.key \
  -v "$PWD/pgsodium.key:/run/secrets/pgsodium.key:ro" \
  ghcr.io/fluxo-kt/aza-pg:19
```

In Coolify, create the key file on the host, add it as a bind mount, and set `PGSODIUM_KEY_FILE` to its destination path.

For an existing database the file must hold the key it already uses; another key stops the container (`PGSODIUM_KEY_FILE=… holds a different key than this data directory uses`), because data encrypted under the old one would be unreadable. Copy the key out of the data directory, even from a stopped container: `docker cp <container>:/var/lib/postgresql/19/docker/pgsodium_root.key pgsodium.key`. From the first start with the file, the data directory records `PGSODIUM_KEY_FILE` as its key source, so the copy inside it may be deleted. To move to a new key, follow the rotation steps below first. A data directory from an image older than per-database keys whose key came from your own mounted `pgsodium_getkey` has no record of that: keep the script mounted and record the switch first, `docker exec -u postgres <container> sh -c 'echo PGSODIUM_KEY_FILE > "$PGDATA/pgsodium_key_source"'`.

To fetch the key from a secret manager instead of a file, mount your own executable at `/usr/share/postgresql/19/extension/pgsodium_getkey`; it must print the 64 hex characters on stdout and exit 0. Examples: [pgsodium getkey scripts](https://github.com/michelp/pgsodium/tree/main/getkey_scripts). A failing script stops the server.

## Rotating the Published Key

A data directory created by an image that shipped a fixed key keeps using that key, because anything it encrypted needs it. The key is public, so anyone with a copy of your data can decrypt those values. The container log says so at every start:

```
[POSTGRES] [AUTO-CONFIG] WARNING: pgsodium uses the key older aza-pg images published (...pgsodium_root.key); ...
```

1. **List what is encrypted.** Vault secrets: `SELECT name FROM vault.secrets;`. Your own pgsodium use: columns with `SECURITY LABEL FOR pgsodium`, and values you encrypted with `derive_key` or server-key functions.
2. **If nothing is encrypted:** write a new key and restart:
   `docker exec -u postgres <container> sh -c 'head -c 32 /dev/urandom | od -An -v -tx1 | tr -d " \n" > "$PGDATA/pgsodium_root.key"'`
3. **Otherwise,** while the old key is still active, read the plaintext out (for Vault: `SELECT name, description, decrypted_secret FROM vault.decrypted_secrets;`), write the new key as in step 2, restart, and store the values again (`vault.update_secret` or `vault.create_secret`; re-insert TCE columns). Do this in a maintenance window: the plaintext exists outside the database until you finish.

## Why Both Extensions Are Preloaded

Both pgsodium and supabase_vault load the root key in their `_PG_init()`, which runs only for preloaded libraries; without the preload, `vault.create_secret()` fails with `no server secret key defined`. `POSTGRES_SHARED_PRELOAD_LIBRARIES` replaces the default list, so an override must keep both (and the order: pgsodium before supabase_vault).

## Optional: pgsodium Key Table Row

`ENABLE_PGSODIUM_INIT=true` makes first start also create the `pgsodium_root` row in `pgsodium.key` (`docker-entrypoint-initdb.d/03-pgsodium-init.sh`). Vault does not need it.

## Using them

```sql
SELECT vault.create_secret('value', 'api_key', 'What it is for');
SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'api_key';
```

Everything else is upstream's: [Vault](https://supabase.com/docs/guides/database/vault), [pgsodium](https://github.com/michelp/pgsodium), [Transparent Column Encryption](https://michelp.github.io/pgsodium/TCE.html).

## Troubleshooting

| Error                                                                          | Cause                                         | Solution                                               |
| ------------------------------------------------------------------------------ | --------------------------------------------- | ------------------------------------------------------ |
| `no server secret key defined`                                                 | pgsodium or supabase_vault not preloaded      | Keep both in `POSTGRES_SHARED_PRELOAD_LIBRARIES`       |
| `ERROR: PGSODIUM_KEY_FILE=... must be readable ...`                            | Wrong path, permissions or content            | Fix the file: 64 hex characters, readable by postgres  |
| `pgsodium_getkey: ... must hold 64 hex characters`                             | Key file corrupted                            | Restore the key file from your backup                  |
| `...pgsodium_root.key is missing, but this data directory was created with it` | Key file deleted                              | Restore it from your backup                            |
| `this data directory was created with PGSODIUM_KEY_FILE, which is not set now` | Variable removed                              | Set it to the same key file                            |
| `PGSODIUM_KEY_FILE=... holds a different key than this data directory uses`    | Another key set on an existing database       | Put the database's own key in the file, or unset it    |
| `...created with your own pgsodium_getkey, which is not mounted now`           | Mount removed                                 | Mount the same script again                            |
| `crypto_kdf_derive_from_key: context must be 8 bytes`                          | Wrong context parameter                       | Use exactly 8-byte context (e.g., `'pgsodium'::bytea`) |
| No `pgsodium_root` row in `pgsodium.key`                                       | `ENABLE_PGSODIUM_INIT` was off at first start | `SELECT pgsodium.create_key(name := 'pgsodium_root');` |
