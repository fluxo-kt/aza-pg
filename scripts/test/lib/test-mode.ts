import {
  getDefaultSharedPreloadLibraries,
  preloadLibraryName,
} from "../../config-generator/manifest-loader";
import { MANIFEST_ENTRIES } from "../../extensions/manifest-data";

export function detectTestMode() {
  const flag = Bun.argv.find((arg) => arg.startsWith("--mode="));
  const mode = flag?.slice("--mode=".length) ?? (Bun.env.TEST_MODE || "production");
  if (mode === "production" || mode === "regression") return mode;
  throw new Error(`Invalid ${flag ?? `TEST_MODE=${mode}`} (production | regression)`);
}

// Operator overrides must preserve the image generator's hook order.
export const defaultPreloads = getDefaultSharedPreloadLibraries({ entries: MANIFEST_ENTRIES });

export function preloadOverride(
  mode: ReturnType<typeof detectTestMode>,
  suite: "sql" | "interactions"
) {
  // Passing a computed default would mask a broken image. Only override for optional libraries.
  if (mode === "production") return [];
  const optional = MANIFEST_ENTRIES.filter(
    (entry) =>
      entry.enabled !== false &&
      entry.runtime?.sharedPreload &&
      !entry.runtime.defaultEnable &&
      (suite === "interactions" || entry.runtime.preloadInComprehensiveTest)
  ).map(preloadLibraryName);
  return ["-e", `POSTGRES_SHARED_PRELOAD_LIBRARIES=${[defaultPreloads, ...optional].join(",")}`];
}
