/**
 * Error handling utilities
 */

/**
 * Extracts error message from unknown error value
 * @param err - Unknown error value (Error, string, or other)
 * @returns Error message string
 */
export function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
