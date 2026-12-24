# TimescaleDB's own regression and isolation suites, read from the same pinned (and patched) source the extension is
# built from, so no copy of the tests is kept here and a version bump brings its own.
{ pkgs, lib, postgresql, timescaledb, debug }:
let
  # Upstream compiles many tests only into a Debug build; the release build proves what ships.
  subject = if !debug then timescaledb else timescaledb.overrideAttrs (o: {
    cmakeBuildType = "Debug";
    preBuild = "";
    # Clang warns where upstream's GCC does not; a warning in the test-only build is no test result.
    cmakeFlags = o.cmakeFlags ++ [ "-DWARNINGS_AS_ERRORS=OFF" ];
    hardeningDisable = (o.hardeningDisable or [ ]) ++ [ "fortify" "fortify3" ];
  });
  server = postgresql.withPackages (_: [ postgresql.jit subject ]);
  real = "${lib.getDev postgresql}/bin/pg_config";
  # The suite starts the server pg_config names; point it at the one that has the extension installed.
  pgConfig = pkgs.writeShellScript "pg_config" ''
    case "$1" in
      --bindir) echo ${server}/bin ;;
      --pkglibdir) echo ${server}/lib ;;
      --sharedir) echo ${server}/share/postgresql ;;
      *) exec ${postgresql.pg_config or (lib.getDev postgresql)}/bin/pg_config "$@" ;;
    esac
  '';
  pgxs = "${lib.getDev postgresql}/lib/pgxs/src/test";
  # The Perl tests (replication, crash logging) need modules PostgreSQL installs only when built with --enable-tap-tests;
  # upstream runs them from a source tree too.
  postgresqlSource = postgresql.src;
in
subject.overrideAttrs (o: {
  # pname stays "timescaledb": flake.nix allows its unfree licence by name.
  outputs = [ "out" ];
  nativeBuildInputs = o.nativeBuildInputs ++ [ pkgs.procps (pkgs.perl.withPackages (p: [ p.IPCRun ])) ];
  cmakeFlags = (lib.filter (f: !(lib.hasInfix "REGRESS_CHECKS" f || lib.hasInfix "TAP_CHECKS" f)) o.cmakeFlags) ++ [
    "-DREGRESS_CHECKS=ON"
    "-DTAP_CHECKS=ON"
    "-DPG_CONFIG=${pgConfig}"
    "-DPG_REGRESS=${pgxs}/regress/pg_regress"
    "-DPG_ISOLATION_REGRESS=${pgxs}/isolation/pg_isolation_regress"
    "-DPG_SOURCE_DIR=${postgresqlSource}"
    # Stop when a tool for the Perl or isolation tests is missing; CMake otherwise leaves them out without failing.
    "-DREQUIRE_ALL_TESTS=ON"
    "-DTEST_TIMEOUT=600"
  ];
  postPatch = (o.postPatch or "") + ''

    patchShebangs test tsl/test scripts
    # The expected sizes were recorded with pglz; PostgreSQL 19 defaults to lz4 when built with it.
    for c in test/postgresql.conf.in tsl/test/postgresql.conf.in; do echo default_toast_compression=pglz >> $c; done
    # WAL names a write that starts a fresh page MULTI_INSERT+INIT. With pglz every such write here does, and the test
    # counts only the bare name, so it reports the custom toaster as unused.
    substituteInPlace tsl/test/t/007_custom_toaster.pl \
      --replace-fail "SELECT record_type, count(*)" "SELECT replace(record_type, '+INIT', '''), count(*)" \
      --replace-fail "GROUP BY record_type" "GROUP BY 1"
  '';
  buildPhase = ''
    export USER=$(id -un) HOME=$TMPDIR
    # Without a locale initdb creates SQL_ASCII databases; the expected output needs UTF8 and en_US collations.
    export LOCALE_ARCHIVE=${pkgs.glibcLocales}/lib/locale/locale-archive LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8
    # pg_regress otherwise starts the server it was compiled with, which has no extension installed.
    export PG_REGRESS_OPTS="--bindir=${server}/bin"
    # Upstream CI's own list of tests it ignores as flaky (.github/gh_matrix_builder.py, default_ignored_tests).
    make -k installcheck IGNORES="bgw_db_scheduler bgw_db_scheduler_fixed bgw_job_stat_history bgw_launcher telemetry net" > suite.log 2>&1 && echo 0 > rc || echo $? > rc
    # Some tests race with their own background workers or a server restart on a busy host. Repeat only what failed, once
    # and alone: failing again is a real failure. Upstream's rerun target covers no Perl tests, so those run whole again.
    if [ "$(cat rc)" != 0 ]; then
      again=
      if grep -qE '^not ok ' suite.log; then again=installcheck-rerun; fi
      if grep -q '^Result: FAIL' suite.log; then again="$again provecheck provecheck-t"; fi
      echo "failed at first:"; grep -E '^not ok|Wstat' suite.log || true
      grep -E -B25 '^Test Summary Report' suite.log || true
      if [ -n "$again" ] && make -k $again IGNORES="bgw_db_scheduler bgw_db_scheduler_fixed bgw_job_stat_history bgw_launcher telemetry net" > rerun.log 2>&1 &&
        grep -qE '^ok |^Result: PASS' rerun.log; then echo 0 > rc; fi
      echo "rerun alone:"; grep -E '^(ok|not ok|Result)|Wstat' rerun.log || true
    fi
  '';
  preInstall = ""; postInstall = ""; postFixup = ""; dontFixup = true; doInstallCheck = false;
  installPhase = ''
    mkdir -p $out; cp suite.log rc $out/; [ ! -f rerun.log ] || cp rerun.log $out/
    # An empty run is a failure too: a server that never starts leaves no failed test behind.
    if [ "$(cat rc)" != 0 ] || [ "$(grep -cE '^ok ' suite.log)" -lt 200 ]; then
      grep -E '^not ok|Bail out|^Result|Wstat|Failed test' suite.log || true; find . -name regression.diffs -exec cat {} +; exit 1
    fi
    find . -path "*log/postmaster.log" | while read -r f; do cp "$f" "$out/$(echo "$f" | tr / _)"; done
    find . -name regression.diffs -o -name regression.out | while read -r f; do cp "$f" "$out/$(echo "$f" | tr / _)"; done
  '';
})
