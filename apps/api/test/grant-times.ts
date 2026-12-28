/**
 * When a test's grant starts and ends. One clock read: with two, a grant of one hour
 * is a millisecond too long whenever the clock ticks between them, and is refused.
 */
export function grantTimes(lifetimeMs: number): {
  issuedAt: number;
  expiresAt: number;
} {
  const issuedAt = Date.now();
  return { issuedAt, expiresAt: issuedAt + lifetimeMs };
}
