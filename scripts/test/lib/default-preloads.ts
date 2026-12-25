import { getDefaultSharedPreloadLibraries } from "../../config-generator/manifest-loader";
import { MANIFEST_ENTRIES } from "../../extensions/manifest-data";

// A suite adding an optional library starts from this list, so it keeps the image's hook order.
export const defaultPreloads = getDefaultSharedPreloadLibraries({ entries: MANIFEST_ENTRIES });
