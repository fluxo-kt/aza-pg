#!/usr/bin/env bun
/**
 * Pre-commit hook: auto-fix and stage the fixes, then run the fast checks.
 *
 * 1. Auto-regenerate if manifest-data.ts changed
 * 2. Auto-fix linting issues (bun lint --fix, type-aware via bunfig.toml)
 * 3. Auto-format code (bun fmt)
 * 4. Auto-format SQL files (sql-formatter)
 * 5. Auto-stage all fixes
 * 6. Run `bun run validate`; fail the commit if it fails
 *
 * It also fails before fixing when a file it would restage has unstaged changes, which restaging would commit unseen.
 */

import { $ } from "bun";
import { basename } from "node:path";
import { GENERATED_FILES } from "./generated-files";
import { isScript, stagedChanges } from "./utils/git-files";
import { error, info, warning } from "./utils/logger";

/**
 * Stage files after auto-fixing
 */
async function stageFiles(files: string[]): Promise<void> {
  if (files.length === 0) return;
  await $`git --literal-pathspecs add -- ${files}`;
  // Under `git commit --only -- <paths>` this hook stages into a temporary candidate index (next-index-*.lock): the
  // fixes reach the commit, but git then writes the real index from the pre-hook bytes, leaving every fixed file
  // differing from HEAD in the index. git holds the real index's lock for the whole hook and renames it into place
  // when the commit lands, so staging into that lock too keeps the real index equal to the commit. The path comes
  // from --git-dir: `git rev-parse --git-path index` answers with $GIT_INDEX_FILE, the candidate, inside a hook.
  if (basename(Bun.env.GIT_INDEX_FILE ?? "").startsWith("next-index-")) {
    const gitDir = (await $`git rev-parse --git-dir`.text()).trim();
    await $`git --literal-pathspecs add -- ${files}`.env({
      ...Bun.env,
      GIT_INDEX_FILE: `${gitDir}/index.lock`,
    });
  }
}

/**
 * Files whose working copy differs from what is staged. The fixers rewrite working copies and `git add` them back,
 * which stages the WHOLE working copy: a partially staged file, or another person's unfinished edit sitting in it,
 * would land in this commit unseen. Under `git commit --only -- <paths>` git hands the hook a temporary index
 * holding exactly those paths' working copies, so the paths named there never show up here.
 */
async function withUnstagedChanges(files: string[]): Promise<string[]> {
  if (files.length === 0) return [];
  const out = await $`git --literal-pathspecs diff --name-only -z -- ${files}`.text();
  return out.split("\0").filter(Boolean);
}

/**
 * Main pre-commit logic
 */
async function preCommit(): Promise<void> {
  const { paths, blobs: before } = await stagedChanges();
  if (!paths.length) {
    info("No staged files to check");
    return;
  }

  const filesToRestage: string[] = [];
  const stagedFiles = [...before.keys()];
  const manifestStaged = before.has("scripts/extensions/manifest-data.ts");

  // Checked before any fixer writes: afterwards every fixed file differs from its staged copy.
  const unstaged = await withUnstagedChanges(
    manifestStaged ? [...stagedFiles, ...GENERATED_FILES] : stagedFiles
  );
  if (unstaged.length > 0) {
    throw new Error(
      `these files have changes that are not staged, and this hook's auto-fix would commit them too:\n` +
        unstaged.map((f) => `  ${f}`).join("\n") +
        `\nCommit finished files whole with: git commit --only -m "<message>" -- <files>` +
        (manifestStaged
          ? `\nA generated file listed here means its manifest change and the \`bun run generate\` output must be committed together.`
          : "")
    );
  }

  // 1. Check if manifest-data.ts changed → auto-regenerate everything
  if (manifestStaged) {
    try {
      await $`bun run generate`.quiet();
      // Stage all generated files (imported from generated-files.ts - single source of truth)
      await stageFiles([...GENERATED_FILES]);
    } catch (err) {
      error("❌ Failed to regenerate artifacts", err);
      throw err;
    }
  }

  // 2. Auto-fix linting issues
  const targets = stagedFiles.map((file) => `./${file}`);
  const lintableFiles = targets.filter(isScript);

  if (lintableFiles.length > 0) {
    try {
      await $`bun run lint:ts:fix ${lintableFiles}`.quiet();
      filesToRestage.push(...lintableFiles);
    } catch (err) {
      // bun lint --fix doesn't fail on unfixable issues, so this is a real error.
      warning("⚠️  Some linting issues couldn't be auto-fixed", err);
    }
  }

  // 3. Auto-format code
  const formattableFiles = [
    ...lintableFiles,
    ...targets.filter((file) => /\.(json|md|ya?ml)$/.test(file)),
  ];

  if (formattableFiles.length > 0) {
    try {
      await $`bun run fmt:write --no-error-on-unmatched-pattern ${formattableFiles}`.quiet();
      filesToRestage.push(...formattableFiles);
    } catch (err) {
      error("❌ Failed to format code", err);
      throw err;
    }
  }

  // 3.5. Auto-format SQL files
  const sqlFiles = targets.filter((f) => f.endsWith(".sql"));

  if (sqlFiles.length > 0) {
    try {
      await $`bun scripts/format-sql.ts --write ${sqlFiles}`.quiet();
      filesToRestage.push(...sqlFiles);
    } catch (err) {
      warning("⚠️  Some SQL files couldn't be auto-formatted", err);
    }
  }

  // 4. Re-stage all auto-fixed files
  if (filesToRestage.length > 0) {
    await stageFiles([...new Set(filesToRestage)]); // deduplicate
  }
  // The one success line: which committed files the hook changed, from staged blob ids, so it never claims a fix
  // that did not happen (committers, agents especially, may not read the diff).
  const after = filesToRestage.length || manifestStaged ? (await stagedChanges()).blobs : before;
  const fixed = stagedFiles.filter((f) => before.get(f) !== after.get(f));
  if (fixed.length > 0) info(`hook fixed and staged: ${fixed.join(" ")}`);

  // The fast checks a commit can turn red run here, so a failure stops here, not in CI after a push. They run after the fixes,
  // so nothing the hook can fix blocks the commit. They read the working tree, not the commit candidate: another
  // person's unfinished file can fail them, and a file missing from the commit can pass (CI's validate:all sees it).
  // shellcheck and yamllint stay in validate:all.
  // `--staged`: lint/format take only the staged files, and checks declaring `affects` run only when a staged path
  // can change their verdict (a git hook spends work only on what the commit carries).
  // Output is kept and shown only on failure: a hook that prints every passing check on every commit trains
  // everyone to stop reading it. One pipe for both streams keeps the check's lines in order.
  const validate = Bun.spawn(["sh", "-c", "exec bun scripts/validate.ts --staged 2>&1"], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const [report, code] = await Promise.all([new Response(validate.stdout).text(), validate.exited]);
  if (code !== 0) {
    process.stderr.write(report);
    // Exit directly: a thrown Error makes Bun print this file's source around the throw, burying the check's output.
    error(
      "Commit blocked: `bun run validate` failed. Fix the check named above, then commit again."
    );
    process.exit(1);
  }
}

// Run and exit with appropriate code
try {
  await preCommit();
  process.exit(0);
} catch (err) {
  error("❌ Pre-commit failed", err);
  process.exit(1);
}
