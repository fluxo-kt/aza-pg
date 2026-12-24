{
  description = "aza-pg: PostgreSQL with the manifest's extensions, built with Nix";

  inputs = {
    # nixos-unstable: security fixes land there first; flake.lock pins the exact revision and every /update round bumps it.
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    # cargo-pgrx releases nixpkgs does not package, named pgrx-<version with _>. cargo-pgrx must equal the pgrx crate an
    # extension locks (nix/extensions.nix picks nixpkgs' attribute first); a pure build fetches only pinned sources,
    # so each missing release is an input that flake.lock pins. Drop one once nixpkgs packages it.
    pgrx-0_19_2 = { url = "github:pgcentralfoundation/pgrx/v0.19.2"; flake = false; };
    pgrx-0_19_5 = { url = "github:pgcentralfoundation/pgrx/v0.19.5"; flake = false; };
    # The official image's docker-entrypoint.sh (initdb, POSTGRES_* variables, /docker-entrypoint-initdb.d), which
    # our entrypoint sources.
    docker-library-postgres = { url = "github:docker-library/postgres"; flake = false; };
    # publish.yml's SBOM generator, at a release tag and with its own lock: nixpkgs' sbomnix breaks whenever one of
    # its many Python dependencies moves (typepy 2.0 broke it), and upstream tests only its own lock. Build-only:
    # nothing it brings enters the image. /update bumps the tag to the latest release.
    sbomnix.url = "github:tiiuae/sbomnix/v1.10.0";
  };

  outputs = { nixpkgs, ... }@inputs:
    let
      systems = [ "aarch64-linux" "x86_64-linux" ];
      manifest = builtins.fromJSON (builtins.readFile ./docker/postgres/extensions.manifest.json);
      perSystem = system:
        let
          # TimescaleDB's TSL edition (compression, continuous aggregates) and its toolkit are "unfree" in nixpkgs' terms.
          pkgs = import nixpkgs {
            inherit system;
            config.allowUnfreePredicate = p: builtins.elem (nixpkgs.lib.getName p) [ "timescaledb" "timescaledb_toolkit" ];
            # Groonga builds its Japanese morphological tokenizers (TokenKytea, TokenMecab) whenever KyTea and MeCab are
            # present, and they bring 175 MB of models and dictionaries. Nothing using this image tokenizes Japanese
            # morphologically, and a dictionary other than the one an index was built with would silently split words
            # differently; without the plugins, an index naming TokenMecab fails loudly instead. To restore one, drop it
            # from the lists below (nixpkgs' MeCab bundles IPAdic; Debian's packages used naist-jdic, so indexes built
            # there need a REINDEX).
            overlays = [
              (final: prev: {
                groonga = prev.groonga.overrideAttrs (o: {
                  buildInputs = nixpkgs.lib.subtractLists [ prev.kytea prev.mecab ] o.buildInputs;
                  nativeBuildInputs = nixpkgs.lib.remove prev.mecab o.nativeBuildInputs;
                  # share/groonga/html is the admin UI of Groonga's own HTTP server, which PGroonga never runs; it
                  # bundles jquery-ui 1.12.1, whose CVEs the image scan would report.
                  postInstall = (o.postInstall or "") + "\nrm -r $out/share/groonga/html\n";
                } // stripUnneeded);
              })
            ];
          };
          # nixpkgs' recipe builds for release (-O2, LTO, stripped binaries, debug info split off). Each feature
          # below is on there; off here because nothing in a container of this image can use it, and each links more
          # libraries into every server process. To restore one, set it to true (and record its consumer here):
          #   systemd  sd_notify needs NOTIFY_SOCKET, which Docker and Podman (conmon notifies) never give PostgreSQL
          #   pam      needs /etc/pam.d and PAM modules the image does not ship; deployments authenticate with SCRAM
          #   curl     PG18 OAuth needs a validator library the image does not ship (pg_net and http link curl themselves)
          #   gss      Kerberos: no deployment uses it, and it needs a mounted keytab
          #   uring    auto-config runs io_method=worker; with io_method=io_uring the server refuses to start under
          #            Docker's default seccomp profile ("could not setup io_uring queue: Operation not permitted")
          #   numa     PG18 uses libnuma only for views reporting which NUMA node holds shared memory (no placement
          #            policy). NUMA is per machine (memory banks per CPU socket): a VPS, primary or replica alike,
          #            has one node and nothing to report
          #   perl, python, tcl  build PL languages the image does not ship (their outputs never reach it)
          # JIT is on: measured 3.9x on a 5M-row GROUP BY with five aggregates and 1.8x on a filtered count, single
          # worker; TimescaleDB-style aggregation is this image's workload.
          # Newest stable LLVM, not the release nixpkgs pins PostgreSQL to: we own its updates.
          llvmPackages = pkgs.llvmPackages_latest;
          # Added to nixpkgs' default hardening (fortify3, stack protector and clash protection, RELRO/BIND_NOW, PIE)
          # for the server and every extension's C code, which parse untrusted SQL and wire input. pacret signs return
          # addresses on arm64 CPUs with pointer authentication (Graviton 3+), as Debian's builds did; elsewhere its
          # instructions are no-ops. Left out: arm64 BTI, because the linker marks a binary only when every object in
          # it is marked, and nixpkgs' gcc (crtbegin.o) and glibc (crt1.o) start files are not; getting it needs those few
          # files rebuilt marked and passed to our links with -B, not a toolchain rebuild. Also left out: amd64 shadowstack, which glibc enforces only on request. The
          # server and extensions are rebuilt from source anyway, so pacret costs no rebuild of its own.
          hardeningEnable = [ "pacret" ];
          # nixpkgs strips with -S (debug info only), which keeps .symtab/.strtab: names of static functions that only
          # a debugger or profiler reads (the loader, dlsym, extensions resolving server functions and JIT-generated
          # code all use .dynsym, which stays). They were 43 MB of the image (2026-10-31). Applied to everything we
          # build ourselves (server with its JIT, extensions, groonga); nixpkgs' cached libraries keep theirs,
          # since stripping those would mean rebuilding them. Cost: host-side perf/gdb lose static names there.
          stripUnneeded = { stripDebugFlags = [ "--strip-unneeded" "-p" ]; };
          # The -O level stays each upstream's own release level (AGENTS.md). The server at -O3 measured no faster (arm64,
          # pgbench -S, TPC-B and a 5M-row GROUP BY, medians of 3 alternating rounds, 2026-10-31). targetCpu adds only the CPU baseline to
          # every C compile of the server and extensions. A recipe sets NIX_CFLAGS_COMPILE either top-level or under env,
          # and nixpkgs refuses a derivation setting both, so it appends to the recipe's form. The CPU baseline must rise
          # as far as the VPSes we run on (Hetzner first) and other common clouds all support. amd64 x86-64-v3 (AVX2, BMI2, FMA, MOVBE): every Hetzner x86 line (Skylake Xeon, EPYC
          # Rome, Milan, Genoa) has it; v4 (AVX-512) does not, Rome and Milan lack it. arm64 Armv8.2-A with dot
          # product, AES and SHA2: Hetzner CAX's Neoverse N1 (Ampere Altra), as on Graviton2 and every newer arm64
          # cloud CPU. Dropped: pre-2013 x86 and Armv8.0 cores (Graviton1, Raspberry Pi 4). The entrypoint checks the
          # host CPU first, so a missing feature is named instead of crashing with an illegal instruction: changing the
          # baseline means changing that check's feature list too (docker-auto-config-entrypoint.sh.template).
          baseline = if pkgs.stdenv.hostPlatform.isx86_64 then "-march=x86-64-v3" else "-march=armv8.2-a+dotprod+aes+sha2";
          targetCpu = o: if (o.env or { }) ? NIX_CFLAGS_COMPILE
            then { env = o.env // { NIX_CFLAGS_COMPILE = "${o.env.NIX_CFLAGS_COMPILE} ${baseline}"; }; }
            else { NIX_CFLAGS_COMPILE = "${toString (o.NIX_CFLAGS_COMPILE or "")} ${baseline}"; };
          # Share the LTS patch across the image's TLS consumers. A nixpkgs-wide override also rebuilds their toolchains.
          openssl = let version = "3.5.10"; in
            assert nixpkgs.lib.versionOlder pkgs.openssl.version version;
            pkgs.openssl.overrideAttrs {
              inherit version;
              src = pkgs.fetchurl {
                url = "https://github.com/openssl/openssl/releases/download/openssl-${version}/openssl-${version}.tar.gz";
                hash = "sha256-gJxzAi372l3HxsaQjLg41Zy7rOYcAvTmtcvws8RWygM=";
              };
            };
          postgresql = (pkgs."postgresql_${nixpkgs.lib.versions.major manifest.metadata.pgVersion}".override {
            inherit llvmPackages openssl;
            jitSupport = true;
            systemdSupport = false;
            pamSupport = false;
            curlSupport = false;
            gssSupport = false;
            uringSupport = false;
            numaSupport = false;
            perlSupport = false;
            pythonSupport = false;
            tclSupport = false;
          }).overrideAttrs (o: {
            hardeningEnable = (o.hardeningEnable or [ ]) ++ hardeningEnable;
            # nixpkgs' separateDebugInfo compiles everything with -ggdb for a debug output we never ship; the strip removes
            # it from ELF files, but the JIT's inlining bitcode (lib/bitcode, not ELF) kept it: 74% of its ~100 MB. llvmjit
            # never reads it (it is only for gdb stepping into JIT code), and -g does not change generated code.
            separateDebugInfo = false;
            # llvmjit.so links LLVM's static archives (in nixpkgs' cache, so no LLVM rebuild) instead of libLLVM.so. The
            # linker takes only archive members something references, so of LLVM's code generators only the host's ships;
            # llvmjit emits code only for the CPU it runs on. All archives are passed, not configure's component list:
            # in static mode that list lacks the native target, and the missing symbols would surface only at dlopen.
            # A command-line variable overrides Makefile.global's LLVM_LIBS in every make call.
            preBuild = (o.preBuild or "") + ''
              makeFlagsArray+=("LLVM_LIBS=$(${llvmPackages.llvm.dev}/bin/llvm-config --link-static --libs --system-libs)")
            '';
          } // stripUnneeded // targetCpu o);
          # The manifest's pgVersion names the release (tags, labels, PG_VERSION); the server is nixpkgs'. A nixpkgs bump
          # that moves the minor must update the manifest in the same change, or the image would claim a version it lacks.
          extensions = assert postgresql.version == manifest.metadata.pgVersion
            || throw "nixpkgs ships PostgreSQL ${postgresql.version}, manifest-data.ts says ${manifest.metadata.pgVersion}: set pgVersion to nixpkgs' version";
            import ./nix/extensions.nix { inherit pkgs postgresql manifest inputs hardeningEnable stripUnneeded targetCpu curl openssl; inherit (pkgs) lib; };
          # The image's one curl: pg_net and http link it, the major upgrade runs its binary. HTTP(S) only: each protocol
          # left out (GSSAPI, SCP/SFTP, plus the HTTP/3, brotli and PSL that full curl adds) is parsing code reachable
          # from SQL. One value for both, or the image ships two libcurls.
          curl = pkgs.curlMinimal.override { inherit openssl; gssSupport = false; scpSupport = false; };
          # jit is a separate output (llvmjit.so plus bitcode) that withPackages leaves out; without it jit=on does nothing.
          # withPackages also links postgresql.man for desktop installs; a container has no man reader. The env is
          # symlinks, so dropping the link drops the store reference (buildEnv keeps `paths` out of overrideAttrs' reach).
          server = (postgresql.withPackages (_: [ postgresql.jit ] ++ builtins.attrValues extensions)).overrideAttrs (o: {
            # withPackages' env carries no meta.license, so the SBOM listed postgresql as NOASSERTION.
            meta = (o.meta or { }) // { inherit (postgresql.meta) license; };
            postBuild = (o.postBuild or "") + "\nrm $out/share/man\n";
          });
          # Entries with nix.buildUnshipped stay out of the image but are built by the same recipe (/update builds
          # this output), so shipping one later finds it current instead of broken by months of nixpkgs changes.
          unshippedExtensions = import ./nix/extensions.nix {
            inherit pkgs postgresql inputs hardeningEnable stripUnneeded targetCpu curl openssl;
            inherit (pkgs) lib;
            manifest = manifest // {
              entries = map (e: e // { enabled = true; })
                (builtins.filter (e: !(e.enabled or true) && (e.nix.buildUnshipped or false)) manifest.entries);
            };
          };
          upstreamTests = import ./nix/extension-upstream-tests.nix { inherit pkgs postgresql; inherit (pkgs) lib; };
          featuresOf = name: (pkgs.lib.findFirst (e: e.name == name) (throw "no manifest entry ${name}") manifest.entries).build.features;
        in
        rec {
          # The extensions we patch for this PostgreSQL major, each tested by its upstream's own suite. Building it runs
          # them; ci.yml does, so a suite reruns only when its extension, the server or a build flag changes.
          upstream-tests = pkgs.linkFarm "aza-pg-upstream-tests" {
            inherit timescaledb-tests-release timescaledb-tests-debug pg_jsonschema-tests vectorscale-tests pg_plan_filter-tests;
          };
          pg_jsonschema-tests = upstreamTests.pgrx { subject = extensions.pg_jsonschema; features = featuresOf "pg_jsonschema"; };
          vectorscale-tests = upstreamTests.pgrx { subject = extensions.vectorscale; features = featuresOf "vectorscale"; needs = [ extensions.vector ]; };
          pg_plan_filter-tests = upstreamTests.pgxs { subject = extensions.pg_plan_filter; };
          # Upstream compiles many TimescaleDB tests only into a debug build, so both run.
          timescaledb-tests-release = import ./nix/timescaledb-upstream-tests.nix { inherit pkgs postgresql; inherit (pkgs) lib; inherit (extensions) timescaledb; debug = false; };
          timescaledb-tests-debug = import ./nix/timescaledb-upstream-tests.nix { inherit pkgs postgresql; inherit (pkgs) lib; inherit (extensions) timescaledb; debug = true; };
        } // rec {
          inherit extensions;
          unshipped = pkgs.linkFarm "aza-pg-unshipped-extensions"
            (pkgs.lib.mapAttrsToList (name: path: { inherit name path; }) unshippedExtensions);
          postgresql = server;
          # A script that streams the image tarball: scripts/nix/build-image.ts pipes it into `docker load`.
          image = pkgs.lib.makeOverridable (import ./nix/image.nix) {
            inherit pkgs manifest curl;
            source = inputs.self;
            inherit (pkgs) lib;
            postgresql = server;
            upstreamEntrypoint = "${inputs.docker-library-postgres}/${nixpkgs.lib.versions.major manifest.metadata.pgVersion}/trixie/docker-entrypoint.sh";
          };
          # What the image ships, as one store path whose closure vulnix-gate.ts and publish.yml's SBOM read: the image
          # config references every layer's store paths, the ones only Env names (the locales) included. `image`
          # itself is the stream script, whose closure adds the Python streamer that never ships.
          contents = image.conf;
          # The image with the major-upgrade machinery whatever shipMajorUpgrade says, so the upgrade suite can run its
          # steps on every change. While previousImage has this major, that is a rehearsal: it proves no major upgrade.
          image-major-upgrade = image.override { majorUpgrade = true; };
          # The scanner: vulnix 1.12.5 fails its NVD update when NVD serves only the .json.zip feed; upstream PR 183
          # falls back to it and keeps an older feed from replacing newer cached data. Keep the exact upstream
          # patch in Git so a cold build can run the CVE gate when GitHub's patch download is unavailable.
          # Drop it once nixpkgs' vulnix includes commit 4b14b4b.
          vulnix = pkgs.vulnix.overrideAttrs (old: {
            patches = (old.patches or [ ]) ++ [ ./nix/patches/vulnix-nvd-feed.patch ];
          });
          # The checkers scripts run (scripts/nix/tools.ts), never shipped. Built here rather than pulled as upstream
          # images: those images bundle a distro (Alpine git, an old Go) whose fixable CVEs only upstream can rebuild
          # away, while these follow flake.lock, so every nixpkgs bump refreshes them. check-updates.ts compares each
          # version with its upstream release.
          inherit (pkgs) actionlint trivy yamllint;
        };
    in
    {
      packages = nixpkgs.lib.genAttrs systems (s: let r = perSystem s; in { inherit (r) upstream-tests pg_jsonschema-tests vectorscale-tests pg_plan_filter-tests timescaledb-tests-release timescaledb-tests-debug postgresql image image-major-upgrade contents vulnix unshipped actionlint trivy yamllint; } // r.extensions);
    };
}
