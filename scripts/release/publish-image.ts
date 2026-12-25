#!/usr/bin/env bun
/**
 * The registry side of a release, in the order publish.yml runs it:
 *
 *   check                 refuse before the long build when this commit cannot be released
 *   merge <digests dir>   one multi-platform index in the testing package; prints its digest
 *   promote <digest>      copy the tested index to every production tag and sign it
 *   verify <digest>       what an operator gets: tags, signature, SBOMs and provenance
 *   version               the release name, without the leading `v` of its git tag
 *
 * An index's digest covers its platforms and annotations, so `merge` checks the content once and every later step
 * compares digests only.
 */

import { readdir } from "node:fs/promises";
import path from "node:path";
import { byKind, catalog } from "../../docs/.generated/docs-data.json";
import { MANIFEST_METADATA } from "../extensions/manifest-data";
import { inspectDigest } from "../utils/docker";
import { newestRelease } from "./changelog";
import { git, stop } from "./git";
import { runnablePlatforms, verifySboms } from "./verify-sbom";

// Overridden only to rehearse merge and promote against a disposable local registry.
const REGISTRY = Bun.env.RELEASE_REGISTRY ?? "ghcr.io/fluxo-kt";
const TESTING = `${REGISTRY}/aza-pg-testing`; // publish.yml's TESTING_IMAGE
export const PRODUCTION = `${REGISTRY}/aza-pg`; // publish.yml's IMAGE
const REPOSITORY = "fluxo-kt/aza-pg";
const REPOSITORY_URL = `https://github.com/${REPOSITORY}`;

/** The release this commit ships, named by its newest CHANGELOG heading (changelog.ts explains why). */
export async function releaseNames() {
  const changelog = await Bun.file(path.join(import.meta.dir, "../../CHANGELOG.md")).text();
  const release = newestRelease(changelog);
  if (!release) {
    stop(
      "CHANGELOG.md has no `## [v<pg>-<yyyymmddHHMM>] - <date>` heading. /release Phase 4.4 runs" +
        " `bun scripts/release/date-changelog.ts` to write it into the release commit."
    );
  }
  const { version, pgVersion, notes } = release;
  if (pgVersion !== MANIFEST_METADATA.pgVersion) {
    stop(
      `CHANGELOG names v${version}, but the image is built on PostgreSQL ${MANIFEST_METADATA.pgVersion}.` +
        " Re-run date-changelog.ts after the manifest's pgVersion is final."
    );
  }
  const major = pgVersion.split(".")[0] ?? pgVersion;
  const imageTag = `${version}-single-node`;
  const tags = [imageTag, `${pgVersion}-single-node`, `${major}-single-node`, pgVersion, major];
  return { version, pgVersion, imageTag, tags, notes, changelog };
}

/** Command output goes to stderr: stdout carries only what publish.yml captures. */
async function run(...command: string[]): Promise<void> {
  const code = await Bun.spawn(command, { stdio: ["ignore", 2, 2] }).exited;
  if (code !== 0) throw new Error(`${command.slice(0, 4).join(" ")} … exited with ${code}`);
}

/** GHCR throttles bursts and can lag behind its own pushes, so registry writes get a few spaced retries. */
async function write(...command: string[]): Promise<void> {
  for (const seconds of [5, 10, 20, 40, 80]) {
    try {
      return await run(...command);
    } catch (error) {
      console.error(`${String(error)}; retrying in ${seconds}s`);
      await Bun.sleep(seconds * 1000);
    }
  }
  await run(...command);
}

