import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { roleUrl } from "../../test/database.js";
import type { Queryable } from "./freshness.js";
import { createWordStems } from "./search-words.js";

const db = new pg.Pool({ connectionString: roleUrl("api_rw") });
afterAll(() => db.end());

/** The pool, noting the texts of each statement it is asked to run. */
function watched() {
  const sent: string[][] = [];
  const through: Queryable = {
    query: (sql: string, values?: unknown[]) => {
      sent.push(values?.[1] as string[]);
      return db.query(sql, values);
    },
  };
  return { sent, through };
}

describe("the stems kept between searches", () => {
  it("are Postgres's own, and only a text not held is sent, in one statement", async () => {
    const stems = createWordStems();
    const { sent, through } = watched();
    const first = await stems.of(through, [
      "Late deliveries",
      "",
      "Late deliveries",
    ]);
    expect(first.get("Late deliveries")).toEqual(["deliveri", "late"]);
    expect(first.get("")).toEqual([]);
    const second = await stems.of(through, [
      "",
      "Returns by country",
      "Late deliveries",
    ]);
    expect(second.get("Returns by country")).toEqual(["countri", "return"]);
    expect(second.get("Late deliveries")).toEqual(["deliveri", "late"]);
    await stems.of(through, ["Late deliveries"]);
    expect(sent).toEqual([["Late deliveries", ""], ["Returns by country"]]);
  });

  it("stay under their most, and the one unused longest goes first", async () => {
    const one = createWordStems();
    await one.of(db, ["alpha"]);
    const size = one.size().bytes;

    const stems = createWordStems({ maxBytes: 2 * size });
    const { sent, through } = watched();
    await stems.of(through, ["alpha"]);
    await stems.of(through, ["gamma"]);
    await stems.of(through, ["alpha"]);
    await stems.of(through, ["delta"]);
    expect(stems.size()).toEqual({ entries: 2, bytes: 2 * size });
    await stems.of(through, ["alpha"]);
    await stems.of(through, ["gamma"]);
    expect(sent).toEqual([["alpha"], ["gamma"], ["delta"], ["gamma"]]);
  });

  it("answer a search whole where they cannot hold its texts", async () => {
    const stems = createWordStems({ maxBytes: 1 });
    const found = await stems.of(db, ["alpha", "gamma"]);
    expect([...found.keys()]).toEqual(["alpha", "gamma"]);
    expect(stems.size()).toEqual({ entries: 0, bytes: 0 });
  });

  it("fail where Postgres does, answering nothing and keeping nothing", async () => {
    const stems = createWordStems({ language: "no_such_language" });
    await expect(stems.of(db, ["alpha"])).rejects.toThrow(/no_such_language/u);
    expect(stems.size()).toEqual({ entries: 0, bytes: 0 });
  });

  it("serve two searches at once from an empty store", async () => {
    const stems = createWordStems();
    const texts = ["Late deliveries", "Returns by country"];
    const [one, other] = await Promise.all([
      stems.of(db, texts),
      stems.of(db, texts),
    ]);
    expect([...one]).toEqual([...other]);
    expect(stems.size().entries).toBe(2);
  });
});
