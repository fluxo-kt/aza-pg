import { appendFile } from "node:fs/promises";

/** Sets a step output. A newline would end the value and start another output, so it is refused. */
export async function setGitHubOutput(key: string, value: string): Promise<void> {
  if (!Bun.env.GITHUB_OUTPUT)
    throw new Error("GITHUB_OUTPUT is not set: run this in a workflow step");
  if (value.includes("\n")) throw new Error(`Output ${key} contains a newline; encode it as JSON`);
  await appendFile(Bun.env.GITHUB_OUTPUT, `${key}=${value}\n`);
}
