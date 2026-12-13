import { describe, expect, it } from "vitest";
import { readRunsInForceOnce, RUNS_IN_FORCE } from "./lineage-flags.js";

type Db = Parameters<typeof readRunsInForceOnce>[0];
type Answer = { rows: { role: string; run_id: string; at: string }[] };

/** A pool answering RUNS_IN_FORCE with the served run `served`, by hand. */
function runsDb() {
  let served = "run-1";
  const pending: (() => void)[] = [];
  const db = {
    reads: 0,
    hold: false,
    query(text: string): Promise<Answer> {
      expect(text).toBe(RUNS_IN_FORCE);
      db.reads += 1;
      // The snapshot is taken when the statement runs, not when it answers.
      const answer = {
        rows: [{ role: "served", run_id: served, at: "2026-12-13" }],
      };
      if (!db.hold) return Promise.resolve(answer);
      return new Promise<Answer>((resolve) => {
        pending.push(() => {
          resolve(answer);
        });
      });
    },
    publish(run: string) {
      served = run;
    },
    release() {
      for (const resolve of pending.splice(0)) resolve();
    },
  };
  return Object.assign(db, { pool: db as unknown as Db });
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe("readRunsInForceOnce", () => {
  it("reads the runs in force once for every query of a read", async () => {
    const db = runsDb();
    const runs = readRunsInForceOnce(db.pool);
    const all = await Promise.all([runs.before(), runs.before()]);
    expect(all[0]).toBe(all[1]);
    expect(db.reads).toBe(1);
  });

  it("confirms on a read that began after the query asked", async () => {
    const db = runsDb();
    const runs = readRunsInForceOnce(db.pool);
    const before = await runs.before();
    db.hold = true;
    // A confirming read is running when the publish begins.
    const first = runs.confirm(before);
    await tick();
    expect(db.reads).toBe(2);
    db.publish("run-2");
    // This query's answer arrived after the publish began: the running read
    // never confirms it; the next one, started once that settles, refuses.
    const second = runs.confirm(before);
    const third = runs.confirm(before);
    db.release();
    await expect(first).resolves.toBeUndefined();
    await tick();
    expect(db.reads).toBe(3);
    db.release();
    await expect(second).rejects.toMatchObject({ status: 503 });
    await expect(third).rejects.toMatchObject({ status: 503 });
  });

  it("shares a confirming read among the queries that asked before it began", async () => {
    const db = runsDb();
    const runs = readRunsInForceOnce(db.pool);
    const before = await runs.before();
    await Promise.all([
      runs.confirm(before),
      runs.confirm(before),
      runs.confirm(before),
    ]);
    expect(db.reads).toBe(2);
  });

  it("hands later queries the newest runs a confirming read saw", async () => {
    const db = runsDb();
    const runs = readRunsInForceOnce(db.pool);
    const before = await runs.before();
    db.publish("run-2");
    await expect(runs.confirm(before)).rejects.toMatchObject({ status: 503 });
    expect((await runs.before()).runs).toEqual(["run-2"]);
  });

  it("does not share a failed read", async () => {
    let fail = true;
    const db = {
      query(): Promise<Answer> {
        if (fail) return Promise.reject(new Error("connection lost"));
        return Promise.resolve({
          rows: [{ role: "served", run_id: "run-1", at: "x" }],
        });
      },
    };
    const runs = readRunsInForceOnce(db as unknown as Db);
    await expect(runs.before()).rejects.toThrow("connection lost");
    fail = false;
    await expect(runs.before()).resolves.toMatchObject({ runs: ["run-1"] });
  });
});
