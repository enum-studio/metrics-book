import { randomUUID } from "node:crypto";
import pg from "pg";
import { superuserUrl } from "../database.js";

// Default CLI fixtures share query evidence with their callers. Restore only
// their access state, without weakening the database's sticky-admin constraint.
let lease:
  | { pool: pg.Pool; snapshot: string; anchor: string; count: number }
  | undefined;
const owned = new Set<string>();
let queue: Promise<void> = Promise.resolve();
function serial<T>(work: () => Promise<T>): Promise<T> {
  const result = queue.then(work);
  // The caller receives the rejection; later cleanup must still be able to run.
  queue = result.then(
    () => {},
    () => {},
  );
  return result;
}
const snapshotSql = `select jsonb_build_object(
  'assignments',coalesce((select jsonb_agg(to_jsonb(a) order by id) from access_assignment a),'[]'),
  'impersonations',coalesce((select jsonb_agg(to_jsonb(i) order by id) from access_impersonation i),'[]'),
  'state',(select to_jsonb(s) from access_state s where id))::text as snapshot`;

export function acquireSharedAccess() {
  return serial(async () => {
    if (lease) {
      if (lease.count === 0)
        throw new Error("Previous shared access restoration failed");
      lease.count++;
      return;
    }
    const pool = new pg.Pool({ connectionString: superuserUrl(), max: 1 });
    const anchor = `cli-anchor-${randomUUID()}`;
    const client = await pool.connect();
    try {
      await client.query("begin");
      // A row lock preserves the exact revision we will restore.
      await client.query("select id from access_state where id for update");
      const snapshot = (await client.query<{ snapshot: string }>(snapshotSql))
        .rows[0]?.snapshot;
      if (!snapshot) throw new Error("Shared access state is missing");
      await client.query(
        `insert into "user"(id,name,email,provider,email_verified_at_sign_in,updated_at)
        values($1,'CLI fixture anchor',$2,'dev',true,now())`,
        [anchor, `${anchor}@example.com`],
      );
      const inserted = await client.query<{ id: string }>(
        `insert into access_assignment
        (email,provider,roles,created_by,accepted_user_id,accepted_at)
        values($1,'dev',array['admin'],$2,$2,now()) returning id`,
        [`${anchor}@example.com`, anchor],
      );
      for (const row of inserted.rows) owned.add(row.id);
      await client.query("commit");
      lease = { pool, snapshot, anchor, count: 1 };
    } catch (error) {
      await client.query("rollback");
      client.release();
      await pool.end();
      throw error;
    }
    client.release();
  });
}
export function ownSharedAssignment(id: string) {
  owned.add(id);
}
export function releaseSharedAccess() {
  return serial(async () => {
    const current = lease;
    if (!current) throw new Error("Shared access lease is missing");
    if (--current.count > 0) return;
    const client = await current.pool.connect();
    let restored = false;
    try {
      await client.query("begin");
      await client.query("select id from access_state where id for update");
      const unchanged = await client.query<{ valid: boolean }>(
        `select
        coalesce((select jsonb_agg(to_jsonb(a) order by id) from access_assignment a where not(id=any($2::uuid[]))),'[]')=($1::jsonb->'assignments')
        and coalesce((select jsonb_agg(to_jsonb(i) order by id) from access_impersonation i),'[]')=($1::jsonb->'impersonations')
        and (select initialized from access_state where id) as valid`,
        [current.snapshot, [...owned]],
      );
      if (unchanged.rows[0]?.valid !== true)
        throw new Error(
          "Refusing to overwrite foreign access changes during CLI cleanup",
        );
      await client.query(
        "truncate access_assignment,access_impersonation,access_state",
      );
      await client.query(
        "insert into access_state select * from jsonb_populate_record(null::access_state,$1::jsonb->'state')",
        [current.snapshot],
      );
      await client.query("set local role access_owner");
      await client.query(
        "insert into access_assignment select * from jsonb_populate_recordset(null::access_assignment,$1::jsonb->'assignments')",
        [current.snapshot],
      );
      await client.query(
        "insert into access_impersonation select * from jsonb_populate_recordset(null::access_impersonation,$1::jsonb->'impersonations')",
        [current.snapshot],
      );
      await client.query("reset role");
      await client.query('delete from "user" where id=$1', [current.anchor]);
      // Validate deferred guards before resetting the exact saved revision.
      await client.query("set constraints all immediate");
      // Assignment and user triggers advance the revision while restoring rows.
      await client.query("truncate access_state");
      await client.query(
        "insert into access_state select * from jsonb_populate_record(null::access_state,$1::jsonb->'state')",
        [current.snapshot],
      );
      await client.query("commit");
      restored = true;
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
      await current.pool.end();
      if (restored) {
        lease = undefined;
        owned.clear();
      }
    }
  });
}
