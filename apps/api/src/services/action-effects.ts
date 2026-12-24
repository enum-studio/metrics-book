import type { Pool } from "pg";
import type { CatalogAction, PageCatalog } from "../access/page-catalog.js";
import type { Logger } from "../log.js";
import { sentAction } from "./action-send-access.js";
import { sendDid, sendStatus } from "./action-send.js";

/** As many as `action_send_ended` gives at once. */
const PAGE = 200;

/**
 * Keeps with each send that ended what it did at the service. The record of its
 * calls goes after 24 hours, and without it nobody could tell any more. Asked every
 * few seconds beside the reconcile, one page at a time; until then a read works it
 * out the same way.
 */
export function createActionEffects({
  actions,
  connections,
  pool,
  logger,
}: {
  actions: readonly CatalogAction[];
  connections: PageCatalog["connections"];
  pool: Pick<Pool, "query">;
  logger: Logger;
}) {
  const declared = new Map(actions.map((action) => [action.name, action]));
  type Ended = {
    id: string;
    finished: string;
    action: string;
    connection: string;
    operation: string;
    operation_digest: string;
    status: string;
    reason: string | null;
    waits: number;
    wrote: boolean;
    run: unknown;
  };
  const failed = (cause: unknown, more: { send_id?: string } = {}) => {
    logger.error("Effect of an ended send could not be kept", {
      ...more,
      error: cause instanceof Error ? cause.name : typeof cause,
    });
  };
  // Where the last page ended. A send that gets no effect stays in the queue for
  // its day, so the next round reads past it, and starts over after the last.
  let after: Ended | undefined;
  return async (): Promise<void> => {
    let ended: Ended[];
    try {
      ({ rows: ended } = await pool.query<Ended>(
        `select e.*,s.waits,s.wrote from public.action_send_ended($1,$2) e
           join public.action_send s on s.id=e.id order by e.finished::timestamptz,e.id`,
        [after?.finished ?? null, after?.id ?? null],
      ));
    } catch (cause) {
      // The next round asks for the same page.
      failed(cause);
      return;
    }
    after = ended.length < PAGE ? undefined : ended.at(-1);
    for (const row of ended)
      try {
        const { effect } = sendStatus(
          {
            ...row,
            requested_at: new Date(0),
            started_at: null,
            finished_at: null,
          },
          sendDid(sentAction(declared, connections, row), row.run),
        );
        if (effect !== null)
          await pool.query("select public.action_send_keep_effect($1,$2)", [
            row.id,
            effect,
          ]);
      } catch (cause) {
        // It alone is asked again, once the queue starts over.
        failed(cause, { send_id: row.id });
      }
  };
}
