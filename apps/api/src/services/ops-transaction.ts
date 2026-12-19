import type { Pool, PoolClient } from "pg";

/**
 * Runs the work of an operational request in one transaction with a five second
 * statement deadline. `beforeCommit` marks the moment after which a failure no
 * longer says whether the write landed.
 */
export const opsTransaction =
  (pool: Pool, readPool: Pool) =>
  async <T>(
    readOnly: boolean,
    work: (db: PoolClient) => Promise<T>,
    beforeCommit?: () => void,
  ): Promise<T> => {
    const db = await (readOnly ? readPool : pool).connect();
    const state: { error?: Error } = {};
    // pg emits a dropped connection as a query rejection and a client event.
    const onError = (error: Error) => {
      state.error = error;
    };
    db.on("error", onError);
    let finished = false;
    try {
      await db.query(
        readOnly ? "begin read only isolation level repeatable read" : "begin",
      );
      await db.query("set local statement_timeout = '5s'");
      const result = await work(db);
      beforeCommit?.();
      await db.query("commit");
      finished = true;
      return result;
    } finally {
      try {
        if (!finished && !state.error) await db.query("rollback");
      } finally {
        db.release(!finished);
        db.off("error", onError);
      }
    }
  };
