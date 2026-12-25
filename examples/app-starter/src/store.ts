import { DatabaseSync } from "node:sqlite";
import type { OperationAnswer } from "@metrics-book/app/server";
import { firstOrders } from "./catalog.ts";
import type { Order } from "./orders.ts";

/** An answer to a call, and what it changes, saved in one transaction with its id. */
export type Answer = OperationAnswer & { write?: () => void };

/**
 * What this app keeps: the orders, the names of who used it, and which of
 * Metrics Book's calls it has carried out. All in one database, so a call's
 * change and its id are saved together or not at all. `file` is a path, or
 * ":memory:".
 */
export function openStore(file: string, now: () => number) {
  const database = new DatabaseSync(file);
  database.exec(
    "CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, change INTEGER NOT NULL, doc TEXT NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS people (id TEXT PRIMARY KEY, name TEXT NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS numbered (one INTEGER PRIMARY KEY, top INTEGER NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS handled (id TEXT PRIMARY KEY, answer TEXT NOT NULL)",
  );
  const transaction = <T>(run: () => T): T => {
    database.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      database.exec("COMMIT");
      return result;
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  };
  const save = (order: Order) => {
    database
      .prepare(
        "INSERT INTO orders SELECT ?, COALESCE(MAX(change), 0) + 1, ? FROM orders WHERE true " +
          "ON CONFLICT (id) DO UPDATE SET change = excluded.change, doc = excluded.doc",
      )
      .run(order.id, JSON.stringify(order));
  };
  const read = (row: Record<string, unknown>): Order => ({
    ...(JSON.parse(String(row.doc)) as Order),
    change: Number(row.change),
  });
  if (database.prepare("SELECT 1 FROM orders LIMIT 1").get() === undefined)
    transaction(() => firstOrders(now()).forEach(save));

  const kept = (id: string): OperationAnswer | undefined => {
    const row = database
      .prepare("SELECT answer FROM handled WHERE id = ?")
      .get(id);
    return row && (JSON.parse(String(row.answer)) as OperationAnswer);
  };
  /**
   * The store of `operations`. A change may first ask somebody else, so it gives
   * back what to write, and that runs here with the id. An answer of 500 or more
   * says that nobody can tell, and is not kept: the same call may try again.
   */
  const once = (
    id: string,
    change: () => Answer | Promise<Answer>,
  ): OperationAnswer | Promise<OperationAnswer> => {
    const before = kept(id);
    if (before) return before;
    const finish = ({ write, ...answer }: Answer) =>
      transaction(() => {
        const meanwhile = kept(id);
        if (meanwhile) return meanwhile;
        write?.();
        if ((answer.status ?? 200) < 500)
          database
            .prepare("INSERT INTO handled VALUES (?, ?)")
            .run(id, JSON.stringify(answer));
        return answer;
      });
    const made = change();
    return made instanceof Promise ? made.then(finish) : finish(made);
  };
  return {
    once,
    save,
    all: (): Order[] =>
      database.prepare("SELECT change, doc FROM orders").all().map(read),
    order(id: string): Order | undefined {
      const row = database
        .prepare("SELECT change, doc FROM orders WHERE id = ?")
        .get(id);
      return row && read(row);
    },
    /** Orders whose send is with the supplier right now, in this process, with its call's id. */
    sending: new Map<string, string>(),
    /** When the supplier was last asked about each order, as a count. */
    asked: new Map<string, number>(),
    /** A number no order has had, also one that was deleted. */
    nextId(): string {
      const row = database
        .prepare(
          "INSERT INTO numbered SELECT 1, COALESCE(MAX(CAST(SUBSTR(id, 4) AS INTEGER)), 1000) + 1 FROM orders WHERE true " +
            "ON CONFLICT (one) DO UPDATE SET top = MAX(top + 1, excluded.top) RETURNING top",
        )
        .get();
      return `PO-${String(row!.top)}`;
    },
    remove(id: string) {
      transaction(() => {
        // Its number stays used, also where it is the highest.
        database
          .prepare(
            "INSERT INTO numbered VALUES (1, ?) ON CONFLICT (one) DO UPDATE SET top = MAX(top, excluded.top)",
          )
          .run(Number(id.slice(3)));
        database.prepare("DELETE FROM orders WHERE id = ?").run(id);
      });
    },
    meet(id: string, name: string) {
      database
        .prepare("INSERT OR REPLACE INTO people VALUES (?, ?)")
        .run(id, name);
    },
    nameOf(id: string): string | undefined {
      const row = database
        .prepare("SELECT name FROM people WHERE id = ?")
        .get(id);
      return row && String(row.name);
    },
  };
}
export type Store = ReturnType<typeof openStore>;
/** The orders of one reader: those your people share, or a guest's own. */
export type Orders = Pick<
  Store,
  | "all"
  | "order"
  | "save"
  | "nextId"
  | "remove"
  | "nameOf"
  | "sending"
  | "asked"
>;
