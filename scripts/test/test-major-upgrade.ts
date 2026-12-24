#!/usr/bin/env bun
/**
 * Automatic major upgrade: a container started on a volume holding the previous release's cluster must bring it to
 * this image's PostgreSQL major with no operator step, never lose it, and stop where it cannot.
 *
 * The old cluster is made by the real previous release (MANIFEST_METADATA.previousImage), so the upgrade fetches and
 * runs that release's server. Images built with shipMajorUpgrade off lack the upgrade; for
 * those the suite checks the shipped image refuses (stops, data untouched) and runs the upgrade on the variant
 * `bun scripts/nix/build-image.ts --major-upgrade` builds, tagged `<image>-major-upgrade`.
 * While the previous release has this image's major (pg_upgrade works within one major), its cluster is placed at the
 * path of the major below, which is all the entrypoint uses to tell majors apart. That is a rehearsal of the steps: old
 * and new server share every setting, catalog and major-numbered path, so it cannot show what a new major breaks. The
 * suite prints that, because its pass is what readers quote. Only a candidate image of the next major proves the upgrade.
 *
 * Usage: bun scripts/test-all.ts scripts/test/test-major-upgrade.ts
 */

import { dirname } from "node:path";
import { $ } from "bun";
import { afterAll, expect, test } from "bun:test";
import { MANIFEST_ENTRIES, MANIFEST_METADATA } from "../extensions/manifest-data";
import { sqlOk } from "../utils/psql";
import { TEST_SERVER_MEMORY, generateUniqueContainerName, waitForPostgres } from "../utils/docker";
import { staleImageReason } from "../nix/image-inputs";
import { resolveImageTag } from "./image-resolver";

const IMAGE = resolveImageTag({ argv: [] });
const PREVIOUS = MANIFEST_METADATA.previousImage;
const created: string[] = [];
const volume = generateUniqueContainerName("aza-pg-upgrade-vol");
// pgBackRest as an operator configures it, with the repository on the same volume. No pg1-path: the image derives it.
const BACKREST = [
  "PGBACKREST_STANZA=main",
  "PGBACKREST_REPO1_PATH=/var/lib/postgresql/repo",
  "PGBACKREST_ARCHIVE_TIMEOUT=15",
];
const SECRET = "survives-the-upgrade";

async function checkCompressedRows(container: string) {
  expect(await sqlOk(container, "SELECT sum(v) FROM metrics")).toBe("5050");
  expect(
    await sqlOk(
      container,
      "SELECT bool_and(is_compressed) FROM timescaledb_information.chunks WHERE hypertable_name = 'metrics'"
    )
  ).toBe("t");
}

afterAll(async () => {
  for (const name of created) await $`docker rm -f -v ${name}`.nothrow().quiet();
  await $`docker volume rm -f ${volume}`.nothrow().quiet();
});

const hasUpgrade = async (image: string) =>
  (
    await $`docker run --rm --pull=never --entrypoint sh ${image} -c ${"command -v aza-pg-major-upgrade"}`
      .nothrow()
      .quiet()
  ).exitCode === 0;

/** Starts `image` detached on the shared volume. */
async function start(
  image: string,
  env: string[] = [],
  dockerArgs: string[] = [],
  command: string[] = []
): Promise<string> {
  const name = generateUniqueContainerName("aza-pg-upgrade");
  created.push(name);
  const envArgs = ["POSTGRES_PASSWORD=upgrade-test", ...env].flatMap((e) => ["-e", e]);
  await $`docker run -d --name ${name} ${TEST_SERVER_MEMORY} -v ${volume}:/var/lib/postgresql ${dockerArgs} ${envArgs} ${image} ${command}`.quiet();
  return name;
}

/**
 * Waits for a container that must stop by itself (a refusal, a failed upgrade) and returns its exit code with its log.
 * A regressed guard lets the server start instead, and a bare `docker wait` then blocks until the suite times out,
 * naming nothing; the freeze guard (10x the slowest such stop, a failed pg_upgrade at about 10 s) fails with the log.
 */
