/** The tag `bun run build` produces. */
export const DEFAULT_TEST_IMAGE = "aza-pg:pg19";

/** The image a suite tests: first positional argument, else --image=REF, else POSTGRES_IMAGE, else the local build. */
export function resolveImageTag({ argv = Bun.argv }: { argv?: string[] } = {}): string {
  return (
    argv.slice(2).find((arg) => arg && !arg.startsWith("-")) ||
    argv.find((arg) => arg.startsWith("--image="))?.slice("--image=".length) ||
    Bun.env.POSTGRES_IMAGE ||
    DEFAULT_TEST_IMAGE
  );
}

/** --container=NAME: run against this existing container instead of starting one. */
export function parseContainerName(argv: string[] = Bun.argv): string | undefined {
  return (
    argv.find((arg) => arg.startsWith("--container="))?.slice("--container=".length) || undefined
  );
}
