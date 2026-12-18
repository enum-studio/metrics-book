/**
 * Imports nothing, so plain node loads it: apps/web/scripts/check-ui.ts does,
 * and node does not resolve this package's .js paths to its .ts files.
 */
export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
