import type pg from "pg";
import type { Logger } from "../log.js";
import { CURRENT_CATALOG } from "./alert-source.js";

/**
 * Deletes the pins and saved items no reader can open again, because the
 * project no longer has what they point at
 * (docs/specs/2026-12-10-your-space.md, Y3). No person sees such an item
 * before it goes: every reader leaves out what its reader may not open
 * (pins.ts, saved.ts). This only stops the rows from being kept for ever.
 *
 * What is gone is judged against what this api serves for everyone, never
 * against one reader's access, so an item someone lost access to stays and
 * shows again if they get it back. It runs only when the catalog is
 * complete and current: the latest passed catalog sync is of the commit this
 * api runs. A sync that is running or failed, or one of another commit,
 * deletes nothing. The check and the catalog it reads are one snapshot, and a
 * failed read rolls back with nothing deleted. A block is deleted only with
 * its page: its key was taken from the page as its reader saw it, so a key
 * the definition lacks does not prove the block is gone. Folders stay, empty
 * or not.
 */

/** What this api serves, for everyone: the definitions it was started with. */
export type ServedDefinitions = {
  datasets: () => readonly string[];
  reports: () => readonly string[];
  pages: () => readonly string[];
};
export type PruneResult =
  | { status: "pruned"; catalog_sync: string; pins: number; items: number }
  | { status: "skipped"; reason: "no_catalog" | "catalog_not_current" };

const CATALOG_KINDS = ["metric", "model", "term", "source"];

/** The catalog targets among these that the catalog still has a row for. */
const PRESENT = `
  select 'metric' as kind, dataset || '.' || name as target from catalog_node
   where kind = 'metric' and dataset is not null and dataset || '.' || name = any($1::text[])
  union select 'model', name from catalog_node where kind = 'dbt_model' and name = any($2::text[])
  union select 'term', name from catalog_node
   where (kind = 'term' or (kind = 'dimension' and attrs @> '{"term": true}'::jsonb)) and name = any($3::text[])
  union select 'source', name from catalog_node where kind = 'source' and name = any($4::text[])`;

const key = (kind: string, target: string) => `${kind}\u0000${target}`;

export function createSavedPrune(deps: {
  pool: pg.Pool;
  /** The commit this api serves; the catalog must be of the same one. */
  gitSha: string;
  served: ServedDefinitions;
  logger?: Logger;
}) {
  const { pool, gitSha, served } = deps;

  async function prune(): Promise<PruneResult> {
    const client = await pool.connect();
    let broken = false;
    try {
      // One snapshot: the sync that passed and the graph it wrote commit
      // together (stack/runner catalog/store.py), so both are read as one.
      await client.query("begin isolation level repeatable read");
      const { rows: syncs } = await client.query<{
        id: string;
        git_sha: string;
      }>(CURRENT_CATALOG);
      const [sync] = syncs;
      if (sync === undefined || sync.git_sha !== gitSha) {
        await client.query("rollback");
        return {
          status: "skipped",
          reason: sync === undefined ? "no_catalog" : "catalog_not_current",
        };
      }
      const { rows: targets } = await client.query<{
        kind: string;
        target: string;
      }>(
        `select kind, target from pin where kind <> 'view'
         union select kind, target from saved_item where kind <> 'block'`,
      );
      const named = (kind: string) =>
        targets.filter((row) => row.kind === kind).map((row) => row.target);
      const { rows: present } = await client.query<{
        kind: string;
        target: string;
      }>(PRESENT, [
        named("metric"),
        named("model"),
        named("term"),
        named("source"),
      ]);
      const inCatalog = new Set(
        present.map((row) => key(row.kind, row.target)),
      );
      const datasets = new Set(served.datasets());
      const reports = new Set(served.reports());
      const pages = served.pages();
      const has = new Set(pages);
      const gone = targets.filter(({ kind, target }) =>
        kind === "dataset"
          ? !datasets.has(target)
          : kind === "report"
            ? !reports.has(target)
            : kind === "page"
              ? !has.has(target)
              : CATALOG_KINDS.includes(kind)
                ? !inCatalog.has(key(kind, target))
                : false,
      );
      const kinds = gone.map((row) => row.kind);
      const names = gone.map((row) => row.target);
      const pins = await client.query(
        `delete from pin t
          where (t.kind, t.target) in (select * from unnest($1::text[], $2::text[]))
             or (t.kind = 'view' and not exists (
                  select from saved_view v
                   where v.id = t.saved_view_id and v.page_path = any($3::text[])))`,
        [kinds, names, pages],
      );
      const items = await client.query(
        `delete from saved_item t
          where (t.kind, t.target) in (select * from unnest($1::text[], $2::text[]))
             or (t.kind = 'block' and t.page_path is not null
                 and not t.page_path = any($3::text[]))`,
        [kinds, names, pages],
      );
      await client.query("commit");
      return {
        status: "pruned",
        catalog_sync: sync.id,
        pins: pins.rowCount ?? 0,
        items: items.rowCount ?? 0,
      };
    } catch (cause) {
      // A connection whose rollback failed is not handed back to the pool.
      broken = await client.query("rollback").then(
        () => false,
        () => true,
      );
      throw cause;
    } finally {
      client.release(broken);
    }
  }

  let timer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<void> | undefined;
  /** The catalog sync the last cleanup ran against: each runs once per sync. */
  let done: string | undefined;
  /** The catalog sync the last skip was logged for. */
  let skipped: string | undefined;
  async function tick(): Promise<void> {
    const { rows } = await pool.query<{ id: string }>(CURRENT_CATALOG);
    if (rows[0] === undefined || rows[0].id === done) return;
    const result = await prune();
    if (result.status !== "pruned") {
      // Once per sync: a catalog that never matches this commit is visible.
      if (rows[0].id !== skipped)
        deps.logger?.info(
          "saved items cleanup waits for a catalog of this commit",
          {
            reason: result.reason,
          },
        );
      skipped = rows[0].id;
      return;
    }
    done = result.catalog_sync;
    if (result.pins + result.items > 0)
      deps.logger?.info("removed pins and saved items of removed targets", {
        pins: result.pins,
        items: result.items,
      });
  }
  const run = () => {
    if (running !== undefined) return;
    running = tick()
      .catch((error: unknown) => {
        // Nothing was deleted; the next tick tries again.
        deps.logger?.warn("saved items cleanup failed", {
          code: "saved.prune_failed",
          // The database's code, or the error's class: never its text,
          // which could name a target.
          error:
            typeof error === "object" && error !== null && "code" in error
              ? String(error.code)
              : error instanceof Error
                ? error.name
                : "unknown",
        });
      })
      .finally(() => {
        running = undefined;
      });
  };
  return {
    prune,
    /** Runs now, then looks for a new catalog sync every minute. */
    start(everyMs = 60_000): void {
      run();
      timer = setInterval(run, everyMs);
      timer.unref();
    },
    async stop(): Promise<void> {
      clearInterval(timer);
      await running;
    },
  };
}
