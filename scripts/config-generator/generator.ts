#!/usr/bin/env bun
/** Writes the two files that name the extensions a new database gets: the init script and the health check. */

import { join } from "node:path";
import { success } from "../utils/logger";
import { getDefaultEnabledExtensions, loadManifest } from "./manifest-loader";
import { generateExtensionsInitScript, healthcheckExtensions } from "./sql-generator";

const REPO_ROOT = join(import.meta.dir, "../..");
const IMAGE = join(REPO_ROOT, "docker/postgres");

const extensions = getDefaultEnabledExtensions(await loadManifest(REPO_ROOT));
await Bun.write(
  join(IMAGE, "docker-entrypoint-initdb.d/01-extensions.sql"),
  await generateExtensionsInitScript(extensions)
);
const template = await Bun.file(join(IMAGE, "healthcheck.sh.template")).text();
await Bun.write(
  join(IMAGE, "healthcheck.sh"),
  template.replace("{{EXPECTED_EXTENSIONS}}", () => healthcheckExtensions(extensions))
);
success("Generated 01-extensions.sql and healthcheck.sh");
