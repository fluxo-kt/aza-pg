# Tooling

Which tools this project uses, why, and the procedures that go with them. Changing a choice in the table needs the maintainer's approval. Before adding a dependency, check that Bun does not already do the job.

| Job                    | Choice                                                                      | Not used, and why                                                                                                                       |
| ---------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Scripts, tests         | Bun with strict TypeScript (`.tool-versions`)                               | Node.js, ts-node, Jest, Vitest: Bun runs TypeScript and tests itself. The image contains no Bun                                         |
| Lint, format           | `bun lint` (`.oxlintrc.json`), `bun fmt` (`.prettierrc.json`)               | ESLint and the oxlint, oxfmt and Prettier packages: the pinned runtime has both, reading the same files                                 |
| Validation             | ArkType                                                                     | Zod: slower for the same job                                                                                                            |
| Git hooks              | bun-git-hooks (`git-hooks.config.ts`)                                       | Husky: built for Node.js                                                                                                                |
| SQL format             | sql-formatter (`scripts/format-sql.ts`)                                     | SQL linters (Squawk) judge migrations of live tables, which init scripts never make; the files run on a real server in every image test |
| Image build            | Nix (`flake.nix`)                                                           | A Dockerfile with a package manager: more in the image, and versions that move                                                          |
| Shell, YAML, workflows | actionlint and yamllint from the flake (`scripts/nix/tools.ts`), shellcheck | Host copies: CI and a laptop would run different versions                                                                               |

Calls to `bun lint` and `bun fmt` from tools and hooks pass `--no-script`, so a package script of the same name never replaces the built-in. For staged paths `bun fmt` also needs `--ignore-unknown --no-error-on-unmatched-pattern`: without them a commit with nothing to format is refused. Vendored pgflow SQL (`tests/fixtures/pgflow/`) stays as upstream ships it.

## Bun OSV install gate

Every `bun install` runs the scanner named in `bunfig.toml`, and each install site delays new releases by a day (`BUN_CONFIG_INSTALL_MINIMUM_RELEASE_AGE=86400`) against freshly published malicious ones.

A newly-published `warn`-level CVE in a transitive (even dev) dep makes the non-TTY install **exit 1**. Inspect the working-tree diff after failure; cancellation does not establish that earlier dependency edits were undone. Remediate **in this order**: (1) **`overrides`** in `package.json` to a patched version (first resort — actually removes the vuln); regenerate `bun.lock` (CI uses `--frozen-lockfile`). (2) Only when **unfixable** (no patched version exists), add to `.bun-osv.json` `{"ignore":[{"advisory":"CVE-…"|"package"+"range","reason":"…","expires":"<future ISO>"}]}` — `reason` + a **future** `expires` are mandatory (scanner treats missing/unparseable `expires` as permanent silent suppression). Every install site needs `BUN_OSV_SHOW_IGNORED="0"` in env (default re-emits ignored advisories as warn → cancels); already wired at `setup-bun`, the inline-install workflows, and `.1code/worktree.json` (non-CI worktree setup — inline `env BUN_OSV_SHOW_IGNORED=0 bun install`, since a JSON command array has no layered env). `scripts/security/validate-bun-osv.ts` (in `bun run validate`) refuses a missing scanner, an ignore without a reason or a future end date, and the environment variables that feed ignores from elsewhere. A site missing `BUN_OSV_SHOW_IGNORED` needs no check: its install fails, naming the ignored advisory. **Caveat**: the scanner is fail-open (OSV outage → install proceeds unscanned); the per-site `BUN_CONFIG_INSTALL_MINIMUM_RELEASE_AGE=86400` release-age delay is the backstop. Re-check the ignore file's format against the scanner source on any `bun-osv-scanner-extended` bump.

## Nix store cleanup

Before CI saves its Nix store, `scripts/nix/build-image.ts` roots everything the image ships, each package with all its outputs. Without the root the clean-up deletes finished extensions and the next small change recompiles them. Restoring only part of a package can make Nix reject a valid output check while rebuilding the missing parts.

## Image security scanners

Keep compiler bootstraps off the workflow lint path. When a patched Go release is ahead of nixpkgs, build the checkers from source with Go's checksum-pinned Linux distribution. Drop the override once nixpkgs supplies the patched compiler.

Run Trivy through `bun scripts/security/trivy.ts <image> [--gate] [flags]`. The wrapper uses the flake's Trivy output and shares its gate flags with `security:scan`. Use Trivy v0.69.3 or later. GitHub release binaries can disappear, actions can select their own version, and upstream scanner images add a distro whose fixes depend on the publisher. Run actionlint and yamllint from their flake outputs through `scripts/nix/tools.ts` for the same build in CI and locally.

The Trivy gate blocks fixable HIGH and CRITICAL vulnerabilities, HIGH and CRITICAL secrets, and scan failures. Trivy reads language packages in the Nix image. Use `scripts/security/vulnix-gate.ts` for the C libraries before pushing a release. Upgrade affected packages. Add an entry to `scripts/security/vulnix-whitelist.toml` only for a proven inapplicable or accepted finding. Record the evidence and include an expiration for accepted findings.

Publish uses `bun scripts/security/trivy.ts <image> --publish-sarif <file>` to derive the blocking verdict and the Security tab report from one scan. The report includes fixable vulnerabilities and secrets at all severities.

Use `bun run security:scan [REF]` to scan the released image and pinned tools against current feeds. It defaults to `origin/release`. For a local candidate, build it and pass `bun run security:scan HEAD aza-pg:pg19`. Repair scan failures before interpreting exposure. Keep static ignores out of the Trivy scan because they can hide later fixable regressions.