async function digestOf(reference: string): Promise<string> {
  const result = await inspectDigest(reference);
  if (result.exitCode !== 0)
    throw new Error(`Cannot read ${reference}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

async function check(): Promise<void> {
  const { version } = await releaseNames();
  // A tag on another commit means this one reused an old heading (a squash redone without re-dating), and publishing
  // would attach the release to the wrong commit. Our tags are lightweight, so the ref is the commit.
  const [tagged] = (await git("ls-remote", "origin", `refs/tags/v${version}`)).split("\t");
  const head = await git("rev-parse", "HEAD");
  if (tagged && tagged !== head) {
    stop(
      `v${version} already tags ${tagged}, not ${head}. Redo /release Phase 4.4 so the heading names this commit.`
    );
  }
}

async function indexAnnotations(): Promise<Record<string, string>> {
  const { pgVersion, imageTag } = await releaseNames();
  // GHCR shows these on the package page. nix/image.nix sets the labels `docker inspect` shows.
  return {
    "org.opencontainers.image.title": "aza-pg Single-Node PostgreSQL",
    // GHCR's limit is 512 characters.
    "org.opencontainers.image.description": `PostgreSQL ${pgVersion} with ${catalog.enabled - byKind.tool} extensions and ${byKind.tool} tools (pgvector, timescaledb, pg_cron, etc.), auto-tuned for production`,
    "org.opencontainers.image.version": imageTag,
    "org.opencontainers.image.revision": await git("rev-parse", "HEAD"),
    "org.opencontainers.image.created": new Date().toISOString(),
    "org.opencontainers.image.authors": "Art Shendrik",
    "org.opencontainers.image.source": REPOSITORY_URL,
    "org.opencontainers.image.url": REPOSITORY_URL,
    "org.opencontainers.image.documentation": `${REPOSITORY_URL}/blob/main/README.md`,
    "org.opencontainers.image.licenses": "LicenseRef-MITNC-1.1",
    "io.fluxo-kt.aza-pg.postgresql.version": pgVersion,
    "io.fluxo-kt.aza-pg.catalog.enabled": String(catalog.enabled),
    "io.fluxo-kt.aza-pg.catalog.total": String(catalog.total),
  };
}

/** `directory` holds one empty file per platform image, named by its digest without `sha256:`. */
async function merge(directory: string): Promise<void> {
  const annotations = await indexAnnotations();
  const sources = (await readdir(directory)).map((digest) => `${TESTING}@sha256:${digest}`);
  const tag = `${TESTING}:testing-${annotations["org.opencontainers.image.revision"]}`;
  await write(
    "docker",
    "buildx",
    "imagetools",
    "create",
    "-t",
    tag,
    // Without `index:` buildx annotates the platform images, which GHCR does not read.
    ...Object.entries(annotations).flatMap(([key, value]) => [
      "--annotation",
      `index:${key}=${value}`,
    ]),
    ...sources
  );
  const digest = await digestOf(tag);
  const index = await Bun.$`docker buildx imagetools inspect --raw ${`${TESTING}@${digest}`}`
    .quiet()
    .json();
  const platforms = runnablePlatforms(index).map(({ platform }) => platform?.architecture);
  if (platforms.length !== 2 || !platforms.includes("amd64") || !platforms.includes("arm64"))
    throw new Error(`Index holds ${platforms.join()}, expected amd64 and arm64`);
  if (!Bun.deepEquals(index.annotations, annotations))
    throw new Error(`Index annotations differ: ${JSON.stringify(index.annotations)}`);
  console.log(digest);
}

async function promote(digest: string): Promise<void> {
  const { tags } = await releaseNames();
  // Copying a single index keeps it byte for byte, annotations included.
  await write(
    "docker",
    "buildx",
    "imagetools",
    "create",
    ...tags.flatMap((tag) => ["-t", `${PRODUCTION}:${tag}`]),
    `${TESTING}@${digest}`
  );
  // Cosign signs the digest, so this one signature verifies through every tag.
  await write("cosign", "sign", "--yes", `${PRODUCTION}@${digest}`);
}

async function verify(digest: string): Promise<void> {
  const { tags } = await releaseNames();
  for (const tag of tags) {
    const actual = await digestOf(`${PRODUCTION}:${tag}`);
    if (actual !== digest) throw new Error(`${tag} is ${actual}, expected ${digest}`);
  }
  const image = `${PRODUCTION}@${digest}`;
  const signer = [
    `--certificate-identity-regexp=^${REPOSITORY_URL}/`,
    "--certificate-oidc-issuer=https://token.actions.githubusercontent.com",
  ];
  await run("cosign", "verify", ...signer, image);
  // Both provenance routes docs/PRODUCTION.md documents; the older `slsaprovenance` type matches nothing.
  await run("cosign", "verify-attestation", "--type", "slsaprovenance1", ...signer, image);
  const workflow = `${REPOSITORY}/.github/workflows/publish.yml`;
  await run(
    "gh",
    "attestation",
    "verify",
    `oci://${image}`,
    `--repo=${REPOSITORY}`,
    `--signer-workflow=${workflow}`
  );
  await verifySboms(image);
}

if (import.meta.main) {
  const [step, input] = Bun.argv.slice(2);
  try {
    if (step === "check") await check();
    else if (step === "version") console.log((await releaseNames()).version);
    else if (step === "merge" && input) await merge(input);
    else if (step === "promote" && input?.startsWith("sha256:")) await promote(input);
    else if (step === "verify" && input?.startsWith("sha256:")) await verify(input);
    else
      stop(
        "Usage: publish-image.ts check | version | merge <digests dir> | promote|verify sha256:<digest>"
      );
  } catch (error) {
    stop(String(error));
  }
}
