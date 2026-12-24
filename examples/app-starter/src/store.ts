import { DatabaseSync } from "node:sqlite";
import type { OperationStore } from "@metrics-book/app/server";

/**
 * What this app keeps: which orders were received, and which of Metrics Book's
 * calls it has carried out. Both are in one database, so a call's change and its
 * id are saved together or not at all. `file` is a path, or ":memory:".
 */
export function openStore(file: string) {
  const database = new DatabaseSync(file);
  database.exec(
    "CREATE TABLE IF NOT EXISTS received (order_id INTEGER PRIMARY KEY, change INTEGER NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS handled (id TEXT PRIMARY KEY, answer TEXT NOT NULL)",
  );
  const once: OperationStore<void>["once"] = (id, change) => {
    database.exec("BEGIN IMMEDIATE");
    try {
      const kept = database
        .prepare("SELECT answer FROM handled WHERE id = ?")
        .get(id);
      const answer =
        kept === undefined
          ? change()
          : (JSON.parse(String(kept.answer)) as ReturnType<typeof change>);
      if (kept === undefined)
        database
          .prepare("INSERT INTO handled VALUES (?, ?)")
          .run(id, JSON.stringify(answer));
      database.exec("COMMIT");
      return answer;
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  };
  return {
    once,
    /** The change number of each received order, by the order's id. */
    received: (): ReadonlyMap<number, number> =>
      new Map(
        database
          .prepare("SELECT order_id, change FROM received")
          .all()
          .map((row) => [Number(row.order_id), Number(row.change)]),
      ),
    /** Marks an order as received, with a change number above `above` and every other. */
    receive(order: number, above: number) {
      database
        .prepare(
          "INSERT INTO received SELECT ?, COALESCE(MAX(change), ?) + 1 FROM received",
        )
        .run(order, above);
    },
  };
}
