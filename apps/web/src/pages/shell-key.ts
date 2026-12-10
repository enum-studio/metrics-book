/**
 * The cache key the shell is kept under. It lives apart from `shellQuery`,
 * so a module that only reads the cached shell, as a block's links do, never
 * brings the shell request into the isolated page preview's bundle.
 */
export const shellQueryKey = ["pages", "shell"] as const;
