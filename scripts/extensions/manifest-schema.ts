/**
 * Runtime validation schemas for extension manifest using ArkType.
 * This module provides regression type-safe validation for the extension
 * manifest structure defined in manifest-data.ts.
 *
 * @module manifest-schema
 */

import { type } from "arktype";

/**
 * Source specification schema - discriminated union for different source types.
 *
 * Supports three source types:
 * - builtin: Built-in PostgreSQL extension (no additional fields)
 * - git: Git repository with semantic version tag
 * - git-ref: Git repository with specific commit reference
 */
export const SourceSpecSchema = type({
  type: "'builtin'",
})
  .or({
    type: "'git'",
    repository: "string",
    tag: "string",
    "pgMajorTags?": "true",
  })
  .or({
    type: "'git-ref'",
    repository: "string",
    ref: "string",
  });

/**
 * Build system type - literal union of supported build systems.
 */
export const BuildKindSchema = type(
  "'pgxs'|'cargo-pgrx'|'timescaledb'|'autotools'|'cmake'|'meson'|'make'|'script'"
);

/**
 * Build specification schema - configuration for building extensions from source.
 *
 * Fields:
 * - type: Build system to use (required)
 * - subdir: Optional subdirectory within repository to build
 * - features: Optional Cargo feature flags (for cargo-pgrx builds)
 * - noDefaultFeatures: Disable default Cargo features (for cargo-pgrx builds)
 * - makeOptions: Optional make command-line assignments (for pgxs builds)
 * - patches: Optional unified-diff file names in docker/postgres/patches/, applied with git apply before building
 */
export const BuildSpecSchema = type({
  type: BuildKindSchema,
  "subdir?": "string",
  "features?": "string[]",
  "noDefaultFeatures?": "boolean",
  "makeOptions?": "string[]",
  "patches?": "string[]",
});

/**
 * Runtime specification schema - configuration for extension runtime behavior.
 *
 * Fields:
 * - sharedPreload: Whether extension requires shared_preload_libraries
 * - defaultEnable: Whether extension should be enabled by default
 * - preloadOnly: Whether extension is SQL-only schema (no CREATE EXTENSION support)
 * - preloadLibraryName: Library name in shared_preload_libraries (if different from extension name)
 * - preloadInComprehensiveTest: Include in comprehensive test preload (even if defaultEnable is false)
 * - notes: Optional runtime configuration notes for users
 */
export const RuntimeSpecSchema = type({
  "sharedPreload?": "boolean",
  "defaultEnable?": "boolean",
  "preloadOnly?": "boolean",
  "preloadLibraryName?": "string",
  "preloadInComprehensiveTest?": "boolean",
  "notes?": "string[]",
});

/**
 * Extension kind - literal union of valid extension types.
 */
export const ExtensionKindSchema = type("'extension'|'tool'|'builtin'");

/**
 * Complete manifest entry schema - validates a single extension catalog entry.
 *
 * Required fields:
 * - name: Unique extension identifier
 * - kind: Extension type (extension/tool/builtin)
 * - category: Extension category for organization
 * - description: Human-readable description
 * - source: Source specification (where to get the extension)
 *
 * Optional fields:
 * - displayName: Alternative display name
 * - build: Build configuration (required for non-builtin sources)
 * - runtime: Runtime behavior configuration
 * - dependencies: List of extension dependencies
 * - provides: List of features/extensions provided
 * - notes: General notes about the extension
 * - soFileName: Shared object file name when it differs from <name>.so; a tool shipping a server library names it here
 * - binaryPath: Absolute path of a CLI tool's executable (each enabled tool declares binaryPath or soFileName)
 * - postgresOwnedDirs: Directories a tool writes by default; created postgres-owned 0750 in the image
 * - nix: how flake.nix builds the entry (nixpkgs package to reuse, or link inputs for a generic build)
 * - enabled: Whether extension is enabled (defaults to true if not specified)
 */
export const ManifestEntrySchema = type({
  name: "string",
  "displayName?": "string",
  kind: ExtensionKindSchema,
  category: "string",
  description: "string",
  source: SourceSpecSchema,
  "build?": BuildSpecSchema,
  "runtime?": RuntimeSpecSchema,
  "dependencies?": "string[]",
  "provides?": "string[]",
  "notes?": "string[]",
  "soFileName?": "string",
  "binaryPath?": "string",
  "postgresOwnedDirs?": "string[]",
  "nix?": {
    "package?": "string",
    "inputs?": "string[]",
    "nativeInputs?": "string[]",
    "pgMajors?": "number[]",
    "mesonFlags?": "string[]",
    "bin?": "string[]",
    "postInstall?": "string",
    "buildUnshipped?": "boolean",
  },
  "enabled?": "boolean",
});

/**
 * Complete manifest schema - array of manifest entries.
 */
export const ManifestSchema = ManifestEntrySchema.array();

/**
 * Validates manifest data at runtime.
 *
 * @param data - Unknown data to validate as manifest
 * @returns Validated manifest data
 * @throws Error if validation fails with detailed error messages
 *
 * @example
 * ```typescript
 * try {
 *   const manifest = validateManifest(rawData);
 *   // manifest is now type-safe
 * } catch (error) {
 *   console.error('Manifest validation failed:', error.message);
 * }
 * ```
 */
export function validateManifest(data: unknown): ValidatedManifest {
  const result = ManifestSchema(data);
  if (result instanceof type.errors) {
    throw new Error(`Manifest validation failed:\n${result.summary}`);
  }
  return result;
}

/**
 * Validates build specification at runtime.
 *
 * @param data - Unknown data to validate as build spec
 * @returns Validated build specification
 * @throws Error if validation fails
 *
 * @example
 * ```typescript
 * const build = validateBuildSpec({
 *   type: "cargo-pgrx",
 *   patches: ["vectorscale-runtime-dispatch.patch"]
 * });
 * ```
 */
export function validateBuildSpec(data: unknown): ValidatedBuildSpec {
  const result = BuildSpecSchema(data);
  if (result instanceof type.errors) {
    throw new Error(`Build spec validation failed:\n${result.summary}`);
  }
  return result;
}

/**
 * Validates runtime specification at runtime.
 *
 * @param data - Unknown data to validate as runtime spec
 * @returns Validated runtime specification
 * @throws Error if validation fails
 *
 * @example
 * ```typescript
 * const runtime = validateRuntimeSpec({
 *   sharedPreload: true,
 *   defaultEnable: false
 * });
 * ```
 */
export function validateRuntimeSpec(data: unknown): ValidatedRuntimeSpec {
  const result = RuntimeSpecSchema(data);
  if (result instanceof type.errors) {
    throw new Error(`Runtime spec validation failed:\n${result.summary}`);
  }
  return result;
}

// Inferred types from ArkType schemas
export type ValidatedBuildSpec = typeof BuildSpecSchema.infer;
export type ValidatedRuntimeSpec = typeof RuntimeSpecSchema.infer;
export type ValidatedManifest = typeof ManifestSchema.infer;
