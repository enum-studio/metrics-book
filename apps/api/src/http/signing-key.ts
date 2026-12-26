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
  let failed = true;
  try {
    await holder.query(
      "select pg_advisory_lock(hashtext('metrics_book.signing_key'))",
    );
    await auth.api.getJwks();
    await holder.query(
      "select pg_advisory_unlock(hashtext('metrics_book.signing_key'))",
    );
    failed = false;
  } finally {
    // After an error the session ends, and the lock with it. A statement that ran
    // out of time may still hold the connection, so an unlock could be lost, and
    // the next instance would wait for the lock as long as this one lives.
    holder.release(failed);
  }
}
