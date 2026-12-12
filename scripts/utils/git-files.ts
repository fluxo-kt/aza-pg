export async function workingTreeTrackedFiles(
  patterns: string[] = [],
  cwd = process.cwd()
): Promise<string[]> {
  // Git reports unstaged deletions as both cached and removed. Read their status in the same
  // inventory so checks can use disk contents without probing each path or requiring staging.
  const entries = new Set(
    (
      await Bun.$`git ls-files -z -t --cached --deleted -- ${patterns}`.cwd(cwd).quiet().text()
    ).split("\0")
  );
  const files: string[] = [];
  for (const entry of entries) {
    if (!entry.startsWith("H ")) continue;
    const file = entry.slice(2);
    if (!entries.has(`R ${file}`)) files.push(file);
  }
  return files;
}

export async function stagedChanges() {
  // Splitting renames gives both paths to dependency checks and one metadata/path pair
  // per record. NUL is the only delimiter Git forbids in a filename.
  const fields = (
    await Bun.$`git diff --cached --raw -z --no-renames --no-abbrev`.quiet().text()
  ).split("\0");
  const paths: string[] = [];
  const blobs = new Map<string, string>();
  for (let i = 0; i < fields.length - 1; i += 2) {
    const [, mode, , id] = fields[i]?.split(" ") ?? [];
    const path = fields[i + 1];
    if (!mode || !id || !path)
      throw new Error("Cannot read staged paths from git diff --cached --raw -z");
    paths.push(path);
    // Exclude deletions, symlinks and submodules. A fixer following a link edits another file.
    if (mode.startsWith("100")) blobs.set(path, id);
  }
  return { paths, blobs };
}

export const isScript = (file: string) => /\.[jt]sx?$/.test(file);
