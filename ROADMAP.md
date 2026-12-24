# Roadmap

Known defects and missing work, most severe first. Each entry says why it matters and what fixing it takes. **Needs a decision** marks an entry that waits on a maintainer choice, not on effort. Remove an entry in the commit that fixes it. Only work outside the current task belongs here: work a task needs or uncovers (an `/update` round's bumps, migrations, tests) is finished in that task, never parked here.

## High

### Bound Mac build memory

- [ ] **Bound the `/nix/var/nix/builds` tmpfs in `scripts/nix/nix.ts`'s Mac container.** It has no `size=` and the container no `--memory`, so one build may hold half the Docker VM's memory (16 GB of OrbStack's 32 GB on the owner's Mac) in RAM, on a Mac whose memory pressure caused a watchdog panic on 2026-12-02. tmpfs pages are charged to the container's cgroup (1 GB written raised `memory.current` by 1 GB of `shmem`, measured in a `nixos/nix` 2.35 container, 2026-12-02), so a `size=` alone, set without `--memory`, bounds RAM, while a `--memory` cap below the largest build plus its compilers would OOM-kill the build instead of failing with ENOSPC; a cap must be compilers plus the tmpfs size. CI is unaffected (native Nix).

### PostgreSQL 19 compatibility

Keep 18 supported. Move the manifest to 19 as the [PostgreSQL 19 compatibility section](docs/VERSION-MANAGEMENT.md#postgresql-19-compatibility) prescribes; its choices are settled except the first task below. The change is saved on the maintainer's machine as `.git/pg19-candidate.patch`, which applies to d4ed0858.

- Upgrade a cluster that skipped the last 18 release with no operator step. The candidate stops on it and tells the operator to start that release once, which the migration invariant in `AGENTS.md` forbids. Done when a cluster made by an older published 18 release, with compressed hypertables and Vault secrets, reaches 19 in one start.
- Apply the candidate, then run the full gate on both architectures. pgvectorscale's x86 distance kernels compile only on AMD64, so an ARM64 pass proves nothing about them.
- Run TimescaleDB's suite from its pinned source (`timescaledb-tests-release` and `timescaledb-tests-debug` in the candidate's flake) on both architectures. It leaves out upstream's TAP files, which need PostgreSQL's Perl test modules: add them.

## Medium

### Investigate a repeat PgBouncer failure before retrying

The healthcheck and failure suites failed together at b953fd4 without retained diagnostics. Later passes cannot establish the cause. On recurrence preserve both outputs, host load, container state and logs before teardown. Distinguish resource contention from stack failure before changing limits.

## Low

### Evaluate jdix for developer tools and the Linux image build separately

- [ ] **Evaluate the MIT Rust Nix implementation [jdix](https://github.com/jdx/jdix/tree/f09dc77) against the actual callers in `scripts/nix/nix.ts`, `scripts/nix/tools.ts` and `flake.nix`.** The developer-tool route runs named flake packages; the image route builds `aarch64-linux` and `x86_64-linux` outputs with project overrides. Preserve these as separate decisions: native macOS package execution does not establish Linux image-build compatibility. Source study, read 2026-12-22; no installation, build or comparison was run. Evidence and construction details: Knowledge Vault `02-library/01-oss/dev-and-build-tooling/jdix.md`.
  - Compare retaining the existing Nix launcher, using jdix/mise only for suitable developer tools, and using jdix inside the existing Linux build environment. jdix documents cached substitution without user namespaces, but local Linux builds require Bubblewrap/user namespaces; its explicit unsandboxed system-store mode does not satisfy this project's sandbox requirement. A macOS-native evaluator does not remove the need to execute Linux builders.
  - Keep rootless relocated outputs and verbatim `/nix/store` outputs separate. The former rewrites embedded paths and format-specific structures; the latter avoids that transformation but refuses an existing Nix-managed store. Do not point it at the current builder store. Retain upstream Nix as the baseline, not as a presumed loser.
  - At evaluation time, establish the same locked derivations/output paths, actual tool behavior, complete image/extension builds on both Linux architectures, runtime closure and existing image checks before choosing any replacement. Compare cold setup, warm reuse, disk writes/space, memory and cleanup as well as elapsed work. Adopt only where useful under the existing release and sandbox contracts; this item authorizes no dependency or production change.

### Reduce unused runtime files without losing terminal support

- Trim ncurses' terminfo database (11.6 MB, every terminal type) to the types a container's interactive `psql` meets (xterm*, screen*, tmux*, linux, vt100, dumb). Compare the actual closure and test interactive psql with each supported terminal before trimming.

Compare a trimmed copy for readline before overriding ncurses globally, since changing a shared input rebuilds its dependents.

### Evaluate userland replacements against the entire closure

- Swap a tool the image's scripts call (coreutils, grep, sed, gawk, findutils, diffutils) only for a widely used Rust tool that is a drop-in for how the scripts call it; the scripts stay. Rejected: rewriting the scripts as one Rust binary of ours. It is a large new codebase to own, and bash stays anyway for operators' `*.sh` files in `/docker-entrypoint-initdb.d`. Check the reverse dependencies in [nix/image.nix](nix/image.nix) first. Reject a replacement that leaves both implementations in the image.

### Auto-config leaves memory unused below 2 GB

The memory fit charges a busy session about 11 MB at `work_mem` 1 MB; `test-memory-fit --all` measured about 8.4 MB, and peak anon + shmem stayed near 55% of a 1 GB limit (36 connections). 53 busy sessions at 1 GB were OOM-killed, so the safe count lies between. Calibrate `BUSY_SESSION_MB` and `MEMORY_HEADROOM_PERCENT` from repeated runs at 1 and 1.5 GB (variance, not one run), keeping zero OOM kills; dirty temp-file pages also need room.

### Measure compiler changes independently

Speed waits for correctness. The server at `-O3` measured no faster (reason at `flake.nix`'s -O comment); extension `-O3` candidates still need a measurement. Rust profiles need nothing: pg_jsonschema, timescaledb_toolkit and vectorscale release with fat LTO and `codegen-units=1` (wrappers, unshipped until an FDW is chosen, with 16 units: network-bound). Rust code still targets the generic CPU; adding the baseline must keep each crate's own `.cargo/config` rustflags (vectorscale's `+avx2,+fma`), which an env `RUSTFLAGS` replaces, and needs a speed measurement to justify the rebuild.

### Reduce routine lane latency

Measure the full lane on an uncontended host. Trace the critical path and remove duplicated setup before tuning concurrency. Preserve all distinct recovery paths, realistic limits and teardown.

### arm64 BTI is off; restore it before running on Armv8.5+ hosts

BTI does nothing on current hosts (Hetzner CAX: Ampere Altra, Armv8.2, which treats `bti` as a no-op), so it waits until a host enforces it (AWS Graviton 3+, Azure Cobalt, Google Axion). The linker marks a binary only if every object in it is marked, and only the C startup files block that. gcc's `crtbegin*.o`/`crtend*.o` have no landing pads at all: forcing the mark (`-z force-bti`) would crash the server at start, since `.init_array` calls them indirectly, so they must be recompiled (compiler-rt's `crtbegin.c`/`crtend.c` with `-mbranch-protection=standard` compile in seconds). glibc's `crt1.o`/`Scrt1.o` already have their landing pads and only lack the mark: `ld -r -z force-bti` adds it. Pass `-mbranch-protection=standard` in `NIX_CFLAGS_COMPILE` and `-B<those files>` in `NIX_CFLAGS_COMPILE_BEFORE` (cc-wrapper's own `-B` leads `NIX_CFLAGS_COMPILE`, and the first `-B` holding a file wins); never `-z force-bti` on final links, which would hide an unmarked static library. Done that way, contrib modules and most tools come out marked, but `postgres`, `psql`, `initdb`, the `pg_basebackup` family and most third-party C modules do not: some further input is unmarked. Find it by relinking one of them with `-z force-bti -z bti-report=warning`, which names every unmarked input. The server builds with nixpkgs' LLVM stdenv (clang, LLD, `-flto`), extensions with gcc and `ld.bfd`. Ship it with an image check reading each ELF file's `PT_GNU_PROPERTY` note, since losing the mark breaks no build. Rust extensions stay unmarked (precompiled std), as do nixpkgs' shared libraries; the kernel enforces BTI per object, so they keep working. Prove it where BTI is enforced: an arm64 CI runner whose `/proc/cpuinfo` lists `bti` (checked first), or locally under user-mode `qemu-aarch64 -cpu max` (a force-marked binary without landing pads dies there with SIGILL and runs natively; Docker Desktop's VM hides the host's BTI even on Apple M4). `initdb` execs `postgres` outside qemu, so run the server as `postgres --single` under it.

### Layer order makes hosts re-unpack unchanged layers

Docker reuses a downloaded layer by digest wherever it sits, but it unpacks each layer on top of the ones below it, so a changed layer makes every layer above it unpack again (download size is unaffected). `streamLayeredImage` orders layers by how many store paths reference them, which leaves often-changing extensions under the large stable ones (the JIT layer, ICU, Groonga). On a release that bumps one extension and not nixpkgs, putting extensions and `aza-pg-files` on top cuts the re-unpacked bytes from most of the image to the changed layers (measured on v18.6-202610311330: 423 MB to about 29 MB). A nixpkgs bump changes every layer whatever the order. Waits on nixpkgs: the only control is `layeringPipeline`, which its own code marks highly experimental and subject to change; adopt it once nixpkgs declares it stable.
