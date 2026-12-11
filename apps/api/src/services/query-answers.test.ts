import { describe, expect, it } from "vitest";
import {
  answerRecorder,
  maskSetOf,
  queryAnswerCache,
  queryAnswerKey,
  type QueryAnswerRequest,
  servedGeneration,
} from "./query-answers.js";

const request: QueryAnswerRequest = {
  dataset: "ecommerce_sales",
  aql: "explore { measures { total_net_sales_excl_vat } }",
  input: undefined,
  semanticSourceDigest: "a".repeat(64),
  runs: "served:run_1@2026-12-02 08:00:00+00",
  utcDay: "2026-12-02",
  limit: 1000,
  maxBytes: 8 * 1024 * 1024,
};
const answer = {
  sql: "select 1",
  mask: "none",
  columns: [],
  queryColumns: [],
  fields: ["n"],
  has_more: false,
  timings: { steps: [], end_ms: 0 },
};

describe("queryAnswerKey", () => {
  it("changes with the compiled query, the generation and the limits", () => {
    const key = queryAnswerKey(request);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(queryAnswerKey({ ...request })).toBe(key);
    for (const changed of [
      { aql: `${request.aql} ` },
      { runs: "served:run_2@2026-12-02 09:00:00+00" },
      { utcDay: "2026-12-03" },
      { semanticSourceDigest: "b".repeat(64) },
      { limit: 20 },
      { maxBytes: 1024 },
    ] satisfies Partial<QueryAnswerRequest>[])
      expect(queryAnswerKey({ ...request, ...changed })).not.toBe(key);
  });
});

describe("maskSetOf", () => {
  it("names the clear and masked tags and the catalog they were decided on", () => {
    const decided = { unmasked: ["finance"], masked: ["pii"], catalog: "c1" };
    expect(maskSetOf(null)).toBe("none");
    expect(maskSetOf(decided)).toBe(maskSetOf({ ...decided }));
    expect(maskSetOf(decided)).not.toBe(
      maskSetOf({ ...decided, unmasked: ["finance", "pii"], masked: [] }),
    );
    expect(maskSetOf(decided)).not.toBe(
      maskSetOf({ ...decided, catalog: "c2" }),
    );
  });
});

describe("servedGeneration", () => {
  it("holds for one served run, or none yet, and not while a switch is pending", () => {
    expect(servedGeneration("")).toBe(true);
    expect(servedGeneration("served:r1@t1")).toBe(true);
    expect(servedGeneration("served:r1@t1,pending:r2@t2")).toBe(false);
    expect(servedGeneration("pending:r2@t2")).toBe(false);
  });
});

describe("answerRecorder", () => {
  it("keeps copies of the rows anfra sent", () => {
    const recorder = answerRecorder();
    const rows = [["a", true, null]];
    recorder.add(rows);
    const row = rows[0];
    if (row) row[0] = "changed";
    expect(recorder.kept(answer)?.batches).toEqual([[["a", true, null]]]);
  });

  it("keeps nothing once the rows outgrow an eighth of the budget", () => {
    const recorder = answerRecorder(800);
    recorder.add([["x".repeat(4)]]);
    expect(recorder.kept(answer)).toBeDefined();
    recorder.add([["x".repeat(100)]]);
    expect(recorder.kept(answer)).toBeUndefined();
  });
});

describe("queryAnswerCache", () => {
  const limits = {
    runs: request.runs,
    utcDay: request.utcDay,
    limit: 1000,
    maxBytes: 8 * 1024 * 1024,
  };
  const kept = (mask: string, value: string) => {
    const recorder = answerRecorder();
    recorder.add([[value]]);
    const found = recorder.kept({ ...answer, mask });
    if (found === undefined) throw new Error("Expected a kept answer");
    return found;
  };

  it("finds rows only through the proved SQL and the reader's mask set", () => {
    const cache = queryAnswerCache();
    cache.keep("k", kept("clear", "a"), limits);
    expect(cache.header("k")).toMatchObject({ sql: "select 1", fields: ["n"] });
    expect(cache.rows({ ...limits, sql: "select 1", mask: "clear" })).toEqual([
      [["a"]],
    ]);
    // Another mask set, other SQL, other runs or other limits find nothing.
    expect(cache.rows({ ...limits, sql: "select 1", mask: "masked" })).toBe(
      undefined,
    );
    expect(cache.rows({ ...limits, sql: "select 2", mask: "clear" })).toBe(
      undefined,
    );
    expect(
      cache.rows({
        ...limits,
        runs: "served:run_2",
        sql: "select 1",
        mask: "clear",
      }),
    ).toBeUndefined();
    expect(
      cache.rows({ ...limits, limit: 20, sql: "select 1", mask: "clear" }),
    ).toBeUndefined();
  });

  it("keeps each mask set's rows beside the others", () => {
    const cache = queryAnswerCache();
    cache.keep("k", kept("clear", "a"), limits);
    cache.keep("k", kept("masked", "b"), limits);
    expect(cache.rows({ ...limits, sql: "select 1", mask: "clear" })).toEqual([
      [["a"]],
    ]);
    expect(cache.rows({ ...limits, sql: "select 1", mask: "masked" })).toEqual([
      [["b"]],
    ]);
  });

  it("keeps an answer a day at most, and frees another generation's at once", () => {
    let now = 0;
    const cache = queryAnswerCache({ now: () => now });
    cache.keep("k", kept("clear", "a"), limits);
    now = 24 * 60 * 60_000 - 1;
    expect(cache.header("k")).toBeDefined();
    now = 24 * 60 * 60_000;
    expect(cache.header("k")).toBeUndefined();
    cache.keep("k", kept("clear", "a"), limits);
    cache.keep("k2", kept("clear", "b"), { ...limits, runs: "served:run_2" });
    cache.dropOtherRuns("served:run_2");
    expect(cache.header("k")).toBeUndefined();
    expect(cache.rows({ ...limits, sql: "select 1", mask: "clear" })).toBe(
      undefined,
    );
    expect(cache.header("k2")).toBeDefined();
    expect(cache.size).toBe(2);
  });

  it("holds nothing outside its budget, keys included, however many answers pass", () => {
    const bytes = 64 * 1024;
    const cache = queryAnswerCache({ bytes });
    for (let i = 0; i < 5000; i++)
      cache.keep(`k${String(i)}`, kept("clear", `v${String(i)}`), {
        ...limits,
        runs: `served:run_${String(i)}`,
      });
    expect(cache.bytes).toBeLessThanOrEqual(bytes);
    expect(cache.size).toBeLessThanOrEqual(512);
    cache.dropOtherRuns("served:run_4999");
    expect(cache.size).toBe(2);
  });

  it("keeps a day's rows apart from the next day's for the same SQL", () => {
    const cache = queryAnswerCache();
    cache.keep("k", kept("clear", "a"), limits);
    expect(
      cache.rows({
        ...limits,
        utcDay: "2026-12-03",
        sql: "select 1",
        mask: "clear",
      }),
    ).toBeUndefined();
  });

  it("keeps nothing when its budget is zero", () => {
    const cache = queryAnswerCache({ bytes: 0 });
    cache.keep("k", kept("clear", "a"), limits);
    expect(cache.size).toBe(0);
  });
});
