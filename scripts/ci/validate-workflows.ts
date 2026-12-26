#!/usr/bin/env bun
/**
 * Workflow mistakes actionlint misses. publish.yml runs only for a release, so there each would surface mid-release:
 *
 * - a local action that does not exist, or a composite `run` step without the `shell` GitHub requires;
 * - a Nix tool flake.lock does not pin: it resolves at run time, so it can change under a release with no commit
 *   (nixpkgs-unstable's sbomnix stopped building mid-release).
 */

import path from "node:path";
import { parse } from "yaml";
import { error, success } from "../utils/logger";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");

type Step = { run?: string; uses?: string; shell?: string };
type Workflow = { jobs?: Record<string, { steps?: Step[] }>; runs?: { steps?: Step[] } };

// A URL (`github:o/r`, even at a tag) fetches that ref, and a bare name (`nixpkgs#x`) goes through the flake registry
// unless `--inputs-from .` maps it to flake.lock. Everything after `--` belongs to the program being run.
function unpinnedFlakeRef(line: string): string | undefined {
  if (!/\bnix\s/.test(line)) return undefined;
  const words = line.split(/\s+/).map((w) => w.replace(/^["']+|["']+$/g, ""));
  const end = words.indexOf("--");
  const nixArgs = end === -1 ? words : words.slice(0, end);
  const lockMapped = nixArgs.join(" ").includes("--inputs-from .");
  return nixArgs.find(
    (w) =>
      /^(github|gitlab|sourcehut|git\+\w+|https?|tarball\+\w+|flake):/.test(w) ||
      (/^[A-Za-z][\w-]*#/.test(w) && !lockMapped)
  );
}

const problems: string[] = [];
let checked = 0;
for (const pattern of [".github/workflows/*.yml", ".github/actions/*/action.yml"]) {
  for (const file of new Bun.Glob(pattern).scanSync({ cwd: REPO_ROOT, dot: true })) {
    const { jobs = {}, runs }: Workflow = parse(await Bun.file(path.join(REPO_ROOT, file)).text());
    const steps = [
      ...Object.values(jobs).flatMap((job) => job.steps ?? []),
      ...(runs?.steps ?? []),
    ];
    for (const { run, uses, shell } of steps) {
      checked++;
      if (
        uses?.startsWith("./") &&
        !(await Bun.file(path.join(REPO_ROOT, uses, "action.yml")).exists())
      )
        problems.push(`${file}: ${uses}/action.yml does not exist`);
      if (runs && run && !shell)
        problems.push(`${file}: a composite run step needs \`shell: bash\``);
      const ref = run?.split("\n").map(unpinnedFlakeRef).find(Boolean);
      if (ref)
        problems.push(
          `${file}: \`${ref}\` is not pinned by flake.lock. Add the tool as a flake.nix input and run it with ` +
            "`nix run --inputs-from . <input>`, or use `--inputs-from . nixpkgs#<attr>` for a package from the locked nixpkgs."
        );
    }
  }
}
if (checked === 0) problems.push("No workflow steps found, so nothing was checked");
for (const problem of problems) error(problem);
if (problems.length > 0) process.exit(1);
success(`${checked} workflow steps: local actions exist, Nix tools are pinned`);
