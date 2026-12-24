import { z } from "zod";
import type pg from "pg";
import type { Logger } from "../log.js";
import {
  relationshipAnswer,
  type RelationshipAnswer,
  type UncataloguedJoinState,
  uncataloguedMarkers,
} from "./catalog-shapes.js";

/** A catalog relationship, with its Relationship block's name if it has one. */
export type JoinState = RelationshipAnswer & { name?: string | null };

/** One read of a dataset's joins: `value` is missing when it is unread. */
export type DatasetJoins = {
  done: Promise<void>;
  value?: JoinState[];
  fields?: Map<string, boolean | null>;
  /** The joins the catalog has no relationship for. */
  uncatalogued?: UncataloguedJoinState[];
  /** The passed catalog sync the read was taken under, null for none. */
  sync?: string | null;
  finished?: boolean;
};

const LATEST_SYNC =
  "select id from catalog_sync where status = 'passed' order by finished_at desc nulls last, started_at desc limit 1";

/**
 * Each dataset's joins, as the catalog job writes them after each publish. An
 * api that starts first sees none, and a catalog an older runner wrote names
 * no uncatalogued joins, so such a read is not kept and the next one retries.
 * A kept read holds for its catalog sync: a later passed sync reads again.
 */
export function createDatasetJoins(deps: {
  pool: Pick<pg.Pool, "query">;
  logger: Pick<Logger, "warn">;
}) {
  const { pool, logger } = deps;
  const reads = new Map<string, DatasetJoins>();
  /** The latest passed catalog sync, null for none. */
  const latestSync = async () =>
    (await pool.query<{ id: string }>(LATEST_SYNC)).rows[0]?.id ?? null;
  function read(
    dataset: string,
    sync: () => Promise<string | null> = latestSync,
  ) {
    const cached = reads.get(dataset);
    if (cached && !cached.finished) return cached;
    const entry: DatasetJoins = { done: Promise.resolve() };
    reads.set(dataset, entry);
    entry.done = (async () => {
      try {
        if (cached) {
          if ((await sync()) === cached.sync) {
            Object.assign(entry, {
              value: cached.value,
              fields: cached.fields,
              uncatalogued: cached.uncatalogued,
              sync: cached.sync,
            });
            return;
          }
        }
        // One statement, so the sync it names is never older than its rows.
        const { rows } = await pool.query<{
          kind: string;
          id: string;
          attrs: unknown;
          declared: unknown;
          sync: string | null;
        }>(
          `select kind, id, case when kind = 'relationship' then attrs end as attrs, case when kind = 'dataset' then jsonb_build_object('pairs', attrs->'uncatalogued_joins', 'states', attrs->'uncatalogued_join_states') else attrs->'defined_in_dataset' end as declared, (${LATEST_SYNC}) as sync from catalog_node where (kind = 'relationship' and dataset = $1) or (kind = 'dimension' and $1 = any(datasets)) or (kind = 'dataset' and id = 'dataset:' || $1)`,
          [dataset],
        );
        entry.sync = rows[0]?.sync ?? null;
        // Null where the dataset node or its marker is missing: unread.
        const { pairs, states } = uncataloguedMarkers.parse(
          rows.find((r) => r.kind === "dataset")?.declared ?? {},
        );
        // An older runner's catalog names the pairs alone, each in the order of
        // its names: each may be on, and no metric's switch is known to be one.
        entry.uncatalogued = pairs && [
          ...states,
          ...pairs
            .filter(
              ([a, b]) =>
                !states.some(
                  ({ models: [from, to] }) =>
                    (from === a && to === b) || (from === b && to === a),
                ),
            )
            .map((models) => ({ name: null, models, active: true })),
        ];
        entry.fields = new Map(
          rows
            .filter((r) => r.kind === "dimension")
            .map((r) => [
              r.id.slice("dimension:".length),
              z.boolean().nullable().parse(r.declared),
            ]),
        );
        entry.value = rows
          .filter((r) => r.kind === "relationship")
          .map(({ id, attrs }) => ({
            ...relationshipAnswer.parse(attrs),
            // A Relationship block's join is `<dataset>/<name>`, an inline one
            // `<dataset>/<from>><to>`, which is no name a metric can write.
            name: id.slice(`relationship:${dataset}/`.length),
          }));
        if (!entry.uncatalogued || !rows.some((r) => r.kind !== "dataset")) {
          entry.value = undefined;
          reads.delete(dataset);
        }
      } catch (error) {
        reads.delete(dataset);
        logger.warn("Could not read a dataset's relationships", {
          dataset,
          error: error instanceof Error ? error.name : typeof error,
        });
      } finally {
        entry.finished = true;
      }
    })();
    return entry;
  }
  return { read, latestSync };
}
