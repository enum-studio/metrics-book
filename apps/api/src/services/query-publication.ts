import { setTimeout as delay } from "node:timers/promises";
import type { Pool } from "pg";
import type { Principal } from "../access/principal.js";
import { ServiceError, notFound } from "./service-error.js";

// A restored receipt can carry an XID from a different database history.
const writerIsLive = `case when publication_xid >= '3'::xid8 and publication_xid < pg_snapshot_xmax(pg_current_snapshot())
    then pg_xact_status(publication_xid) = 'in progress' else false end`;

/** Reserve a bounded background job across replicas. Contended callers finish synchronously. */
export async function reservePublication(
  pool: Pool,
  owner: Principal,
  bytes: number,
  deploymentBytes: number,
  insert: string,
  values: unknown[],
) {
  // Leave the final pool slot for credential checks and the synchronous query.
  if (
    pool.waitingCount ||
    pool.idleCount + pool.options.max - pool.totalCount <= 1
  )
    return false;
  const receipt = await pool.connect().catch(() => undefined);
  if (!receipt) return false;
  let destroy = false;
  try {
    await receipt.query("begin");
    await receipt.query("set local statement_timeout='2s'");
    const locked = await receipt.query<{ admitted: boolean }>(
      "select pg_try_advisory_xact_lock(hashtext('metrics_book.query_result_handoff')) as admitted",
    );
    if (!locked.rows[0]?.admitted) {
      await receipt.query("rollback");
      return false;
    }
    // A fresh snapshot under the lock includes every previously admitted writer.
    const admission = await receipt.query<{ ok: boolean }>(
      `select count(*) < 4 and count(*) filter(where principal_kind=$1 and principal_id=$2) < 1 and
         coalesce(sum(bytes),0) + $3 <= $4 as ok from query_result where publication_xid is not null
         and ${writerIsLive}`,
      [owner.kind, owner.id, bytes, deploymentBytes],
    );
    const admitted = admission.rows[0]?.ok === true;
    if (admitted) await receipt.query(insert, values);
    await receipt.query("commit");
    return admitted;
  } catch (error) {
    try {
      await receipt.query("rollback");
    } catch {
      destroy = true;
    }
    throw error;
  } finally {
    receipt.release(destroy);
  }
}

const waiters = new Map<string, number>();
let waiting = 0;
const preparing = () =>
  new ServiceError(
    503,
    "result_pending",
    "The result is being prepared. Retry this link shortly.",
    1,
  );
const interrupted = () =>
  new ServiceError(
    409,
    "result_publication_failed",
    "The result could not be published. Run the query again.",
  );

/** Poll using short queries so waiting readers cannot occupy the writer pool. */
export async function waitForPublication(
  pool: Pool,
  id: string,
  owner: Principal,
  signal?: AbortSignal,
) {
  const key = owner.kind + ":" + owner.id;
  const count = waiters.get(key) ?? 0;
  if (waiting >= 32 || count >= 4) throw preparing();
  waiting++;
  waiters.set(key, count + 1);
  try {
    const until = performance.now() + 4000;
    let pause = 25;
    for (;;) {
      signal?.throwIfAborted();
      const {
        rows: [result],
      } = await pool.query<{
        ready: boolean;
        alive: boolean;
        within_deadline: boolean;
      }>(
        `select publication_xid is null as ready,
                ${writerIsLive} as alive,
                created_at > clock_timestamp()-interval '20 seconds' as within_deadline
         from query_result where id=$1 and principal_kind=$2 and principal_id=$3 and (expires_at>now() or (publication_xid is not null and created_at > now()-interval '15 minutes'))`,
        [id, owner.kind, owner.id],
      );
      if (!result) throw notFound("not_found");
      if (result.ready) return;
      if (!result.alive) throw interrupted();
      if (!result.within_deadline) {
        const failed = await pool.query<{ interrupted: boolean }>(
          "select interrupt_overdue_query_result($1,$2,$3) as interrupted",
          [id, owner.kind, owner.id],
        );
        if (failed.rows[0]?.interrupted) throw interrupted();
        // Its writer or another reader holds the row at this moment. Whichever
        // it is, its commit or rollback decides, so this reader looks again.
      }
      if (performance.now() >= until) throw preparing();
      await delay(pause, undefined, { signal });
      pause = Math.min(250, pause * 2);
    }
  } finally {
    waiting--;
    const remaining = (waiters.get(key) ?? 1) - 1;
    if (remaining) waiters.set(key, remaining);
    else waiters.delete(key);
  }
}
