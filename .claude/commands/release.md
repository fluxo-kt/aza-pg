---
name: /release
description: Squash dev commits into a single release commit on the release branch
argument-hint: (optional notes or version override)
id: p-release
category: project
tags: [project, release]
---

# /release

You are executing a **deterministic release squash** for the aza-pg project.

The Anchor Merge pattern: granular dev commits → squashed single mega-commit on `release`.
Dev's anchor merge ensures `git merge --squash dev` applies ONLY the net delta.
Release and main must point to the same verified commit. See Phase 6 for publication.
**Always work from `release`, never from `main`** — `main` is kept in sync by push, not by running /release on it.

OPTIONAL NOTES / VERSION OVERRIDE: $ARGUMENTS

---

## ⚠️ GUARDRAILS — Read Before Every Execution

Before proceeding, fix guidance that missed a decision in its auto-loaded owner and here. Preserve all work. This procedure grants no authority to switch branches, merge, publish, push or move refs. Require Art's explicit instruction for each such operation, including the anchor merge and its push.

1. Compare the last released product with the candidate. Exclude intermediate changes.
2. Keep internal work out of CHANGELOG and release notes. The commit body may describe it after the delivered effects.
3. **⚠️ No phantom entries**: Don't claim fixes for things not broken in the LAST RELEASED version.
4. **⚠️ `pgdg13` = Debian 13 (Trixie)**, NOT PostgreSQL 13: manifests of the Debian-built releases carry it.
5. **⚠️ `bun install` AFTER squash BEFORE validation** — stale node_modules cause false validation failures AND broken pre-commit hook regeneration.
6. **⚠️ NEVER compare tree hashes after CHANGELOG edits** — trees diverge by design (that's the point).
7. Stage only explicitly named files of the release after reviewing their full diff.
8. **⚠️ NEVER use `--no-verify` or `--no-gpg-sign`** — fix the root cause.
9. Compare runtime versions to canonical pins. A prefix match can accept a different version.
10. **⚠️ NEVER `git merge dev` (without `--squash`) on main/release** — this creates a merge commit and permanently pollutes the linear history. The ONLY allowed mechanism is `git merge --squash dev`.

---

## Phase 0: Pre-Flight (All Must Pass — Fail Fast)

```bash
bun scripts/release/preflight.ts
```

It refuses (exit 1, naming the fix) unless HEAD is `release` with a clean tree, local `dev` contains `origin/dev`, dev's newest Anchor Merge has the release HEAD as its second parent, and dev has commits after it. Its header gives the reasons. On success it prints `ANCHOR`, `DEV_SQUASH_TIP`, `RANGE`, the commit list and the deduplicated co-author trailers: Phases 1–4 use those values, so keep its output.

Use the printed `ANCHOR` and `DEV_SQUASH_TIP` as shell variables for the commands below. Copy only those assignments. Never evaluate commit text as shell input.

If another branch is checked out, ask Art to run `! git switch release` in aza-pg. The shared-checkout hook reserves switches for him. Resume when preflight sees the clean release branch.

### 0.8 — Everything the image ships is current

Run `bun scripts/check-current.ts --release --rev "$DEV_SQUASH_TIP"` once on the preflight revision. Skip disabled extensions here because they do not ship. Exit 1 means something is due, 2 means unknown. Resolve either before releasing. Checking the release checkout instead reads the old pins. Use the report for the automated pre-flight items and perform the additional checks in [the update procedure](update.md#pre-flight-additional-checks-mandatory) against the same revision. Recheck expiring age holds before publishing.

---

## Phase 1: Analyse Net Delta

The commits being squashed are the preflight's commit list; `$ANCHOR` below is its `ANCHOR`.

### 1.2 — Categorise changes (consumer-visible)

Scan the diff for consumer-visible changes. Look at:

```bash
git diff "$ANCHOR..$DEV_SQUASH_TIP" --stat
git diff "$ANCHOR..$DEV_SQUASH_TIP" -- scripts/extensions/manifest-data.ts flake.nix flake.lock nix/ stacks/ deployments/ docker/postgres/
```

**Categorise into**:
- **Consumer-visible** (extensions added/updated/removed, PG version changes, API/behaviour changes, security fixes)
- **Compose deployments** (operator-visible changes to the shipped stacks and examples)
- **Internal work** (exclude from the changelog and release notes, including tests, CI and build tools)

---

## Phase 2: CHANGELOG Audit & Optimisation

Review dev's CHANGELOG (`[Unreleased]` section) against the net delta from Phase 1.

```bash
git show "$DEV_SQUASH_TIP:CHANGELOG.md"
```

**Audit rules**:

1. **Consumer-first ordering**: Follow docs/CHANGELOG-RULES.md. Move every Compose-only bullet to the final `### Compose deployments` section. Check the rendered release notes: an image-only upgrade must show none of those bullets under “What’s Changed”.
2. **Net-delta only**: If X went v1→v2→v3 during dev, entry must say "v1→v3"
3. **Cancellation**: Entries added then reverted = omit entirely
4. **Delivered effects only**: Remove internal work and any bullet without a concrete change for users of the released product.
5. **Cross-validation**: Check bundled extension versions against the manifest diff, PostgreSQL and runtime libraries against the locked build, and companion versions against the shipped Compose diff. Use the two release revisions for each comparison.
6. **No phantoms**: Don't claim fixes for things not broken in the last released version
7. **`[Unreleased]` holds only this release.** Each release commit carries its own dated section (Phase 4.4), so everything under `[Unreleased]` on dev is new since the newest `## [v…]` heading.
8. **Re-measure every number** in `[Unreleased]` (image size, store paths, MB added) on the image being released: each was measured when its entry was written, and any later closure change makes it false in a section that freezes at release. Quote image sizes exactly as `docker images` prints them (decimal MB), never converted to 1024-based units: an operator checking with the same tool must see the same number.

Write down the specific CHANGELOG edits needed. You will apply them in Phase 4.4 AFTER the squash.

---

## Phase 3: Prepare Commit Message

### 3.1 — Derive title

Scan categorised changes from Phase 1:

- **Any extension version bumps or new features** → type: `feat`
- **All changes are bug fixes** → type: `fix`
- **Only tooling/CI/deps** → type: `chore`

Scope: `feat(postgres)` for features/upgrades, `fix(postgres)` for bugfix-dominated, `chore(release)` for maintenance-only.

Title should name the 1-2 most impactful consumer-visible changes (e.g., "upgrade PG 18.1→18.3, TimescaleDB 2.24→2.25"). **Max 72 chars total.**

Machine-verify before proceeding: `echo -n "TYPE(SCOPE): your title here" | wc -m` must output ≤ 72.

### 3.2 — Draft full commit message

Format (from reference commits `33c3c24`, `0d94637`):

```text
TYPE(SCOPE): concise consumer-first title (max 72 chars)

- Consumer-visible change 1 (extensions, features, security)
- Consumer-visible change 2
- Build/reliability fix (brief, only if user-impacting)
- Infrastructure: 1-line if relevant
- Development: 1-line summary of tooling/test changes

FIRST_SHORT..LAST_SHORT

Co-Authored-By: Name <email>
Co-Authored-By: Current Agent <agent@example.com>
```

Rules:
- Body bullets: consumer-visible first, then build, infra, dev
- Blank line before hash range
- Blank line before Co-Authored-By block
- Always include the current agent co-author identity from `AGENTS.md`
- Deduplicate co-authors case-insensitively; add the current agent if not already present

Write the complete message now with ALL actual values filled in (no UPPERCASE placeholders — replace them all). You will copy this exact text into the HEREDOC in Phase 4.7, replacing the template lines entirely.

---

## Phase 4: Execute Squash

> **CRITICAL SEQUENCE** — do not reorder steps.

### 4.1 — Squash dev onto current branch

```bash
# The preflight's DEV_SQUASH_TIP, not the moving dev ref: the Dev-Squash-Tip trailer then names exactly what was squashed.
git merge --squash "${DEV_SQUASH_TIP:?Use the preflight revision}"
```

Compare the staged tree with the preflight tip before applying release edits. On a conflict or mismatch stop and preserve both sides (see [Stopping a release](#stopping-a-release)).

Verify changes were staged (should not be empty once the preflight passed):

```bash
STAGED_STAT=$(git diff --cached --stat)
if [[ -z "$STAGED_STAT" ]]; then
  echo "ABORT: git merge --squash dev produced no staged changes."
  echo "       Inspect the preflight range with git log --oneline $ANCHOR..$DEV_SQUASH_TIP"
  exit 1
fi
echo "$STAGED_STAT"
```

### 4.2 — Sync node_modules to dev's packages

```bash
bun install
```

This syncs `node_modules` to dev's `bun.lock` (dev may have updated TypeScript, sql-formatter, etc.).
The `postinstall` script also installs bun-git-hooks.

Re-stage `bun.lock` in case `bun install` reformatted it (bun may canonicalise JSONC format):

```bash
git add bun.lock
```

### 4.3 — Run validation

```bash
bun run validate:all
```

**If validation fails** — categorise and handle:

**Auto-fixable** (fix, proceed):
For formatting, generated outputs or CHANGELOG errors, fix the affected paths, inspect each diff and stage only those named files. Repeat validation on the corrected candidate.
Trace other failures to the exact candidate, install and environment before attributing them to dev. Stop publication until the correction passes.

### 4.4 — Apply CHANGELOG optimisations

Re-read `CHANGELOG.md` as it now is in the working tree (dev's version after squash), compare against what you planned in Phase 2, then apply the specific edits identified there. Then date the release in this commit:

```bash
bun scripts/release/date-changelog.ts   # prints the tag, e.g. v18.6-202611101530
git add -- CHANGELOG.md
```

publish.yml names the tag and builds the GitHub notes from that newest `## [v…]` heading, and refuses a name already tagged on another commit. A redone squash takes dev's CHANGELOG afresh, so run the script again.

### 4.5 — Apply any other release-time fixes

If doc cleanup, formatting, or other minor fixes are needed:
- Make the edits now
- Review the diff, stage only named files and repeat checks whose inputs changed.

These changes are squashed into the same mega-commit. The anchor merge will propagate them back to dev.

### 4.6 — Verify staged files look correct

```bash
git diff --cached --stat
```

**Expected to see**: manifest changes, CHANGELOG, generated files, bun.lock (if reformatted), any Phase 4.5 edits.
**Flag as unexpected**: any source files (`scripts/`, `docker/`) that shouldn't have changed, unrecognised config files.
Note: `bun.lock` diff is normal if bun's format changed across versions.

### 4.7 — Commit

The `Dev-Squash-Tip` trailer records the commit Phase 4.1 squashed, so `anchor-merge.ts` can refuse to anchor over dev commits the release lacks.

**IMPORTANT**: The `'COMMIT_EOF'` single-quoted HEREDOC disables variable expansion. You MUST write all values literally. Replace every placeholder with actual values from the preflight and Phase 3:
- `TYPE` → actual type from Phase 3.1 (e.g., `feat`)
- `SCOPE` → actual scope (e.g., `postgres`)
- `title here` → actual title from Phase 3.2 (max 72 chars including `TYPE(SCOPE):` prefix)
- `change 1`, `change 2` → actual body bullets from Phase 3.2
- `FIRST_SHORT..LAST_SHORT` → the preflight's `RANGE` (e.g., `6a979fa..b111f5a`)
- `DEV_SQUASH_TIP` → the preflight's full `DEV_SQUASH_TIP`
- `Co-Authored-By: Name <email>` → the preflight's co-authors (one line per author)

Name every staged path literally after `--`: the commit guard refuses a commit without a pathspec, and reads paths only from the command line, so `--pathspec-from-file` is refused too. `git diff --cached --name-only --no-renames` lists them, both sides of a rename included.

```bash
# Message from the HEREDOC on stdin; never --no-verify; never --no-gpg-sign
git commit --only -F - -- PATH_1 PATH_2 … <<'COMMIT_EOF'
TYPE(SCOPE): title here

- change 1
- change 2

FIRST_SHORT..LAST_SHORT

Dev-Squash-Tip: DEV_SQUASH_TIP
Co-Authored-By: Name <email>
Co-Authored-By: Current Agent <agent@example.com>
COMMIT_EOF
```

Then `git diff --cached --quiet` must succeed: a path missing from the list stays staged and is not released.

**If commit fails due to signing** (SSH key not available):
- Ask user: `eval "$(ssh-agent -s)" && ssh-add`
- NEVER use `--no-gpg-sign` or touch git config

**Pre-commit hook interaction** (expected behaviour):
- Hook detects `manifest-data.ts` in staged files → runs `bun run generate`
- Auto-stages regenerated files
- Runs `bun lint --fix` and `bun fmt` on staged files
- Auto-stages fixes, then runs `bun run validate`; a failing check blocks the commit
- This is HELPFUL — provides additional safety. Requires `bun install` (Phase 4.2) to have run first.

---

## Phase 5: Verification

### 5.1 — Scope of changes vs dev

```bash
git diff "$DEV_SQUASH_TIP" HEAD --name-status
```

**Expected to differ**: `CHANGELOG.md` (always, by design), `bun.lock` (if bun reformatted), any files edited in Phase 4.5.
**Flag as unexpected**: source files, scripts, Docker files, generated extension lists — these should be IDENTICAL to dev after squash.
Check for dev advancing separately before publication. The anchor refuses to overwrite later work.

Do NOT compare tree hashes — trees intentionally diverge after CHANGELOG edits.

### 5.2 — Linear history (machine-verified — no merge commit)

```bash
git log --oneline -3

# Machine check: HEAD must NOT be a merge commit (would have a second parent)
if git rev-parse HEAD^2 >/dev/null 2>&1; then
  echo "🚨 ERROR: HEAD is a merge commit! Release squash must produce a regular commit."
  echo "   This means git merge --squash was accidentally replaced with git merge."
  echo "Stop before publication. Inspect both parents and preserve the working tree. Do not reset."
  echo "   See guardrail 10. After undoing, re-run /release."
  exit 1
fi
echo "Linear history confirmed — HEAD is a regular commit. ✓"
```

### 5.3 — Final validation

Identify the commit with `git rev-parse HEAD`. Repeat full validation if the checked inputs changed. Verify release-specific edits and rerun affected image checks before publication.

---

## Phase 6: Publish the verified revision

Confirm the release commit and both target refs with Art. Use the authorized push in Appendix B only when explicitly requested. Verify both remote tips, then follow CI and publish for that revision. If a repair changed the tree, recheck it before publication. Never create a process-only commit just to finish a release.

After successful publication, anchor the exact released tree only when the merge and push are authorized. Later edits on release would diverge from that anchor.

---

## Appendix A: Anchor Merge (After Push + CI Pass)

Creates a merge commit on dev whose **tree** is forced to match the release branch's (including CHANGELOG optimisations, release-time fixes). Use git plumbing — regular `git merge <branch> --no-ff` produces the WRONG tree when release-time edits diverge from dev.

After publish succeeds, run only with explicit authorization to create the merge, move dev and push it:

```bash
bun scripts/release/anchor-merge.ts
```

It picks the v* tag on `origin/release`'s tip, refuses when `dev` holds commits the squash did not contain (the `Dev-Squash-Tip` trailer) or differs from `origin/dev`, builds the anchor with `git commit-tree`, moves `dev` without checking it out, and pushes it. Re-running after success does nothing. Every refusal names its fix; the script's header gives the reasons.

The anchor commit has:
- **Parent 1**: dev's tip (preserves dev history)
- **Parent 2**: the tagged release commit
- **Tree**: the released tree (anchored — hence "anchor merge")

The anchor merge's tree = release tree = dev's next starting point. Clean slate.

After verifying the anchor's parents, tree and pushed checks, ask Art to run `! git switch dev` in aza-pg and verify the resulting branch. The anchor script moves the ref without switching this checkout.

---

## Appendix B: main/release Branch Sync

GitHub's `workflow_run` triggered workflows always execute from the **default branch** (`dev`), regardless of which branch triggered the upstream CI. So the publish workflow runs `dev`'s `publish.yml`: a fix made only on `release` is silently bypassed until it is on `dev`. `main` mirrors `release`:

For an explicitly authorized push of both refs, verify the release tip first. Request an atomic update to avoid advancing only one ref.

```bash
git push --atomic origin refs/heads/release:refs/heads/release refs/heads/release:refs/heads/main
```

Only works if history is perfectly linear (fast-forward). If the push to `main` fails (rejected), investigate — do NOT force-push `main`.

---

## Stopping a release

After interruption, compare the index, working tree and branch tips with the recorded preflight inputs before resuming.

If stopping, preserve the index and working tree. Inspect staged, unstaged and untracked files against the preflight revision before agreeing on recovery. A clean preflight cannot establish ownership of later edits.

## Watching publish, and when it fails after the push

`publish.yml` runs from the default branch when CI on `release` succeeds. Keep [discovery and waiting](../../docs/BUILD.md#waiting-for-hosted-checks) for both stages in one process.

1. Select the `release` push CI run by branch and full SHA. The simultaneous `main` push shares that SHA but cannot trigger publication. Retain `databaseId,attempt` from the successful verdict.
2. Find `Publish from CI <ci-id> attempt <attempt>` by exact title in `gh run list --workflow publish.yml --event workflow_run --json databaseId,displayTitle`. Bound registration retries. Report missing or ambiguous matches. Follow only the matched ID. Its `headSha` identifies the default branch, not the release input.

If a transient failure clears and the same commit can ship, rerun the whole publish workflow with `gh run rerun <id>`. Cleanup runs after failures and can delete the testing images from successful jobs. A failed-jobs rerun can reuse their digest files after those images are gone.

If publish failed before tagging and needs a code or workflow fix, add a fix commit to the pushed release. Never re-squash: a second `git merge --squash` re-applies the whole release and conflicts on CHANGELOG.

1. Art runs `! git checkout dev`. Fix and commit there, then push dev: publish runs dev's publish.yml, so a workflow fix must be on `origin/dev` before CI on release finishes.
2. Art runs `! git checkout release`. Apply exactly dev's fix commits: `git cherry-pick --no-commit <first>^..<last>`, then commit them as one, its body ending `Dev-Squash-Tip: <dev tip, full SHA>`. The release then holds everything up to dev's tip, which is what that trailer claims and what `anchor-merge.ts` checks.
3. Push release and `release:main`; CI and publish run again, then Appendix A as usual.

---

## Key Design Decisions (Reference)

**Why `git merge --squash dev` over alternatives**:
- Cherry-pick range: fragile (intermediate conflicts that cancel in net delta)
- `git diff | git apply`: loses metadata, no conflict detection
- `git merge --squash dev`: applies NET diff directly, proper 3-way merge semantics
- Since anchor merge makes dev's tree match main's, `main..dev` = exactly the new work

**Why `bun install` is mandatory after squash**:
The squash brings dev's code (including updated `bun.lock`) into the index/working tree, but `node_modules` still reflects release branch's packages. Dev may have updated TypeScript, sql-formatter, etc. Without `bun install`, validation uses stale binaries and the pre-commit hook's `bun run generate` uses wrong packages.

