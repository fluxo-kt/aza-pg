# Extensions' own test suites, run on our server from the same pinned (and patched) source each extension ships from:
# no copy of the tests is kept here, and a version bump brings its own. TimescaleDB's CMake suite is in
# timescaledb-upstream-tests.nix.
{ pkgs, lib, postgresql }:
let
  major = lib.versions.major postgresql.version;
  # Keep the log and fail on a run that tested nothing: a harness that stops early leaves no failed test behind.
  finish = passed: ''
    cat suite.log
    if [ "$(cat rc)" != 0 ] || ! grep -qE '${passed}' suite.log; then
      echo "upstream's suite failed or ran no test" >&2; exit 1
    fi
    mkdir -p $out && cp suite.log $out/
  '';
  common = {
    # Upstream's sources decide the result; nothing here is packaged.
    outputs = [ "out" ];
    preInstall = ""; postInstall = ""; postFixup = ""; dontFixup = true; doCheck = false; doInstallCheck = false;
  };
in
{
  # Tests written in Rust with pgrx. `needs` are extensions the subject requires at CREATE EXTENSION.
  pgrx = { subject, features, needs ? [ ] }:
    let
      base = postgresql.withPackages (_: [ postgresql.jit ] ++ needs);
      # `cargo pgrx test` installs a test build of the extension into the server pg_config names, and the store is
      # read-only, so it gets a writable copy. PostgreSQL finds share/ relative to its own binary; NIX_PGLIBDIR is
      # nixpkgs' variable for the library directory, which withPackages' wrapper would pin to the store again.
      pgConfig = pkgs.writeShellScript "pg_config" ''
        case "$1" in
          --bindir) echo $AZA_TEST_SERVER/bin ;;
          --pkglibdir) echo $AZA_TEST_SERVER/lib ;;
          --sharedir) echo $AZA_TEST_SERVER/share/postgresql ;;
          *) exec ${postgresql.pg_config}/bin/pg_config "$@" ;;
        esac
      '';
    in
    subject.overrideAttrs (o: common // {
      pname = "${o.pname}-upstream-tests";
      buildPhase = ''
        export USER=$(id -un) HOME=$(mktemp -d) PGRX_HOME=$(mktemp -d) CARGO_NET_OFFLINE=true
        export AZA_TEST_SERVER=$NIX_BUILD_TOP/server NIX_PGLIBDIR=$NIX_BUILD_TOP/server/lib
        cp -rL ${base} $AZA_TEST_SERVER && chmod -R u+w $AZA_TEST_SERVER
        cp -fL ${postgresql}/bin/* $AZA_TEST_SERVER/bin/
        cargo-pgrx pgrx init --pg${major} ${pgConfig}
        root=$PWD
        cd ${if (o.buildAndTestSubdir or null) == null then "." else o.buildAndTestSubdir}
        # All tests share one database, and some commit objects whose names other tests also use (vectorscale's
        # idx_diskann_bq): run side by side, one can fail with "already exists".
        export RUST_TEST_THREADS=1
        # The release profile, because it is the code that ships.
        cargo pgrx test pg${major} --release --no-default-features \
          --features "pg_test ${toString features}" > $root/suite.log 2>&1 && echo 0 > $root/rc || echo $? > $root/rc
        cd $root
      '';
      installPhase = finish "^test result: ok\\. [1-9]";
    });

  # Tests written in SQL and run by PostgreSQL's pg_regress (PGXS `make installcheck`).
  pgxs = { subject }:
    let server = postgresql.withPackages (_: [ postgresql.jit subject ]); in
    subject.overrideAttrs (o: common // {
      pname = "${o.pname}-upstream-tests";
      buildPhase = ''
        export PGDATA=$NIX_BUILD_TOP/data PGHOST=$(mktemp -d) USER=$(id -un)
        ${server}/bin/initdb -A trust -E UTF8 --locale=C.UTF-8 > /dev/null
        ${server}/bin/pg_ctl -w -l server.log -o "-c listen_addresses= -k $PGHOST" start
        make installcheck USE_PGXS=1 REGRESS_OPTS="--bindir=${server}/bin" > suite.log 2>&1 && echo 0 > rc || echo $? > rc
        ${server}/bin/pg_ctl -m immediate stop
        [ ! -f regression.diffs ] || cat regression.diffs >> suite.log
      '';
      installPhase = finish "^ok ";
    });
}
