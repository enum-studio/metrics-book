import { createHash, randomUUID } from "node:crypto";
import type { Principal } from "../access/principal.js";
import type { Queryable } from "./freshness.js";
import { SERVED_RUN } from "./lineage-flags.js";
import { unavailable } from "./query.js";

/** Changes each time the api starts, so a deploy ends every kept answer. */
const STARTED = randomUUID();

/** The default of shell.yml `cache.fresh_seconds`. */
export const FRESH_SECONDS = 300;

/**
 * What a browser tab compares to know whether the answers it keeps still
 * hold for this reader: the served run, the newest passed catalog sync, this
 * api process, a digest of the page catalog (the menu and every page: the
 * caller passes it), and the reader's own roles and row rule values. Any of them
 * changing changes the version, and the tab asks every answer again. Only a
 * digest leaves the api: it names no run, sync, role or value.
 */
export async function answerVersion(
  db: Queryable,
  principal: Principal,
  catalog = "",
): Promise<string> {
  let parts: unknown[];
  try {
    // The served row as it is: a rollback that names no run still has a time.
    const [served, sync] = await Promise.all([
      db.query<{ run_id: string | null; at: Date }>(SERVED_RUN),
      db.query<{ git_sha: string; at: Date | null }>(
        `select git_sha, finished_at as at
           from catalog_sync
          where status = 'passed'
          order by finished_at desc nulls last, started_at desc
          limit 1`,
      ),
    ]);
    const [run] = served.rows;
    const [synced] = sync.rows;
    parts = [
      run?.run_id ?? null,
      run?.at.toISOString() ?? null,
      synced?.git_sha ?? null,
      synced?.at?.toISOString() ?? null,
    ];
  } catch (cause) {
    throw unavailable(cause);
  }
  const reader = [
    principal.kind,
    principal.id,
    [...principal.roles].sort(),
    Object.entries(principal.attributes)
      .map(([name, values]) => [name, [...values].sort()] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  ];
  return createHash("sha256")
    .update(JSON.stringify([STARTED, catalog, ...parts, reader]))
    .digest("hex")
    .slice(0, 32);
}
