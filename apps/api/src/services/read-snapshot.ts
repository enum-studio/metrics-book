import type { ReadPool } from "./catalog.js";
import type { Queryable } from "./freshness.js";
import { unavailable } from "./service-error.js";

/**
 * Runs one request's reads in one repeatable read, read only transaction, so
 * a job writing between them cannot mix two runs. A pool that cannot connect
 * answers 503, and a client that cannot roll back is not given back to the
 * pool.
 */
export async function readSnapshot<T>(
  pool: ReadPool,
  work: (db: Queryable) => Promise<T>,
): Promise<T> {
  let client: Awaited<ReturnType<ReadPool["connect"]>>;
  try {
    client = await pool.connect();
  } catch (cause) {
    throw unavailable(cause);
  }
  try {
    await client.query("begin isolation level repeatable read read only");
    return await work(client);
  } finally {
    await client.query("rollback").then(
      () => {
        client.release();
      },
      (cause: unknown) => {
        client.release(
          cause instanceof Error ? cause : new Error(String(cause)),
        );
      },
    );
  }
}
