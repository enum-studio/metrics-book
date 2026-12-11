import type { Queryable } from "./freshness.js";

/**
 * A domain whose tables record every writing transaction in change_record
 * (migration 0125): 'catalog' covers catalog_node, catalog_edge and the
 * policy tag lineage tables; 'auth' (0126) covers what a person's credential
 * is checked against: session, access_assignment, oauth_client,
 * oauth_revocation, oauth_consent and the credential columns of "user".
 */
export type ChangeDomain = "catalog" | "auth";

/**
 * Where a reading of a domain stands: the snapshot it was resolved in and
 * the domain's horizon row as that snapshot saw it. Take it before, or in the
 * same repeatable-read snapshot as, the rows it stands for: a write that
 * commits after the mark's snapshot then makes the mark stale.
 */
export type ChangeMark = Readonly<{
  domain: ChangeDomain;
  snapshot: string;
  horizon: string;
}>;

/**
 * In one statement: a fresh mark of `domain`, and whether `earlier` still
 * holds. A mark holds while no committed change_record row of its domain is
 * missing from its snapshot and the horizon row is the one it saw.
 * Compaction and a restore write the horizon row anew, and a missing horizon
 * row answers changed, so neither can make a stale mark hold.
 */
export async function checkChanges(
  db: Queryable,
  domain: ChangeDomain,
  earlier?: ChangeMark,
): Promise<{ mark: ChangeMark; unchanged: boolean }> {
  // Checked at run time too: a mark may come from a cast or a store.
  if (earlier !== undefined && (earlier.domain as string) !== domain)
    throw new Error("A mark is checked only against its own domain.");
  const { rows } = await db.query<{
    snapshot: string;
    horizon: string | null;
    unchanged: boolean;
  }>(
    `select pg_current_snapshot()::text as snapshot,
            h.xmin::text || ':' || h.horizon::text as horizon,
            coalesce($2::pg_snapshot is not null
              and h.xmin::text || ':' || h.horizon::text = $3
              and not exists (
                select from change_record r
                 where r.domain = $1
                   and r.xid >= pg_snapshot_xmin($2::pg_snapshot)
                   and not pg_visible_in_snapshot(r.xid, $2::pg_snapshot)),
              false) as unchanged
       from (select) one left join change_horizon h on h.domain = $1`,
    [domain, earlier?.snapshot ?? null, earlier?.horizon ?? null],
  );
  const row = rows[0];
  return {
    mark: Object.freeze({
      domain,
      snapshot: row?.snapshot ?? "",
      // No horizon row: no later check can match this mark.
      horizon: row?.horizon ?? "",
    }),
    unchanged: row?.unchanged === true && row.horizon !== null,
  };
}
