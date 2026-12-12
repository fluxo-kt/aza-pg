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
