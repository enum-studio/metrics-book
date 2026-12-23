import type { QueryResult, QueryResultRow } from "pg";
import type { Usage } from "./provider.js";
import type { AskSettings } from "./settings.js";

// The ledger of model calls (decision 10). The database checks every limit and
// holds the amount in one transaction (drizzle/0156_ask_limits.sql).

/** The limit a call would pass: the one that lasts longest. */
export type LimitReached = "person_month" | "project_month" | "project_day";

/** `in_flight`: the person's last question is not settled yet. */
export type Held = { useId: string } | { refused: LimitReached | "in_flight" };

export type Settlement = {
  /** The model that answered, where the provider said. */
  model?: string | undefined;
  usage?: Usage | undefined;
  /**
   * What it cost. Null leaves the hold, which counts as spent: a timeout or an
   * answer with no usage. 0 releases it: the request never left, or was
   * refused without billing.
   */
  costMicroUsd: number | null;
  outcome:
    | "found"
    | "made"
    | "none"
    | "refused"
    | "cut_off"
    | "unreadable"
    | "unavailable";
  whole?: boolean | undefined;
  durationMs: number;
};

/** A pool or one of its clients. */
type Database = {
  query<Row extends QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<QueryResult<Row>>;
};

export function createAskLedger(pool: Database) {
  return {
    async reserve(call: {
      personId: string;
      provider: AskSettings["provider"];
      model: string;
      holdMicroUsd: number;
      requestId: string;
    }): Promise<Held> {
      const {
        rows: [row],
      } = await pool.query<{
        use_id: string | null;
        refused: LimitReached | "in_flight" | null;
      }>(
        "select use_id, refused from public.ask_in_search_reserve($1,$2,$3,$4,$5)",
        [
          call.personId,
          call.provider,
          call.model,
          call.holdMicroUsd,
          call.requestId,
        ],
      );
      if (row?.use_id) return { useId: row.use_id };
      if (row?.refused) return { refused: row.refused };
      throw new Error("ask_in_search_reserve neither held nor refused");
    },

    /** Writes what a held call came to; a second settle of it changes nothing. */
    async settle(useId: string, done: Settlement): Promise<void> {
      await pool.query(
        "select public.ask_in_search_settle($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
        [
          useId,
          done.model ?? null,
          done.usage?.input ?? null,
          done.usage?.cache_write ?? null,
          done.usage?.cache_read ?? null,
          done.usage?.output ?? null,
          done.costMicroUsd,
          done.outcome,
          done.whole ?? null,
          done.durationMs,
        ],
      );
    },

    /** The person's Yes or No; false when the question is not theirs or not settled. */
    async rate(
      useId: string,
      personId: string,
      right: boolean,
    ): Promise<boolean> {
      const {
        rows: [row],
      } = await pool.query<{ rated: boolean }>(
        "select public.ask_in_search_rate($1,$2,$3) as rated",
        [useId, personId, right],
      );
      return row?.rated === true;
    },

    /** Whether the limits, and search's share of them, leave a search embedding. */
    async searchOpen(): Promise<boolean> {
      const {
        rows: [row],
      } = await pool.query<{ open: boolean | null }>(
        "select public.ask_in_search_search_open() as open",
      );
      return row?.open === true;
    },
  };
}

export type AskLedger = ReturnType<typeof createAskLedger>;
