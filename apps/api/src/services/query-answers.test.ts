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
  it("keeps an answer until its TTL, charged as recorded", () => {
    let now = 0;
    const cache = queryAnswerCache({ ttlMs: 1000, now: () => now });
    const recorder = answerRecorder();
    recorder.add([["a"]]);
    const kept = recorder.kept(answer);
    if (kept === undefined) throw new Error("Expected a kept answer");
    cache.set("k", kept);
    expect(cache.bytes).toBe(kept.charge);
    now = 999;
    expect(cache.get("k")).toBe(kept);
    now = 1000;
    expect(cache.get("k")).toBeUndefined();
  });

  it("keeps nothing when its budget is zero", () => {
    const cache = queryAnswerCache({ bytes: 0 });
    const recorder = answerRecorder();
    const kept = recorder.kept(answer);
    if (kept === undefined) throw new Error("Expected a kept answer");
    cache.set("k", kept);
    expect(cache.size).toBe(0);
  });
});
