#!/usr/bin/env bun
/**
 * Umbrella script: Regenerate all files from manifest
 *
 * Resolve the manifest before starting the generators that read it.
 */

import { spawn } from "bun";
import * as logger from "./utils/logger";
import { GENERATED_JSON_TO_FORMAT } from "./generated-files";

const phases = [
  [
    ["Manifest", "scripts/extensions/generate-manifest.ts"],
    ["Previous Image", "scripts/docker/generate-previous-image.ts"],
  ],
  [
    ["Configs", "scripts/config-generator/generator.ts"],
    ["Docs Data", "scripts/generate-docs-data.ts"],
    ["Markdown", "scripts/extensions/render-markdown.ts"],
    ["Workflow Config", "scripts/ci/generate-workflow-config.ts"],
    ["Entrypoint", "scripts/docker/generate-entrypoint.ts"],
    ["Image Contents", "scripts/docker/generate-image-contents.ts"],
  ],
] as const;

async function run(name: string, command: string[]): Promise<void> {
  logger.info(`Running ${name}...`);
  const proc = spawn(command, {
    stdout: "pipe",
    stderr: "pipe",
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  if (exitCode !== 0) {
    if (stderr) console.error(stderr);
    if (stdout) console.log(stdout);
    throw new Error(`${name} exited with code ${exitCode}`);
  }
}

async function main(): Promise<void> {
  logger.separator();
  console.log("  GENERATE ALL FILES");
  logger.separator();
  console.log();

  for (const phase of phases) {
    // Let sibling writers finish before the caller can clean up its scratch tree.
    const results = await Promise.allSettled(
      phase.map(([name, script]) => run(name, ["bun", script]))
    );
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }

  await run("Generated JSON formatting", [
    "bun",
    "fmt",
    "--no-script",
    ...GENERATED_JSON_TO_FORMAT,
  ]);

  logger.separator();
  logger.success("All files generated successfully");
  logger.separator();
}

main().catch((err) => {
  logger.error(`Generation failed: ${err}`);
  process.exit(1);
});
