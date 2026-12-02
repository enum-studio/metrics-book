import type pg from "pg";
import { SERVED_RUN } from "./lineage-flags.js";
import { unavailable } from "./query.js";
import {
  catalogStamp,
  type CatalogStamp,
  freshness,
  type Freshness,
} from "./catalog-shapes.js";

/** What the services need of a pool: a test hands one connection in a transaction. */
export interface Queryable {
  query<R extends pg.QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<pg.QueryResult<R>>;
}

/**
 * The run whose marts are served: the newest passed publish (its detail, with
 * legacy rows falling back to their own run), or
 * rollback (the run it went back to, in its detail). `published_at` is when
 * that step started. Null before the first publish.
 */
export async function servedRun(db: Queryable): Promise<Freshness> {
  const { rows } = await db.query<{ run_id: string | null; at: Date }>(
    SERVED_RUN,
  );
  const [row] = rows;
  if (row === undefined) return null;
  // A rollback without the run it served cannot be answered with a guess.
  return freshness.parse({
    run_id: row.run_id,
    published_at: row.at.toISOString(),
  });
}

/** The newest passed catalog sync, which every answer carries. */
export async function catalogSync(db: Queryable): Promise<CatalogStamp> {
  const { rows } = await db.query<{ git_sha: string; at: Date | null }>(
    `select git_sha, finished_at as at
       from catalog_sync
      where status = 'passed'
      order by finished_at desc nulls last, started_at desc
      limit 1`,
  );
  const [row] = rows;
  // The graph is replaced and its sync finished in one transaction, so nodes
  // without a passed sync mean the catalog job is broken, not that it is early.
  if (row === undefined || row.at === null)
    throw unavailable(
      new Error("the catalog has nodes but no passed catalog_sync"),
    );
  return catalogStamp.parse({
    git_sha: row.git_sha,
    synced_at: row.at.toISOString(),
  });
}