async function stopped(name: string): Promise<{ code: number; log: string }> {
  const wait = Bun.spawn(["docker", "wait", name], { stdout: "pipe", stderr: "ignore" });
  const guard = setTimeout(() => wait.kill(), 120_000);
  const [out, exit] = await Promise.all([new Response(wait.stdout).text(), wait.exited]);
  clearTimeout(guard);
  const r = await $`docker logs ${name}`.nothrow().quiet();
  const log = r.stdout.toString() + r.stderr.toString();
  if (exit !== 0) throw new Error(`${name} kept running where it must stop by itself:\n${log}`);
  return { code: Number(out.trim()), log };
}

const pgbackrest = (container: string, command: string) =>
  $`docker exec -u postgres ${container} pgbackrest ${command}`.quiet();

/** psql over TCP, so pg_hba.conf's host rules decide (local socket connections are trusted). Returns psql's error
 * text, empty on success: a failure must name its cause (refused, no pg_hba entry, password). */
async function tcpLogin(container: string, password: string): Promise<string> {
  const ip = (
    await $`docker inspect -f ${"{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}"} ${container}`
      .quiet()
      .text()
  ).trim();
  const r =
    await $`docker exec -e PGPASSWORD=${password} ${container} psql -X -h ${ip} -U postgres -tAc ${"SELECT 1"}`
      .nothrow()
      .quiet();
  return r.exitCode === 0 ? "" : r.stderr.toString().trim() || `psql exited ${r.exitCode}`;
}

/** Shell as postgres on the volume, through the image's own tools. */
const onVolume = (script: string) =>
  $`docker run --rm -u postgres -v ${volume}:/var/lib/postgresql --entrypoint bash ${IMAGE} -c ${script}`
    .quiet()
    .text();

