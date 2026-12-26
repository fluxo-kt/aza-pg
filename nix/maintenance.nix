# Enumerate the disabled manifest entries independently of the build output. A missing recipe or SQL case
# must fail evaluation. Separate derivations keep unrelated checks cached and let --keep-going expose failures.
{ pkgs, postgresql, entries, packages }:
let
  exercise = entry:
    let
      inherit (entry) name;
      subject = packages.${name} or (throw "${name}: supply a build recipe in manifest-data.ts");
      # Use the manifest's pins for prerequisites as well. Built-in extensions come with the server.
      needs = map (dep: packages.${dep}) (builtins.filter (dep: packages ? ${dep}) (entry.dependencies or [ ]));
      server = postgresql.withPackages (_: [ subject ] ++ needs);
      sql = ./maintenance + "/${name}.sql";
    in pkgs.runCommand "check-${name}-pg${postgresql.version}" { nativeBuildInputs = [ server ]; } ''
      export PGDATA=$TMPDIR/data PGHOST=$TMPDIR PGDATABASE=postgres
      initdb -A trust -E UTF8 --locale=C.UTF-8 >/dev/null
      pg_ctl -w -l server.log -o "-c listen_addresses= -k $PGHOST" start
      trap 'pg_ctl -m immediate stop' EXIT
      # A missing row, NULL, or extra output is a failure even when psql exits successfully.
      result=$(psql -XqAt -v ON_ERROR_STOP=1 -c 'CREATE EXTENSION "${name}" CASCADE' -f ${sql})
      if [ "$result" != t ]; then
        echo "${name}: expected one true result from nix/maintenance/${name}.sql, got '$result'" >&2
        exit 1
      fi
      ln -s ${subject} "$out"
    '';
in
pkgs.linkFarm "aza-pg-unshipped-extensions" (map (entry: { inherit (entry) name; path = exercise entry; }) entries)
