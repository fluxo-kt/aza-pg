# Build from Source

Complete guide to building aza-pg PostgreSQL images locally and in CI/CD.

## Quick Start

```bash
# Default: Single-platform with intelligent caching
bun run build

# Verify build
docker run --rm aza-pg:pg19 psql --version
docker run --rm aza-pg:pg19 postgres --version
```

## Build Methods

### Local Builds

`bun run build` (`scripts/nix/build-image.ts`) builds the image for this machine's architecture and loads it into Docker as `aza-pg:pg<major>`; `--tag <ref>` retags it. `--push <ref>` (publish.yml, native Nix only) pushes it to the registry with OCI media types and zstd layers instead (Docker Engine 23+ pulls them), then prints the digest: the release index carries annotations, which a Docker manifest list cannot. It refuses a push whose registry copy holds a layer that is not zstd or is raw tar under a compressed media type (reason in the script).

**How it works:**

- Runs `nix build` on `flake.nix`: natively on Linux with Nix installed, otherwise in a `nixos/nix` container (`scripts/nix/nix.ts`) whose store persists in the `aza-pg-nix-<arch>-<nix version>` volume (a Nix bump starts a fresh one), so only changed packages rebuild; each build then deletes every store path that neither the current image's build nor the flake's inputs need
- Streams the image straight into `docker load` (no tarball on disk) and removes dangling aza-pg images, such as the tag's previous build
- Builds for the host architecture only: an amd64 image comes from an amd64 host, as in CI

**Requirements:** Docker; nothing else on macOS or a Linux host without Nix.

### CI/CD Builds

GitHub Actions workflows handle automated builds:

#### CI (ci.yml)

Runs `bun run validate:all`, builds an amd64 image, then runs one job per routine suite group (`bun scripts/test-all.ts --group <group>`) and the upstream test suites of the extensions we patch (`upstream-tests` in `flake.nix`). PRs from `dev` run workflow lint only because the push to `dev` runs the full lane.

#### Waiting for hosted checks

From the checkout, identify the full SHA, branch and applicable workflow triggers. A green run cannot cover a sibling that has yet to register. A check seen on another branch need not apply here. For a release, distinguish the two push runs by branch even though they share a SHA.

