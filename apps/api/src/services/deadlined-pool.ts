import type pg from "pg";
import { BoundedPool } from "./bounded-pool.js";

const DEADLINED = Symbol("deadlined pool");
export type DeadlinedPool = BoundedPool & { readonly [DEADLINED]: true };

/** A statement Postgres has not finished in this long is cancelled with 57014. */
export const STATEMENT_DEADLINE_MS = 5_000;
/**
 * The client's own deadline, a second later: a server that has stopped answering
 * cannot cancel anything, so the client gives up on the statement itself.
 */
export const CLIENT_DEADLINE_MS = 6_000;

/**
 * How long an idle connection stays open. pg's own default is 10 seconds, so a
 * reader's next page after a pause opened fresh connections, each with its own
 * scram-sha-256 sign-in and backend, on the request's audit and database calls:
 * 55 to 80 ms more per warm page read on a quiet host. Five minutes keeps them
 * open between a person's reads; each pool's max is unchanged, so the most
 * connections it can hold is the same as before.
 */
export const IDLE_CONNECTION_MS = 300_000;

/**
 * Keeps `count` of a pool's connections open however long they sit idle, and
 * opens them now. The idle timeout above still closes the rest, so a pool
 * holds `count` connections between reads and never more than its max. The
 * first read after a start, or after a quiet spell longer than the idle
 * timeout, then signs in to none of them. pg does not open a lost one again;
 * the next statement that needs it does.
 */
export async function keepOpen(pool: pg.Pool, count: number): Promise<void> {
  const floor = Math.min(count, pool.options.max);
  pool.options.min = floor;
  // Every connection that opened goes back, even when another failed: one
  // left checked out would shrink the pool for the life of the process.
  const opened = await Promise.allSettled(
    Array.from({ length: floor }, () => pool.connect()),
  );
  let failure: Error | undefined;
  for (const each of opened)
    if (each.status === "fulfilled") each.value.release();
    else
      failure ??=
        each.reason instanceof Error
          ? each.reason
          : new Error(String(each.reason));
  if (failure !== undefined) throw failure;
}

/** pg handles idle errors; a checked-out client's socket can fail between statements too. */
export function databasePool(config: pg.PoolConfig): BoundedPool {
  const pool = new BoundedPool({
    idleTimeoutMillis: IDLE_CONNECTION_MS,
    // A connection kept open across a network break is found dead by TCP
    // within a few minutes of idling, not by a request's statement deadline.
    // pg's own delay of 0 leaves the system's two hours.
    keepAlive: true,
    keepAliveInitialDelayMillis: 60_000,
    ...config,
  });
  function checkedOutError(this: pg.PoolClient, error: Error): void {
    // Keep the pool's existing logging and let pg reject work and discard the client on release.
    pool.emit("error", error, this);
  }
  pool.on("acquire", (client) => client.on("error", checkedOutError));
  pool.on("release", (_error, client) =>
    client.removeListener("error", checkedOutError),
  );
  return pool;
}

/**
 * A pool whose every statement has a deadline, for the calls a request waits on
 * (the audit write, the rate-limit count). A locked table or a stalled server
 * then fails the request, which is refused as unavailable, and does not hold it.
 */
export function deadlinedPool(
  connectionString: string,
  deadlineMs = STATEMENT_DEADLINE_MS,
  clientDeadlineMs = CLIENT_DEADLINE_MS,
  /** The most connections; pg's own default is ten. */
  max?: number,
): DeadlinedPool {
  const pool = databasePool({
    connectionString,
    connectionTimeoutMillis: 2_000,
    statement_timeout: deadlineMs,
    query_timeout: clientDeadlineMs,
    ...(max !== undefined && { max }),
  });
  return Object.assign(pool, { [DEADLINED]: true as const });
}
