import { type } from "arktype";
import { getErrorMessage } from "../utils/errors";

const digest = type(/^sha256:[a-f0-9]{64}$/);
const descriptor = type({
  digest,
  "size?": "number >= 0",
  "annotations?": "Record<string, string>",
  "platform?": { os: "string", architecture: "string", "variant?": "string" },
});
const index = type({
  schemaVersion: "2",
  "mediaType?":
    "'application/vnd.oci.image.index.v1+json' | 'application/vnd.docker.distribution.manifest.list.v2+json'",
  manifests: descriptor.array(),
  "subject?": descriptor,
});
const manifest = type({
  schemaVersion: "2",
  "mediaType?":
    "'application/vnd.oci.image.manifest.v1+json' | 'application/vnd.docker.distribution.manifest.v2+json'",
  config: descriptor,
  layers: descriptor.array(),
  "subject?": descriptor,
});
const registryDocument = index.or(manifest);
const referenceDigest = "vnd.docker.reference.digest";

export function decodeRegistryManifest(data: unknown) {
  const document = registryDocument(data);
  if (document instanceof type.errors)
    throw new Error(`Unsupported registry manifest: ${document.summary}`);
  return document;
}

export function protectedVersions(
  documents: ReadonlyMap<string, ReturnType<typeof decodeRegistryManifest>>,
  candidates: ReadonlySet<string>,
  aliases: ReadonlyMap<string, readonly string[]>
): Set<string> {
  // Keep the index closure and the two ends of attestation links. An older child or
  // referrer can still belong to a newer retained image, even across nested indexes.
  const links = new Map<string, Set<string>>();
  function link(from: string, to: string) {
    let targets = links.get(from);
    if (!targets) links.set(from, (targets = new Set()));
    targets.add(to);
  }
  function attach(referrer: string, subject: string) {
    // An external subject cannot be deleted by this package's version API.
    if (!documents.has(subject)) return;
    link(referrer, subject);
    link(subject, referrer);
  }

  for (const [name, document] of documents) {
    if (document.subject) attach(name, document.subject.digest);
    if ("manifests" in document) {
      // Registries without a referrers API use a digest-derived index tag for discovery.
      for (const tag of aliases.get(name) ?? []) {
        const subject = tag.replace(/^sha256-/, "sha256:");
        if (tag !== subject && digest.allows(subject)) attach(name, subject);
      }
      for (const child of document.manifests) {
        link(name, child.digest);
        const subject = child.annotations?.[referenceDigest];
        if (subject !== undefined) {
          if (!digest.allows(subject))
            throw new Error(`Invalid attestation subject on ${child.digest}`);
          attach(child.digest, subject);
        }
      }
    }
  }

  // Set iteration visits newly added entries, so each reachable version is expanded once.
  const retained = new Set([...documents.keys()].filter((name) => !candidates.has(name)));
  for (const name of retained) {
    for (const dependency of links.get(name) ?? []) {
      if (!documents.has(dependency)) {
        throw new Error(
          `Retained manifest ${name} references ${dependency}, missing from the package inventory.`
        );
      }
      retained.add(dependency);
    }
  }
  return retained;
}

export async function inspectRetainedVersions(
  registryPackage: string,
  aliases: ReadonlyMap<string, readonly string[]>,
  candidates: ReadonlySet<string>
): Promise<Set<string>> {
  const versions = [...aliases.keys()];
  const documents = new Map<string, ReturnType<typeof decodeRegistryManifest>>();
  const cancel = new AbortController();
  let next = 0;
  let firstFailure: Error | undefined;

  // Unknown candidate manifests can themselves be referrers. Inspect each version once,
  // bound subprocess concurrency, and drain the in-flight reads before returning an error.
  await Promise.all(
    Array.from({ length: Math.min(4, versions.length) }, async () => {
      while (!cancel.signal.aborted) {
        const name = versions[next++];
        if (name === undefined) return;
        const reference = `${registryPackage}@${name}`;
        try {
          if (!digest.allows(name))
            throw new Error(`Expected a SHA-256 package version, got ${String(name)}`);
          const child = Bun.spawn(
            ["docker", "buildx", "imagetools", "inspect", "--raw", reference],
            {
              signal: AbortSignal.any([cancel.signal, AbortSignal.timeout(20_000)]),
              stdout: "pipe",
              stderr: "pipe",
            }
          );
          const [exit, bytes, stderr] = await Promise.all([
            child.exited,
            new Response(child.stdout).arrayBuffer(),
            new Response(child.stderr).text(),
          ]);
          if (exit !== 0) throw new Error(stderr.trim() || `docker exited with status ${exit}`);
          if (`sha256:${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}` !== name) {
            throw new Error("Registry manifest did not match the requested digest");
          }
          documents.set(name, decodeRegistryManifest(JSON.parse(new TextDecoder().decode(bytes))));
        } catch (cause) {
          firstFailure ??= new Error(`Cannot verify ${reference}: ${getErrorMessage(cause)}`, {
            cause,
          });
          cancel.abort();
        }
      }
    })
  );

  if (firstFailure) throw firstFailure;
  return protectedVersions(documents, candidates, aliases);
}
