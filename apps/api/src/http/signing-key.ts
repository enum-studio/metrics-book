import type { Auth } from "../auth/auth.js";

/**
 * Better Auth makes a signing key when its key set is read and there is none,
 * which on a fresh install any visitor to /api/auth/jwks can trigger, again
 * and again at once. So the api makes the key itself at start, before it
 * listens, through Better Auth's own endpoint so the private key is encrypted
 * under AUTH_SECRET as Better Auth does it. A key that exists is left alone.
 *
 * Instances that start together take an advisory lock for it, so the second
 * finds the first's key. The database is the backstop: jwks_one_live_key
 * refuses a second live key (drizzle/0013), so a path that skipped the lock
 * would fail and not add one.
 */
export async function ensureSigningKey(auth: Auth): Promise<void> {
  const holder = await auth.pool.connect();
  try {
    await holder.query(
      "select pg_advisory_lock(hashtext('metrics_book.signing_key'))",
    );
    await auth.api.getJwks();
  } finally {
    // Ending the session would release the lock too; this keeps the pool's
    // connection clean.
    await holder
      .query("select pg_advisory_unlock(hashtext('metrics_book.signing_key'))")
      .finally(() => {
        holder.release();
      });
  }
}