test("the previous release's cluster is upgraded at start, refused where it must be, and survives a failure", async () => {
  const major = Number(
    (await $`docker run --rm --entrypoint sh ${IMAGE} -c ${"echo $PG_MAJOR"}`.quiet().text()).trim()
  );
  // The flag decides which image carries the upgrade, never what IMAGE happens to contain: a tag re-pointed at the
  // variant once made every suite test it as the release, while this suite silently skipped the shipped refusal.
  const shipsUpgrade = MANIFEST_METADATA.shipMajorUpgrade;
  if ((await hasUpgrade(IMAGE)) !== shipsUpgrade)
    throw new Error(
      `${IMAGE} ${shipsUpgrade ? "lacks" : "carries"} the upgrade although shipMajorUpgrade is ${shipsUpgrade}: it is not the release image; rebuild it with bun run build`
    );
  const upgradeImage = shipsUpgrade ? IMAGE : `${IMAGE}-major-upgrade`;
  if (!(await hasUpgrade(upgradeImage)))
    throw new Error(
      `${upgradeImage} is missing or lacks the upgrade: bun scripts/nix/build-image.ts --major-upgrade --tag ${upgradeImage}`
    );
  // test-all checks only the image it was given; a variant built from older sources would test old code.
  const stale = await staleImageReason(upgradeImage);
  if (stale) throw new Error(stale);
  const oldMajor = Number(
    (
      await $`docker run --rm --entrypoint sh ${PREVIOUS} -c ${"echo $PG_MAJOR"}`.quiet().text()
    ).trim()
  );
  if (oldMajor === major)
    console.log(
      `REHEARSAL ONLY: both images are PostgreSQL ${major}. A pass shows the upgrade steps run; it does NOT show that a cluster can move to PostgreSQL ${major + 1}. Only this suite on a PostgreSQL ${major + 1} candidate image shows that.`
    );
  const oldData = `/var/lib/postgresql/${oldMajor === major ? major - 1 : oldMajor}/docker`;
  const newData = `/var/lib/postgresql/${major}/docker`;
  const pending = "/var/lib/postgresql/.aza-upgrade-pending";

  // The candidate must refuse an unsupported cluster when it is the only one.
  const decoy = "/var/lib/postgresql/16/docker/PG_VERSION";
  await onVolume(`mkdir -p ${dirname(decoy)} && echo 16 > ${decoy}`);
  const unsupported = await stopped(await start(upgradeImage));
  expect(unsupported.code).toBe(1);
  expect(unsupported.log).toContain(`upgrades only from PostgreSQL ${oldMajor}`);

  // The previous release makes the cluster; regproc is a type pg_upgrade refuses in user tables (a real failure).
  // Keep the repository bound to the source even when the test places it under a synthetic major.
  const oldEnv = [`PGDATA=${oldData}`, `PGBACKREST_PG1_PATH=${oldData}`, ...BACKREST];
  // Only the candidate should see the unsupported sibling during initialization.
  const old = await start(PREVIOUS, oldEnv, ["--tmpfs", dirname(decoy)]);
  await waitForPostgres({ container: old, timeout: 120 });
  const oldTimescaleVersion = await sqlOk(
    old,
    "SELECT extversion FROM pg_extension WHERE extname = 'timescaledb'"
  );
  const timescaleSource = MANIFEST_ENTRIES.find(({ name }) => name === "timescaledb")?.source;
  if (timescaleSource?.type !== "git")
    throw new Error("Missing TimescaleDB release in the manifest");
  const sameMajorLibraryMismatch =
    oldMajor === major && oldTimescaleVersion !== timescaleSource.tag;
  await sqlOk(old, [
    "CREATE TABLE kept (v int)",
    "INSERT INTO kept VALUES (42)",
    "CREATE TABLE blocks (p regproc)",
    // TimescaleDB keeps chunk catalogs and compressed data in its own tables, with libraries named by version: the
    // extension most likely to break across pg_upgrade.
    "CREATE TABLE metrics (t timestamptz NOT NULL, v int)",
    "SELECT create_hypertable('metrics', 't', chunk_time_interval => interval '1 day')",
    "INSERT INTO metrics SELECT '2026-01-01'::timestamptz + i * interval '1 hour', i FROM generate_series(1, 100) i",
    "ALTER TABLE metrics SET (timescaledb.compress)",
    "SELECT count(compress_chunk(c)) FROM show_chunks('metrics') c",
    // Operator state outside relation data, each lost by a bare pg_upgrade: ALTER SYSTEM's file, and pgsodium's root key.
    "ALTER SYSTEM SET log_min_duration_statement = 4321",
    "ALTER SYSTEM SET archive_mode = on",
    "ALTER SYSTEM SET io_workers = 5",
    "ALTER ROLE postgres SET escape_string_warning = off",
    "ALTER SYSTEM SET archive_command = 'pgbackrest archive-push %p'",
    `SELECT vault.create_secret('${SECRET}')`,
  ]);
  // No restart for archive_mode: stanza-create needs no archiving, and the upgraded server reads it from the carried file.
  await $`docker exec -u postgres ${old} mkdir -p /var/lib/postgresql/repo`.quiet();
  await pgbackrest(old, "stanza-create");
  await $`docker stop ${old}`.quiet();

  if (sameMajorLibraryMismatch) {
    // Test the real minor upgrade on a copy before removing the versioned extension from the synthetic transfer.
    // pg_upgrade must resolve the old library name, which a minor release intentionally replaces.
    // The failed startup above can already have made the target directory. Copy its contents into the exact PGDATA.
    await onVolume(
      `mkdir -p ${newData} && rmdir ${newData} && cp -a ${oldData} ${newData} && test -s ${newData}/PG_VERSION`
    );
    const minor = await start(
      IMAGE,
      [`PGDATA=${newData}`],
      [],
      ["postgres", "-c", "archive_mode=off"]
    );
    await waitForPostgres({ container: minor, timeout: 120 });
    expect(
      await sqlOk(minor, "SELECT extversion FROM pg_extension WHERE extname = 'timescaledb'")
    ).toBe(timescaleSource.tag);
    await checkCompressedRows(minor);
    await $`docker stop ${minor}`.quiet();
    await onVolume(`rm -r ${newData}`);
    const source = await start(PREVIOUS, oldEnv);
    await waitForPostgres({ container: source, timeout: 120 });
    await sqlOk(source, ["DROP TABLE metrics", "DROP EXTENSION timescaledb"]);
    await $`docker stop ${source}`.quiet();
  }

  if (upgradeImage !== IMAGE) {
    const shipped = await stopped(await start(IMAGE));
    expect(shipped.code).toBe(1);
    expect(shipped.log).toContain("this image does not upgrade from that major");
  }

  await onVolume(`touch ${oldData}/standby.signal`);
  const standby = await stopped(await start(upgradeImage));
  expect(standby.code).toBe(1);
  expect(standby.log).toContain("a standby is not upgraded");
  await onVolume(`rm ${oldData}/standby.signal && touch ${oldData}/recovery.signal`);
  const restoring = await stopped(await start(upgradeImage));
  expect(restoring.code).toBe(1);
  expect(restoring.log).toContain("its restore is not finished");
  await onVolume(`rm ${oldData}/recovery.signal`);

  // Offline: the stop must come before anything touches the data and print the command that fills the old server from
  // the previous image; running exactly that command (volume substituted) must make every later start work offline.
  const offline = await stopped(await start(upgradeImage, [], ["--network", "none"]));
  expect(offline.code).toBe(1);
  const fill = offline.log.split("\n").find((l) => l.trim().startsWith("docker run"));
  if (!fill) throw new Error(`no copy command in the offline stop:\n${offline.log}`);
  expect(await onVolume(`ls -A ${newData}`)).toBe("");
  await $`sh -c ${fill.replace("<your data volume>", volume)}`.quiet();

  // An unrecognized file in the target can be operator data. An initdb failure must never delete it.
  await onVolume(`printf retained > ${newData}/operator-file`);
  const nonempty = await stopped(await start(upgradeImage, [], ["--network", "none"]));
  expect(nonempty.code).toBe(1);
  expect(await onVolume(`cat ${newData}/operator-file`)).toBe("retained");
  expect(nonempty.log).toContain("upgrade target is not empty");
  await onVolume(`rm ${newData}/operator-file`);

  const failed = await stopped(await start(upgradeImage, [], ["--network", "none"]));
  expect(failed.code).toBe(1);
  expect(failed.log).toContain("upgrade failed");
  // pg_upgrade's report file, which the cleanup deletes, is printed first and names the cause (the regproc table); the
  // "--- <file>:" header comes only from that printing, so a log merely mentioning the table cannot pass.
  expect(failed.log).toMatch(/^--- \S+\.txt:\n(?:.*\n)*?.*\bblocks\b/m);
  // Rollback: the previous release starts on the old cluster again, data intact, and PGDATA holds no half cluster.
  expect(await onVolume(`ls -A ${newData}`)).toBe("");
  const restored = await start(PREVIOUS, oldEnv);
  await waitForPostgres({ container: restored, timeout: 120 });
  expect(await sqlOk(restored, "SELECT v FROM kept")).toBe("42");
  await sqlOk(restored, "DROP TABLE blocks");
  await $`docker stop ${restored}`.quiet();

  // A failure after --link linked the files: pg_upgrade has renamed the old pg_control, and the old cluster starts again
  // only if restore_old renames it back. tmpfs cannot reflink, so the mode ladder must take --link there. The wrapper
  // lets the real pg_upgrade finish every step (the most linking any failure can leave) and only then fails; the old
  // server, already fetched into the volume's store, must then open the old cluster and read its row.
  // Docker's default tmpfs is noexec. The previous server's binaries are on this mount, so allow execution here.
  const linked = (
    await $`docker run --rm -u postgres ${TEST_SERVER_MEMORY} --tmpfs /var/lib/postgresql:exec -v ${volume}:/src:ro --entrypoint bash ${upgradeImage} -c ${`
      cp -a /src/.aza-old-store /var/lib/postgresql/ && mkdir -p ${dirname(oldData)} && cp -a /src${oldData.slice("/var/lib/postgresql".length)} ${oldData}
      mkdir /tmp/shim && printf '#!/bin/bash\\n"%s" "$@" || exit\\necho "linked upgrade completed before forced failure"\\nexit 1\\n' "$(command -v pg_upgrade)" > /tmp/shim/pg_upgrade && chmod +x /tmp/shim/pg_upgrade
      spl=$(sed -n 's/^readonly DEFAULT_SHARED_PRELOAD_LIBRARIES="\\(.*\\)"$/\\1/p' /usr/local/bin/docker-auto-config-entrypoint.sh)
      PATH=/tmp/shim:$PATH SHARED_PRELOAD_LIBRARIES=$spl PGSODIUM_GETKEY_PATH=/usr/share/postgresql/$PG_MAJOR/extension/pgsodium_getkey \\
        aza-pg-major-upgrade ${oldData} ${newData} ${pending} 2>&1
      echo "upgrade-exit=$? new-entries=$(ls -A ${newData} | wc -l) control=$(ls ${oldData}/global | grep pg_control | paste -sd, -)"
      touch /tmp/empty.conf
      echo "SELECT v FROM kept" | /nix/store/$(sed -n 2p /usr/local/share/aza-pg/previous-layers)/bin/postgres --single \\
        -c config_file=/tmp/empty.conf -c hba_file=/tmp/empty.conf -c ident_file=/tmp/empty.conf -D ${oldData} postgres 2>&1
      # Kill the actual upgrade process when it calls pg_upgrade. initdb has already made PG_VERSION,
      # so the ordinary startup must reject the volume even though the target looks initialized.
      printf '#!/bin/bash\\nkill -KILL "$PPID"\\n' > /tmp/shim/pg_upgrade
      PATH=/tmp/shim:$PATH SHARED_PRELOAD_LIBRARIES=$spl PGSODIUM_GETKEY_PATH=/usr/share/postgresql/$PG_MAJOR/extension/pgsodium_getkey \\
        aza-pg-major-upgrade ${oldData} ${newData} ${pending} 2>&1
      echo "interrupt-exit=$?"
      test -s ${newData}/PG_VERSION && test -s ${pending} || exit 1
      POSTGRES_PASSWORD=upgrade-test timeout 8 /usr/local/bin/docker-auto-config-entrypoint.sh postgres 2>&1
      echo "restart-exit=$?"
    `}`
      .nothrow()
      .quiet()
  ).stdout.toString();
  expect(linked).toContain("(pg_upgrade --link)");
  expect(linked).toContain("linked upgrade completed before forced failure");
  expect(linked).toContain("upgrade-exit=1 new-entries=0 control=pg_control\n");
  expect(linked).toContain('v = "42"');
  expect(linked).toContain("interrupt-exit=137");
  expect(linked).toContain("incomplete upgrade recorded");
  expect(linked).toMatch(/^restart-exit=1$/m);

  // POSTGRES_BIND_IP as the stacks set it, so a TCP login reaches the carried pg_hba.conf's scram rule.
  const upgraded = await start(
    upgradeImage,
    [...BACKREST, "POSTGRES_BIND_IP=0.0.0.0"],
    ["--entrypoint", "bash"],
    [
      "-ec",
      `
      mkdir /tmp/shim
      export REAL_RM="$(command -v rm)"
      cat > /tmp/shim/rm <<'SH'
#!/bin/bash
if [ "${"$"}{!#}" = /var/lib/postgresql/.aza-old-store ]; then
  echo "fixture: could not reclaim the previous binaries" >&2
  exit 1
fi
exec "$REAL_RM" "$@"
SH
      chmod +x /tmp/shim/rm
      export PATH="/tmp/shim:$PATH"
      exec /usr/local/bin/tini -- /usr/local/bin/docker-auto-config-entrypoint.sh postgres
    `,
    ]
  );
  await waitForPostgres({ container: upgraded, timeout: 180 });
  expect(await sqlOk(upgraded, "SELECT v FROM kept")).toBe("42");
  expect(await sqlOk(upgraded, "SHOW server_version_num")).toStartWith(String(major));
  if (!sameMajorLibraryMismatch) await checkCompressedRows(upgraded);
  expect(await sqlOk(upgraded, `SELECT decrypted_secret FROM vault.decrypted_secrets`)).toBe(
    SECRET
  );
  expect(await sqlOk(upgraded, "SHOW log_min_duration_statement")).toBe("4321ms");
  expect((await $`docker logs ${upgraded}`.quiet()).stderr.toString()).toContain(
    "io_workers no longer exists"
  );
  expect(await tcpLogin(upgraded, "upgrade-test")).toBe("");
  expect(await tcpLogin(upgraded, "wrong-password")).toContain("password authentication failed");
  // check switches WAL and waits for the archive: the stanza was upgraded and archive_command works on the new major.
  // The first-start migration's verdict; the whole log on failure names which step skipped or failed.
  const upgradedLog = (await $`docker logs ${upgraded}`.quiet()).stderr.toString();
  expect(upgradedLog).toContain("fixture: could not reclaim the previous binaries");
  expect(upgradedLog).toContain("upgrade completed but could not reclaim previous binaries");
  if (!upgradedLog.includes("pgBackRest stanza 'main'"))
    throw new Error(`no stanza-upgrade verdict in the upgraded container's log:\n${upgradedLog}`);
  await pgbackrest(upgraded, "check");
  // The cache failure leaves only the previous binaries, while the markers describe a completed upgrade.
  const state = await onVolume(`ls -A /var/lib/postgresql; cat ${newData}/aza-pg-image`);
  expect(state).toContain(".aza-old-store");
  expect(state).not.toContain(".aza-upgrade-pending");
  const server =
    await $`docker run --rm --entrypoint sh ${upgradeImage} -c ${'readlink -f "$(command -v postgres)"'}`
      .quiet()
      .text();
  expect(state.trim().split("\n").at(-1)).toBe(server.trim());

  // A cluster of a newer major (the next release, after a rollback from it) is never this image's upgrade source: its
  // pg_control is the freshest, so a selection by recency or by PG_VERSION would name it below.
  const newer = "/var/lib/postgresql/99/docker";
  await $`docker stop ${upgraded}`.quiet();
  // Rollback: the previous release runs on the kept cluster, as an operator returning to it would; this image must then
  // refuse to serve the copy taken at the upgrade. With --link the kept cluster is unusable by design, so no rollback.
  if (upgradedLog.includes("(--link)")) {
    console.log(
      "pg_upgrade --link: the kept cluster is no rollback, so the rollback guard is not exercised"
    );
  } else {
    // In a same-major rehearsal the predecessor sees the destination as its own major, so it
    // mistakes it for an older source. Hide it for this mount only. Real cross-major rollback
    // and the candidate's stale-copy check below must see both clusters.
    const back = await start(PREVIOUS, oldEnv, oldMajor === major ? ["--tmpfs", newData] : []);
    await waitForPostgres({ container: back, timeout: 120 });
    await $`docker stop ${back}`.quiet();
    await onVolume(
      `mkdir -p ${newer}/global && echo 99 > ${newer}/PG_VERSION && touch ${newer}/global/pg_control`
    );
    const refused = await stopped(await start(upgradeImage));
    expect(refused.code).toBe(1);
    expect(refused.log).toContain(`cluster ${oldData} beside ${newData}: it ran after`);
  }
  // With PGDATA empty, a newer cluster holds the newest data: neither the older cluster is upgraded nor initdb runs.
  await onVolume(`mkdir -p ${newer} && echo 99 > ${newer}/PG_VERSION && rm -rf ${newData}`);
  const hidden = await stopped(await start(upgradeImage));
  expect(hidden.code).toBe(1);
  expect(hidden.log).toContain(
    `cluster ${newer} beside ${newData}: it is newer than this PostgreSQL`
  );
  expect(await onVolume(`test -f ${newData}/PG_VERSION && echo initdb ran || echo none`)).toBe(
    "none\n"
  );
}, 280_000);