For a matching PR head on GitHub.com, use [`gh event listen`](https://cli.github.com/manual/gh_event_listen) with `--resource <PR-URL> --event com.github.pull_request.check_suite.status.changed.v1 --follow`. Reconcile outstanding checks on attachment and reconnect because missed events are lost. Use each matching suite's conclusion once. Fetch only missing facts. One suite cannot settle the others.

When the stream cannot cover a required run, keep discovery and backoff in one quiet local process. Discover by `gh run list --commit <full-sha>` without an event filter so dynamic CodeQL runs remain visible. Retain each matching ID. Stop discovery once the expected set is accounted for. Bound missing registrations and report the missing trigger. Read only pending IDs with `gh run view <id> --json status,conclusion`. Fetch job details on failure.

Prefer a completion notification. Otherwise block for the longest supported wait. Resume the same handle after interruption or a forced yield. Each shell invocation in an agent loop is visible. Return actionable failures promptly. Accept success only when every required result is complete and successful. A watcher exit or API error leaves outstanding checks unverified.

#### Production Releases (publish.yml)

Runs after a successful `CI` push run on `release` (`workflow_run`). CI supplies static validation for that SHA. Publication tests and scans the new candidate by digest:

- A Nix build per platform on native runners, and an SBOM of each image's exact closure (sbomnix)
- GitHub build-provenance attestation
- Pushes to `ghcr.io/fluxo-kt/aza-pg`
- Tagged with version and convenience tags

`publish.yml` is part of the release contract: current releases are automatic after the build, test, scan, manifest, signature, SBOM, attestation, GitHub Release, and public-artifact gates pass. Do not add a GitHub Environment approval gate without explicitly approving that release-contract change.

Because `workflow_run` uses workflow definitions from the default branch, release-process edits must be present on `dev` (the default branch) before relying on them for production publishing.

**Version Format:** `MM.mm-TS-TYPE`

- `MM` = PostgreSQL major (19)
- `mm` = PostgreSQL minor (0)
- `TS` = release timestamp YYYYMMDDHHmm (UTC), taken from the newest `## [v…]` heading in the release commit's CHANGELOG.md
- `TYPE` = image type (single-node)

**Example:** `19.0-202612250140-single-node`

**Convenience Tags:**

- `19.0-single-node`
- `19-single-node`
- `19.0`
- `19`

#### Automated GitHub Releases

The `release` job ends by pushing the tag `v<pg>-<timestamp>` (no image-type suffix, e.g. `v19.0-202612250140`) and creating the GitHub release. `scripts/generate-release-notes.ts` writes its notes from the newest CHANGELOG section, the extension manifest and the published image. Preview them with `bun scripts/generate-release-notes.ts sha256:<published index digest> notes.md`.

Image Details compares each platform's layers and compressed size with the preceding dated release, and the amd64 unpacked size (`du` in a container) with the byte count the previous notes recorded. A measurement that fails is reported as unavailable, never as zero, and does not stop the release.

## CI/CD Build Design

**1. Security Scanning**

- vulnix (`scripts/security/vulnix-gate.ts`, build job, before the push) checks every store path of the image against NVD; `scripts/security/vulnix-whitelist.toml` lists the hits that do not affect the image, each with its evidence. It is the only scan of the C libraries: Trivy finds no OS package database in a Nix image

- SARIF upload runs only when the file exists (`hashFiles()` check), so a scan that wrote no SARIF does not fail the upload step
- The Trivy vulnerability DB is cached between runs (`actions/cache`, `.trivy-cache`)

**2. Native ARM64 Runners with Parallel Builds**

Each platform builds on its own native runner in parallel; no QEMU emulation.

**publish.yml jobs:**

1. **prep** - Refuses a commit whose CHANGELOG heading or tag cannot be released, and sweeps leftover testing images
2. **build** - Matrix builds on native runners (amd64 + arm64 in parallel), pushed by digest
3. **merge** - Multi-platform index with its annotations, under the `testing-<sha>` tag
4. **test** and **scan** - Both start after merge and use its digest. Tests run every suite group on amd64, and `extensions` and `features` (which holds the upgrade tests) on arm64. Trivy gates both platform images on native runners. Dockle checks the amd64 image.
5. **release** - Waits for every test and scan, copies the tested index to the production tags, signs and attests it, verifies it logged out as an operator would, then creates the GitHub release
6. **cleanup** - Sweeps the dedicated testing package after the run. The same serialized workflow sweeps leftovers in `prep`, before creating its candidate. A cancelled run can leave artifacts until the next publish reaches it.

`scripts/release/publish-image.ts` holds every registry step. Rehearse `merge` and `promote` with `RELEASE_REGISTRY=localhost:<port>` pointing at a disposable `registry:2` container.

**Key implementation:**

- **Push by digest:** each platform image is pushed under a run-scoped tag and recorded by its registry digest
- **Store cache:** `.github/actions/setup-nix` restores and saves the [Nix store per OS and architecture](#image-build-cache)
- **Named runners:** workflows name an image (`ubuntu-26.04`, `ubuntu-24.04-arm`), never `ubuntu-latest`, so a runner upgrade is a commit that CI tests

### Image build cache

CI looks up the test-image archive by its exact image-input key. A hit bypasses Nix on the build runner. On a miss, `setup-nix` can still restore an older store for that platform. Nix reuses matching derivations and builds the missing ones.

Before interpreting a CI timing difference, compare the runner platform, step durations, restored keys and Nix build plans. A finished-image miss explains why the builder ran. The derivation plan shows what it had to build. Attribute rebuild cost to an input only after comparing plans that isolate that input.

To see whether there is room for another cache generation, read the repository cache API after the job finishes (`gh api repos/fluxo-kt/aza-pg/actions/cache/usage`).

## OCI Annotations for Multi-Arch Manifests

GitHub Container Registry shows a package's description, licence and source link from the **OCI annotations of the image index**, not from the platform images. The `merge` job sets them once (`indexAnnotations` in `scripts/release/publish-image.ts`). Promotion copies that index unchanged, so an equal digest proves every production tag carries the same platforms and annotations.

```bash
docker buildx imagetools inspect ghcr.io/fluxo-kt/aza-pg:19-single-node --raw | jq '.annotations'
```

### Applied Annotations

Standard OCI annotations applied to all published images:

| Annotation                               | Purpose             | Format/Example                                                                       |
| ---------------------------------------- | ------------------- | ------------------------------------------------------------------------------------ |
| `org.opencontainers.image.title`         | Display name        | `aza-pg Single-Node PostgreSQL`                                                      |
| `org.opencontainers.image.description`   | Package description | `PostgreSQL {version} with {count} extensions...`                                    |
| `org.opencontainers.image.vendor`        | Organization        | `fluxo-kt` (image labels only; the index carries `org.opencontainers.image.authors`) |
| `org.opencontainers.image.version`       | Full version tag    | `{major}.{minor}-{timestamp}-{type}`                                                 |
| `org.opencontainers.image.created`       | Build timestamp     | RFC 3339 (`2025-11-14T23:30:00Z`)                                                    |
| `org.opencontainers.image.revision`      | Git commit SHA      | `{sha}`                                                                              |
| `org.opencontainers.image.source`        | Repository URL      | `https://github.com/fluxo-kt/aza-pg`                                                 |
| `org.opencontainers.image.url`           | Homepage URL        | `https://github.com/fluxo-kt/aza-pg`                                                 |
| `org.opencontainers.image.documentation` | Docs URL            | `https://github.com/fluxo-kt/aza-pg/blob/main/README.md`                             |
| `org.opencontainers.image.licenses`      | License             | `LicenseRef-MITNC-1.1`                                                               |

Image config labels (what `docker inspect` shows) come from `nix/image.nix`. They carry every standard key above, plus `io.fluxo-kt.aza-pg.postgresql.version`. Two differ from the annotations: `version` is the PostgreSQL version (`18.6`), because the release tag is chosen after the image is built, and `title`/`description` are worded without the extension count. The index annotations add two custom keys:

| Annotation                              | Purpose                 | Format/Source                                     |
| --------------------------------------- | ----------------------- | ------------------------------------------------- |
| `io.fluxo-kt.aza-pg.postgresql.version` | PostgreSQL version      | `MANIFEST_METADATA.pgVersion` (`{major}.{minor}`) |
| `io.fluxo-kt.aza-pg.catalog.enabled`    | Enabled extension count | From manifest (count where `enabled != false`)    |
| `io.fluxo-kt.aza-pg.catalog.total`      | Total extension count   | From manifest (total entries)                     |

## Build Architecture

### Nix Build

`flake.nix` defines the image; `nix/extensions.nix` and `nix/image.nix` hold the details:

- **server** - nixpkgs' PostgreSQL with JIT (LLVM linked statically into `llvmjit.so`, so only the host's code generator ships) and without features no container uses; the reason for each option sits beside it
- **extensions** - every enabled manifest entry built from its pinned commit, with a nixpkgs recipe where the entry names one (`nix.package`), else from `build.type`
- **image** - `dockerTools.streamLayeredImage` over the server, the extensions, the entrypoint scripts and configs, and the few tools the scripts call. Nothing else reaches it: no package manager, compiler or Bun

### Supply Chain Security

**Pinning:**

- Source-built extensions name a git tag (or ref) in `scripts/extensions/manifest-data.ts`; `bun run generate` resolves it to a commit SHA in `docker/postgres/extensions.manifest.json`, and the build fetches that commit
- `flake.lock` pins nixpkgs, and with it the server, glibc and every library, to one commit

A tag can be moved to other code; a commit cannot. Each release also carries an SBOM of the image's exact Nix closure (sbomnix) and a signed build provenance ([how to check them](PRODUCTION.md#verification)).

## Testing & Validation

Run the test suites:

```bash
# Full: build image, validate:all, every routine suite group
bun run test:all

# Fast mode (validation only, skips Docker build and functional tests)
bun run validate

# Docker suites only, against an existing image
bun scripts/test-all.ts [--group G[,G…]] [--image REF] [--shuffle[=SEED]]
```

`bun run validate:all` adds shellcheck, yamllint and the workflow checks, as CI does. `bun run validate:fix` repairs formatting. A release needs exit code `0` and a final summary with `Failed: 0`. The suite groups and how to write a test: [TESTING.md](TESTING.md).

## Troubleshooting

### Build Failures

**`nix build failed`:** the log above it names the derivation that failed and its build output. A patch that no longer applies, a pgrx release Nix lacks, or a `pgVersion` that differs from nixpkgs' server each fail with a message saying what to change ([VERSION-MANAGEMENT.md](VERSION-MANAGEMENT.md)).

**Out of disk space during build:**

**Solution:** collect Nix store garbage (paths no build roots keep), then reclaim aza-pg Docker leftovers:

```bash
bun scripts/nix/nix.ts store gc
bun run cleanup
```

**SHA verification failed:**

```
fatal: reference is not a tree: <commit>
```

**Solution:** The commit resolved from the entry's tag may be gone (tag moved or history rewritten). Compare with upstream:

```bash
git ls-remote https://github.com/OWNER/REPO.git 'refs/tags/TAG' 'refs/tags/TAG^{}'
```

Fix the tag in `scripts/extensions/manifest-data.ts`, then `bun run generate` to re-resolve the commit.

### CI Workflow Failure Diagnostics

**Test failures:** each `Test <group>` job prints every failed suite's full output (a suite that cannot start PostgreSQL includes the container's last log lines). The job log is the only record: `test-all` removes every container a suite started before it exits, so no step after it could collect their logs.

**Scan failures:** the scan step prints the findings table, and the Security tab shows the uploaded report.

## Script Reference

Build, test and operational scripts are Bun TypeScript under `scripts/`.

### Shared Utilities

New scripts import these instead of writing their own:

- `scripts/utils/docker.ts`: `checkCommand(cmd)`, `checkDockerDaemon()`, `isDockerDaemonRunning()`, `waitForPostgres({ container, timeout })` (or `{ host, port, user, timeout }`; throws on timeout), `generateUniqueContainerName(prefix)`, `dockerCleanup(container)`
- `scripts/utils/logger.ts`: `info()`, `success()`, `warning()`, `error()`, `section()`

```typescript
import { checkDockerDaemon, waitForPostgres } from "../utils/docker";
import { info } from "../utils/logger";

await checkDockerDaemon();
await waitForPostgres({ container, timeout: 60 });
info("PostgreSQL is ready");
```

### Contributing Scripts

- Use the shared utilities above and Bun APIs (AGENTS.md "Development Standards"); import without file extensions.
- Remove containers in `finally`, never in a `process.on("exit")` handler: an exit handler cannot wait for async work.
- Describe usage and the reason for each non-obvious choice in the file's header comment.
