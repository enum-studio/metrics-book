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
 * few seconds beside the reconcile; until then a read works it out the same way.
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
    run: unknown;
  };
  return async (): Promise<void> => {
    try {
      let after: Ended | undefined;
      for (;;) {
        const { rows }: { rows: Ended[] } = await pool.query<Ended>(
          "select * from public.action_send_ended($1,$2)",
          [after?.finished ?? null, after?.id ?? null],
        );
        for (const row of rows) {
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
        }
        after = rows.at(-1);
        if (rows.length < PAGE) return;
      }
    } catch (cause) {
      // The next round finds the same sends again.
      logger.error("Effects of ended sends could not be kept", {
        error: cause instanceof Error ? cause.name : typeof cause,
      });
    }
  };
}
