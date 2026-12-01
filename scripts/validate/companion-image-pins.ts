#!/usr/bin/env bun
/**
 * Companion images (pgbouncer, the exporters) have one pin: the `${VAR:-repo:tag@sha256:…}` default in
 * stacks/*\/compose.yml. Every other place that names one of those repositories with a version — .env.example
 * files, docs, test scripts, deployments, the /update skill — must carry that same tag@digest.
 *
 * Why: the pin was hand-copied into each of those places and drifted (docs advertised exporter 0.18.1 while the
 * stacks ran 0.19.1, deployments ran 0.9.0), so an operator copying a doc ran an image nobody tested. The compose
 * default is the pin because it is what a stack runs when the operator sets nothing.
 *
 * Usage: bun scripts/validate/companion-image-pins.ts   (exit 1 lists each drifted file:line with the fix)
 */
import { Glob } from "bun";
import { workingTreeTrackedFiles } from "../utils/git-files";
// aza-pg's own image is not a companion (see OWN_IMAGE).
import { OWN_IMAGE, pinnedImages, stackDefaultImages } from "../utils/stack-images";
const SCANNED = [
  "stacks/*/.env.example",
  ".env.example",
  "docs/**/*.md",
  "scripts/test/**/*.ts",
  "deployments/**/*",
  ".claude/commands/update.md",
];

interface Pin {
  ref: string; // tag@sha256:…
  source: string;
}

const pins = new Map<string, Pin>(); // repository (registry prefix stripped) → pin
const problems: string[] = [];

// Registries hosting the same image name (quay.io mirrors prometheuscommunity) count as the same repository.
const bareRepo = (repo: string) => repo.replace(/^(docker\.io|quay\.io|ghcr\.io)\//, "");

for (const { file, service, ref: fallback } of await stackDefaultImages()) {
  if (!fallback || fallback.startsWith(OWN_IMAGE)) continue;
  const m = fallback.match(/^([^:@\s]+):([^@\s]+)@(sha256:[0-9a-f]{64})$/);
  if (!m) {
    problems.push(
      `${file}: service ${service} default image "${fallback}" is not pinned; write repo:tag@sha256:<digest> (docker buildx imagetools inspect repo:tag prints the digest)`
    );
    continue;
  }
  const repo = bareRepo(m[1]!);
  const ref = `${m[2]}@${m[3]}`;
  const known = pins.get(repo);
  if (known && known.ref !== ref) {
    problems.push(
      `${file}: service ${service} pins ${repo}:${ref}, but ${known.source} pins ${repo}:${known.ref}; every stack must pin the same image`
    );
  } else if (!known) {
    pins.set(repo, { ref, source: `${file} (${service})` });
  }
}
if (pins.size === 0) {
  problems.push(
    "no pinned companion image found in stacks/*/compose.yml; the compose parse or the pattern broke"
  );
}

const workingFiles = new Set(await workingTreeTrackedFiles());
const scanned = new Set<string>();
for (const pattern of SCANNED) {
  for await (const file of new Glob(pattern).scan({ cwd: ".", dot: true })) {
    if (workingFiles.has(file)) scanned.add(file);
  }
}

for (const file of [...scanned].sort()) {
  const lines = (await Bun.file(file).text()).split("\n");
  lines.forEach((line, index) => {
    for (const [repo, pin] of pins) {
      const escaped = repo.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
      // A version-shaped tag only: placeholders such as vX.Y.Z or <tag> are instructions, not pins.
      const re = new RegExp(
        `(?:[a-z0-9.-]+\\.[a-z]+/)?${escaped}:(v?[0-9][A-Za-z0-9._-]*)(@sha256:[0-9a-f]{64})?`,
        "g"
      );
      for (const m of line.matchAll(re)) {
        const found = `${m[1]}${m[2] ?? ""}`;
        if (found !== pin.ref) {
          problems.push(
            `${file}:${index + 1}: ${repo}:${found} differs from the pin ${repo}:${pin.ref} in ${pin.source}; write the pinned tag@digest here (or change the pin in every stacks/*/compose.yml first)`
          );
        }
      }
    }
  });
}

// Tool images (scripts/, .github/) have one runner each, which owns the pin: a second pin or install of the same tool
// drifts unseen. The release gate once ran trivy-action, which installs its own default Trivy (v0.70.0) from release
// binaries, while security:scan ran the pinned 0.76.2 — so the gate and the local check could disagree.
const toolFiles = [...workingFiles].filter(
  (f) => f.startsWith("scripts/") || f.startsWith(".github/")
);
const toolPins = new Map<string, Set<string>>();
for (const { repo, files } of await pinnedImages(toolFiles))
  for (const f of files) toolPins.set(repo, (toolPins.get(repo) ?? new Set()).add(f));
for (const [repo, files] of toolPins)
  if (files.size > 1)
    problems.push(
      `${repo} is pinned in ${[...files].join(", ")}; keep one runner script owning the pin and call it from the others (as scripts/security/trivy.ts does for Trivy)`
    );
for (const file of toolFiles.filter((f) => f.startsWith(".github/")))
  if (/aquasecurity\/(trivy-action|setup-trivy)/.test(await Bun.file(file).text()))
    problems.push(
      `${file}: aquasecurity/trivy-action and setup-trivy install their own Trivy from release binaries; run \`bun scripts/security/trivy.ts <image> --gate\` instead (AGENTS.md "Security Scanner Resilience")`
    );

if (problems.length > 0) {
  console.error(`Companion image pins drifted:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  process.exit(1);
}
console.log(
  `Companion image pins consistent: ${[...pins].map(([r, p]) => `${r}:${p.ref.split("@")[0]}`).join(", ")} across ${scanned.size} files`
);
