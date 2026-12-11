import type { Queryable } from "./freshness.js";

/**
 * Where a reading of the catalog stands: the snapshot it was read in and the
 * catalog_write horizon that snapshot saw (migration 0125). Take it in the
 * same repeatable-read snapshot as the catalog rows it stands for.
 */
export type CatalogMark = Readonly<{ snapshot: string; horizon: string }>;

/**
 * Marks the snapshot `db` reads in. Every transaction that writes
 * catalog_node, catalog_edge or a policy tag lineage table records its id in
 * catalog_write, so a reading stays current while no committed record is
 * missing from its snapshot and the horizon is the one it saw.
 */
export async function catalogMark(db: Queryable): Promise<CatalogMark> {
  const { rows } = await db.query<{ snapshot: string; horizon: string }>(
    `select pg_current_snapshot()::text as snapshot,
            h.xmin::text || ':' || h.horizon::text as horizon
       from catalog_horizon h where h.id`,
  );
  const mark = rows[0];
  // The migration writes the one row; only the migrator can remove it.
  if (mark === undefined) throw new Error("The catalog has no horizon.");
  return Object.freeze({ snapshot: mark.snapshot, horizon: mark.horizon });
}

/**
 * Whether nothing written to the catalog has committed outside `mark`'s
 * snapshot. A compaction or a restore writes the horizon row anew, so a mark
 * taken before either is stale.
 */
export async function catalogUnchanged(
  db: Queryable,
  mark: CatalogMark,
): Promise<boolean> {
  const { rows } = await db.query<{ unchanged: boolean }>(
    `select h.xmin::text || ':' || h.horizon::text = $2
            and not exists (
              select from catalog_write w
               where w.xid >= pg_snapshot_xmin($1::pg_snapshot)
                 and not pg_visible_in_snapshot(w.xid, $1::pg_snapshot)) as unchanged
       from catalog_horizon h where h.id`,
    [mark.snapshot, mark.horizon],
  );
  return rows[0]?.unchanged === true;
}
