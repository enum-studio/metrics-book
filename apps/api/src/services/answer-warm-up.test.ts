import { describe, expect, it } from "vitest";
import { type DecisionMemo, decisionMemo } from "../access/decision-scope.js";
import type { Principal } from "../access/principal.js";
import { createLogger } from "../log.js";
import { laneOf } from "../semantic/query-admission.js";
import {
  createAnswerWarmUp,
  shapeKey,
  warmPacing,
  warmPrincipal,
  type WarmShape,
} from "./answer-warm-up.js";
import { queryAnswerCache } from "./query-answers.js";

const person = (over: Partial<Principal> = {}): Principal => ({
  kind: "person",
  id: "p1",
  roles: ["viewer"],
  attributes: {},
  via: "browser",
  client_id: null,
  ...over,
});

/** A pool that answers the warm-up's three reads. */
function fakePool(state: {
  stamp: string;
  viewed: string[];
  heavy?: string[];
}) {
  return {
    query: (text: string) => {
      if (text.includes("audit_event"))
        return Promise.resolve({
          rows: (state.heavy ?? []).map((target) => ({ target })),
        });
      if (text.includes("recent_visit"))
        return Promise.resolve({
          rows: state.viewed.map((target) => ({ target })),
        });
      if (text.includes("catalog_sync"))
        return Promise.resolve({
          rows: [{ git_sha: "abc", at: new Date(0) }],
        });
      const [role, rest = ""] = state.stamp.split(":");
      const [run_id, at] = rest.split("@");
      return Promise.resolve({ rows: [{ role, run_id, at }] });
    },
  } as never;
}

function harness(
  state: { stamp: string; viewed: string[]; heavy?: string[] },
  shapes: WarmShape[] = [],
  now?: () => number,
  extra: Partial<Parameters<typeof createAnswerWarmUp>[0]> = {},
) {
  const reads: { id: string; path: string; interactive?: boolean }[] = [];
  const dropped: string[] = [];
  const cache = queryAnswerCache();
  const warm = createAnswerWarmUp({
    pool: fakePool(state),
    pageRead: {
      start: (principal, path, _body, _id, options) => {
        reads.push({
          id: principal.id,
          path,
          ...(options?.interactive !== undefined && {
            interactive: options.interactive,
          }),
        });
        return Promise.resolve({
          plan: {
            queries: [],
            refused: [],
            opens: [],
            dated_sql: { kept: true },
          },
          requests: [],
          run: () => Promise.resolve(),
        } as never);
      },
    },
    queries: {},
    queryAnswers: {
      ...cache,
      dropOtherRuns: (runs: string) => {
        dropped.push(runs);
      },
    },
    pagePaths: ["a", "b", "c"],
    readerShapes: () => Promise.resolve(shapes),
    logger: createLogger("error"),
    pauseMs: 0,
    ...(now !== undefined && { now }),
    ...extra,
  });
  return { warm, reads, dropped };
}

describe("reader shapes", () => {
  it("are equal whatever the order of roles, attributes and values", () => {
    expect(
      shapeKey({ roles: ["b", "a"], attributes: { x: ["2", "1"], w: [] } }),
    ).toBe(
      shapeKey({ roles: ["a", "b"], attributes: { w: [], x: ["1", "2"] } }),
    );
    expect(shapeKey({ roles: ["a"], attributes: {} })).not.toBe(
      shapeKey({ roles: ["a"], attributes: { x: ["1"] } }),
    );
  });

  it("are read as the warm-up's own service account, in the background lane", () => {
    const principal = warmPrincipal({
      roles: ["viewer"],
      attributes: { countries: ["DK"] },
    });
    expect(principal).toMatchObject({
      kind: "service_account",
      via: "api",
      roles: ["viewer"],
      attributes: { countries: ["DK"] },
    });
    expect(principal.id).toMatch(/^answer_warm_up_[0-9a-f]{16}$/u);
    expect(laneOf(principal)).toBe("background");
    // A service account that is not the warm-up's keeps its lane.
    expect(laneOf({ ...principal, id: "nightly_export" })).toBe("agent");
  });
});

describe("a warm-up pass", () => {
  it("reads every page for every shape, the most viewed first, planned as a person's open page", async () => {
    const state = { stamp: "served:run_1@t1", viewed: ["c"] };
    const { warm, reads, dropped } = harness(state, [
      { roles: ["viewer"], attributes: {} },
    ]);
    warm.observe(person({ roles: ["analyst"] }));
    const report = await warm.pass();
    expect(report).toMatchObject({ shapes: 2, pages: 3, reads: 6 });
    // Page by page, the most viewed first; for each, the shape a reader
    // showed first, then what the rules assign.
    const analyst = warmPrincipal({ roles: ["analyst"], attributes: {} }).id;
    const viewer = warmPrincipal({ roles: ["viewer"], attributes: {} }).id;
    expect(reads).toEqual(
      ["c", "a", "b"].flatMap((path) => [
        { id: analyst, path, interactive: true },
        { id: viewer, path, interactive: true },
      ]),
    );
    expect(dropped).toEqual(["served:run_1@t1"]);
  });

  it("reads the heaviest pages first, then the most viewed, then the rest", async () => {
    const state = {
      stamp: "served:run_1@t1",
      viewed: ["c", "b"],
      heavy: ["b", "gone"],
    };
    const { warm, reads } = harness(state, [
      { roles: ["viewer"], attributes: {} },
    ]);
    await warm.pass();
    // A heavy page no longer published is passed over.
    expect(reads.map((read) => read.path)).toEqual(["b", "c", "a"]);
  });

  it("reads again only when the generation changes or a new shape reads", async () => {
    const state = { stamp: "served:run_1@t1", viewed: [] };
    const { warm, reads } = harness(state, [
      { roles: ["viewer"], attributes: {} },
    ]);
    await warm.pass();
    expect(reads).toHaveLength(3);
    expect(await warm.pass()).toBeUndefined();
    // A known shape changes nothing; a new one is warmed at the next look.
    warm.observe(person());
    expect(await warm.pass()).toBeUndefined();
    // The new shape alone, every page.
    warm.observe(person({ roles: ["editor"] }));
    expect(await warm.pass()).toMatchObject({ shapes: 1, reads: 3 });
    const editor = warmPrincipal({ roles: ["editor"], attributes: {} }).id;
    expect(reads.slice(3).map(({ id }) => id)).toEqual([
      editor,
      editor,
      editor,
    ]);
    expect(await warm.pass()).toBeUndefined();
    // A new generation: every shape again.
    state.stamp = "served:run_2@t2";
    expect(await warm.pass()).toMatchObject({ shapes: 2, reads: 6 });
    expect(reads).toHaveLength(12);
  });

  it("reads every shape again once the UTC day turns, with no publish", async () => {
    // Pages read as of the UTC date, so a new day gives every page new dates.
    // The generation already warmed stays; only the clock crosses midnight.
    const clock = { at: Date.UTC(2026, 11, 12, 23, 59, 50) };
    const state = { stamp: "served:run_1@t1", viewed: [] };
    const { warm, reads } = harness(
      state,
      [
        { roles: ["viewer"], attributes: {} },
        { roles: ["editor"], attributes: {} },
      ],
      () => clock.at,
    );
    expect(await warm.pass()).toMatchObject({ shapes: 2, reads: 6 });
    clock.at = Date.UTC(2026, 11, 12, 23, 59, 59, 999);
    expect(await warm.pass()).toBeUndefined();
    clock.at = Date.UTC(2026, 11, 13, 0, 0, 5);
    expect(await warm.pass()).toMatchObject({ shapes: 2, reads: 6 });
    expect(reads).toHaveLength(12);
    clock.at = Date.UTC(2026, 11, 13, 0, 0, 20);
    expect(await warm.pass()).toBeUndefined();
    expect(reads).toHaveLength(12);
  });

  it("paces itself from the host's anfra slots", () => {
    expect(warmPacing(1)).toEqual({ pauseMs: 500, parallel: 1 });
    expect(warmPacing(2)).toEqual({ pauseMs: 250, parallel: 1 });
    // A page read runs up to three queries: half the slots is one read below
    // 12 slots.
    expect(warmPacing(8)).toEqual({ pauseMs: 63, parallel: 1 });
    expect(warmPacing(12)).toEqual({ pauseMs: 42, parallel: 2 });
    expect(warmPacing(16)).toEqual({ pauseMs: 31, parallel: 2 });
    expect(warmPacing(24)).toEqual({ pauseMs: 21, parallel: 4 });
    expect(warmPacing(64)).toEqual({ pauseMs: 8, parallel: 10 });
    // Not a slot count: one slot's pacing, never NaN.
    for (const slots of [Number.NaN, 0, -3, Number.POSITIVE_INFINITY])
      expect(warmPacing(slots)).toEqual({ pauseMs: 500, parallel: 1 });
  });

  it("starts no read while a live reader waits for anfra or half the slots are busy", async () => {
    const admission = { freeUnits: 2, waiting: 1 };
    const state = { stamp: "served:run_1@t1", viewed: [] };
    const { warm, reads } = harness(
      state,
      [{ roles: ["viewer"], attributes: {} }],
      undefined,
      {
        admission: { slots: 4, state: () => admission },
        busyRetryMs: 1,
      },
    );
    const pass = warm.pass();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(reads).toEqual([]);
    // No one waits, but only one of four slots is free: still the readers'.
    Object.assign(admission, { freeUnits: 1, waiting: 0 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(reads).toEqual([]);
    Object.assign(admission, { freeUnits: 2 });
    expect(await pass).toMatchObject({ shapes: 1, reads: 3 });
  });

  it.each([
    [2, 1],
    [8, 1],
    [12, 2],
    [24, 4],
  ])(
    "reads at most half of %i slots' worth of queries at once",
    async (slots, most) => {
      let inFlight = 0;
      let peak = 0;
      const state = { stamp: "served:run_1@t1", viewed: [] };
      const { warm } = harness(
        state,
        [
          { roles: ["viewer"], attributes: {} },
          { roles: ["editor"], attributes: {} },
          { roles: ["admin"], attributes: {} },
        ],
        undefined,
        {
          admission: {
            slots,
            state: () => ({ freeUnits: slots, waiting: 0 }),
          },
          pageRead: {
            start: () =>
              Promise.resolve({
                plan: {
                  queries: [],
                  refused: [],
                  opens: [],
                  dated_sql: { kept: true },
                },
                requests: [],
                run: async () => {
                  inFlight++;
                  peak = Math.max(peak, inFlight);
                  await new Promise((resolve) => setTimeout(resolve, 5));
                  inFlight--;
                },
              } as never),
          },
        },
      );
      expect(await warm.pass()).toMatchObject({ shapes: 3, reads: 9 });
      expect(peak).toBe(most);
    },
  );

  it("waits while a publish is switching", async () => {
    const state = { stamp: "pending:run_2@t2", viewed: [] };
    const { warm, reads } = harness(state, [
      { roles: ["viewer"], attributes: {} },
    ]);
    expect(await warm.pass()).toBeUndefined();
    expect(reads).toEqual([]);
  });

  it("backs off a failing reader-shapes query, logs it once a streak, and starts over once it answers", async () => {
    let clock = 0;
    let failing = 4;
    let asked = 0;
    const lines: { level: string; msg: string; retry_ms?: number }[] = [];
    const { warm, reads } = harness(
      { stamp: "served:run_1@t1", viewed: [] },
      [],
      () => clock,
      {
        readerShapes: () => {
          asked++;
          return failing-- > 0
            ? Promise.reject(new Error("statement timeout"))
            : Promise.resolve([{ roles: ["viewer"], attributes: {} }]);
        },
        logger: createLogger("info", (line) =>
          lines.push(JSON.parse(line) as (typeof lines)[number]),
        ),
      },
    );
    // Waits of one poll (15 s), then 30 s, 60 s and 120 s; no look before
    // its wait has passed runs the query.
    const at = [0, 15_000, 45_000, 105_000];
    for (const [index, time] of at.entries()) {
      clock = time - 1;
      if (index > 0) expect(await warm.pass()).toBeUndefined();
      expect(asked).toBe(index);
      clock = time;
      expect(await warm.pass()).toBeUndefined();
      expect(asked).toBe(index + 1);
    }
    expect(reads).toEqual([]);
    clock = 225_000;
    expect(await warm.pass()).toMatchObject({ shapes: 1, reads: 3 });
    const said = lines.filter(({ msg }) => msg.includes("reader shapes"));
    expect(said).toEqual([
      expect.objectContaining({
        level: "warn",
        msg: "answer warm-up could not read reader shapes",
        retry_ms: 15_000,
      }),
      expect.objectContaining({
        level: "info",
        msg: "answer warm-up read reader shapes again",
        failures: 4,
      }),
    ]);
  });

  it("waits at most five minutes between failing reader-shapes queries", async () => {
    let clock = 0;
    let asked = 0;
    const { warm } = harness(
      { stamp: "served:run_1@t1", viewed: [] },
      [],
      () => clock,
      {
        readerShapes: () => {
          asked++;
          return Promise.reject(new Error("down"));
        },
      },
    );
    for (let round = 0; round < 12; round++) {
      await warm.pass();
      clock += 5 * 60_000;
    }
    expect(asked).toBe(12);
  });

  it("reads nothing while anfra is down, and everything once it is up", async () => {
    let healthy = false;
    const { warm, reads } = harness(
      { stamp: "served:run_1@t1", viewed: [] },
      [{ roles: ["viewer"], attributes: {} }],
      undefined,
      { engineHealthy: () => Promise.resolve(healthy) },
    );
    expect(await warm.pass()).toBeUndefined();
    expect(reads).toEqual([]);
    healthy = true;
    expect(await warm.pass()).toMatchObject({ reads: 3, failed: 0 });
  });

  it("reads a page the engine failed again, each wait twice the last, until it answers", async () => {
    let clock = 0;
    // Page "b" gets an engine error line for one query twice, then answers;
    // page "c" is refused, which is no failure and is not read again, and
    // neither is page "a", whose query ran out of memory.
    let failing = 2;
    const reads: string[] = [];
    const line = (status: number, code = "x") => ({
      block: "0.0",
      part: "value",
      error: { status, code, message: "x" },
    });
    const { warm } = harness(
      { stamp: "served:run_1@t1", viewed: [] },
      [{ roles: ["viewer"], attributes: {} }],
      () => clock,
      {
        pollMs: 1_000,
        pageRead: {
          start: (_principal, path) => {
            reads.push(path);
            return Promise.resolve({
              plan: { queries: [], refused: [] },
              run: async (emit: (line: unknown) => Promise<void>) => {
                if (path === "a") await emit(line(503, "engine_out_of_memory"));
                if (path === "b" && failing-- > 0) await emit(line(502));
                if (path === "c") await emit(line(403));
              },
            } as never);
          },
        },
      },
    );
    expect(await warm.pass()).toMatchObject({
      reads: 2,
      failed: 1,
      retried: 0,
    });
    // Not before one poll has passed; then only the failed page.
    clock = 999;
    expect(await warm.pass()).toBeUndefined();
    clock = 1_000;
    expect(await warm.pass()).toMatchObject({ failed: 1, retried: 1 });
    expect(reads).toEqual(["a", "b", "c", "b"]);
    // It failed again: the next wait is two polls.
    clock = 2_999;
    expect(await warm.pass()).toBeUndefined();
    clock = 3_000;
    expect(await warm.pass()).toMatchObject({
      reads: 1,
      failed: 0,
      retried: 1,
    });
    // Answered: nothing is left to read again.
    clock = 100_000;
    expect(await warm.pass()).toBeUndefined();
    expect(reads).toEqual(["a", "b", "c", "b", "b"]);
  });

  it("forgets the failed reads of a generation once another is served", async () => {
    const state = { stamp: "served:run_1@t1", viewed: [] };
    let clock = 0;
    let fail = true;
    const reads: string[] = [];
    const { warm } = harness(
      state,
      [{ roles: ["viewer"], attributes: {} }],
      () => clock,
      {
        pollMs: 1_000,
        pageRead: {
          start: (_principal, path) => {
            reads.push(path);
            return Promise.resolve({
              plan: { queries: [], refused: [] },
              run: async (emit: (line: unknown) => Promise<void>) => {
                if (fail)
                  await emit({
                    error: { status: 503, code: "x", message: "x" },
                  });
              },
            } as never);
          },
        },
      },
    );
    expect(await warm.pass()).toMatchObject({ failed: 3 });
    fail = false;
    state.stamp = "served:run_2@t2";
    expect(await warm.pass()).toMatchObject({ reads: 3, retried: 0 });
    clock = 100_000;
    expect(await warm.pass()).toBeUndefined();
    expect(reads).toHaveLength(6);
  });

  /** A page read for the tests below: `lines(path)` are the error lines it sends. */
  const failingRead =
    (
      reads: { path: string; at: number }[],
      lines: (path: string) => { status: number }[],
      datasets = 0,
    ) =>
    (_principal: Principal, path: string) => {
      reads.push({ path, at: Date.now() });
      return Promise.resolve({
        plan: {
          queries: Array.from({ length: datasets }, (_, at) => ({
            dataset: `d${String(at)}`,
          })),
          refused: [],
        },
        run: async (emit: (line: unknown) => Promise<void>) => {
          for (const { status } of lines(path))
            await emit({ error: { status, code: "x", message: "x" } });
        },
      } as never);
    };

  it("reads one shape's pages side by side, with no wait between them", async () => {
    let open = 0;
    let most = 0;
    const paths: string[] = [];
    const { warm } = harness(
      { stamp: "served:run_1@t1", viewed: [] },
      [{ roles: ["viewer"], attributes: {} }],
      undefined,
      {
        parallel: 3,
        pageRead: {
          start: (_principal: Principal, path: string) => {
            paths.push(path);
            open++;
            most = Math.max(most, open);
            return Promise.resolve({
              plan: {
                queries: [{ dataset: "d0" }, { dataset: "d1" }],
                refused: [],
              },
              // Every read is still open when the next starts.
              run: async () => {
                await new Promise((resolve) => setTimeout(resolve, 20));
                open--;
              },
            } as never);
          },
        },
      },
    );
    const started = Date.now();
    expect(await warm.pass()).toMatchObject({ reads: 3, failed: 0 });
    expect(most).toBe(3);
    expect(paths.sort()).toEqual(["a", "b", "c"]);
    // One shape's three reads of two datasets each, at once: no spacing by
    // the datasets they read, which was 1.1 s a dataset.
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("reads again a page its own rate limit stopped, and gives up after six failures", async () => {
    let clock = 0;
    const reads: { path: string; at: number }[] = [];
    const { warm } = harness(
      { stamp: "served:run_1@t1", viewed: [] },
      [{ roles: ["viewer"], attributes: {} }],
      () => clock,
      {
        pollMs: 1,
        pageRead: {
          start: failingRead(reads, (path) =>
            path === "a" ? [{ status: 429 }] : [],
          ),
        },
      },
    );
    expect(await warm.pass()).toMatchObject({ failed: 1, gave_up: 0 });
    for (let round = 1; round < 6; round++) {
      clock += 60_000;
      expect(await warm.pass()).toMatchObject({ retried: 1, failed: 1 });
    }
    // The sixth failure in a row: not kept to read again.
    expect(reads.filter(({ path }) => path === "a")).toHaveLength(6);
    clock += 60_000;
    expect(await warm.pass()).toBeUndefined();
  });

  it("stops a pass when anfra goes down, and reads the rest once it is back", async () => {
    let clock = 0;
    let checks = 0;
    let downAfter = 2;
    const reads: { path: string; at: number }[] = [];
    const { warm } = harness(
      { stamp: "served:run_1@t1", viewed: [] },
      [{ roles: ["viewer"], attributes: {} }],
      () => clock,
      {
        pollMs: 1_000,
        // Up for the look and the first read, then down.
        engineHealthy: () => Promise.resolve(++checks <= downAfter),
        pageRead: { start: failingRead(reads, () => []) },
      },
    );
    expect(await warm.pass()).toMatchObject({
      reads: 1,
      failed: 0,
      engine_down: true,
    });
    expect(reads.map(({ path }) => path)).toEqual(["a"]);
    downAfter = Infinity;
    clock = 1_000;
    expect(await warm.pass()).toMatchObject({ reads: 2, retried: 2 });
    expect(reads.map(({ path }) => path)).toEqual(["a", "b", "c"]);
  });

  it("learns no shape from an export, an impersonation, an alert or anyone anonymous", async () => {
    const state = { stamp: "served:run_1@t1", viewed: [] };
    const { warm, reads } = harness(state);
    warm.observe(person({ kind: "anonymous", id: "anonymous" }));
    warm.observe(person({ via: "alert_check" }));
    warm.observe(
      person({
        impersonation: {
          id: "i",
          actor_person_id: "a",
          actor_session_id: "s",
          expires_at: "2026-12-11T00:00:00Z",
        },
      }),
    );
    warm.observe(warmPrincipal({ roles: ["viewer"], attributes: {} }));
    expect(await warm.pass()).toMatchObject({ shapes: 0, reads: 0 });
    expect(reads).toEqual([]);
  });

  it("reads again only what was asked twice, and keeps no large input", async () => {
    const state = { stamp: "served:run_1@t1", viewed: [] };
    const asked: string[] = [];
    const memos: (DecisionMemo | undefined)[] = [];
    const warm = createAnswerWarmUp({
      pool: fakePool(state),
      pageRead: { start: () => Promise.reject(new Error("no pages")) },
      queries: {
        queryPageDataset: (_principal, input) => {
          asked.push(input.aql);
          memos.push(decisionMemo());
          return Promise.resolve({} as never);
        },
      },
      queryAnswers: queryAnswerCache(),
      pagePaths: [],
      readerShapes: () => Promise.resolve([]),
      logger: createLogger("error"),
      pauseMs: 0,
    });
    const reader = person({ via: "api" });
    const read = (aql: string) => ({ dataset: "orders", aql });
    warm.observe(reader);
    warm.repeat(reader, read("twice"));
    warm.repeat(reader, read("twice"));
    warm.repeat(reader, read("once"));
    const large = "x".repeat(17 * 1024);
    warm.repeat(reader, read(large));
    warm.repeat(reader, read(large));
    expect(await warm.pass()).toMatchObject({ repeats: 1, reads: 1 });
    expect(asked).toEqual(["twice"]);
    // Each repeated read asks its questions in a decision scope, as the
    // request it repeats did.
    expect(memos).toHaveLength(1);
    expect(memos[0]).toBeInstanceOf(Map);
  });

  it("reads the repeated reads an anfra outage kept a pass from at the next look", async () => {
    const state = { stamp: "served:run_1@t1", viewed: [] };
    const asked: string[] = [];
    const healthy = [true, false];
    const warm = createAnswerWarmUp({
      pool: fakePool(state),
      pageRead: { start: () => Promise.reject(new Error("no pages")) },
      queries: {
        queryPageDataset: (_principal, input) => {
          asked.push(input.aql);
          return Promise.resolve({} as never);
        },
      },
      queryAnswers: queryAnswerCache(),
      pagePaths: [],
      readerShapes: () => Promise.resolve([]),
      // Up for the look, down before the first repeated read; then up.
      engineHealthy: () => Promise.resolve(healthy.shift() ?? true),
      logger: createLogger("error"),
      pauseMs: 0,
    });
    const reader = person({ via: "api" });
    warm.observe(reader);
    warm.repeat(reader, { dataset: "orders", aql: "twice" });
    warm.repeat(reader, { dataset: "orders", aql: "twice" });
    expect(await warm.pass()).toMatchObject({ engine_down: true, reads: 0 });
    expect(asked).toEqual([]);
    expect(await warm.pass()).toMatchObject({ repeats: 1, reads: 1 });
    expect(asked).toEqual(["twice"]);
    expect(await warm.pass()).toBeUndefined();
  });
});

describe("a warm-up pass's decisions", () => {
  it("are asked in one decision scope per set of reads run side by side", async () => {
    const memos: { path: string; memo: DecisionMemo | undefined }[] = [];
    const warm = createAnswerWarmUp({
      pool: fakePool({ stamp: "served:run_1@t1", viewed: [] }),
      pageRead: {
        start: (_principal, path) => {
          memos.push({ path, memo: decisionMemo() });
          return Promise.resolve({
            plan: {
              queries: [],
              refused: [],
              opens: [],
              dated_sql: { kept: true },
            },
            requests: [],
            run: () => Promise.resolve(),
          } as never);
        },
      },
      queries: {},
      queryAnswers: queryAnswerCache(),
      pagePaths: ["a", "b", "c"],
      readerShapes: () =>
        Promise.resolve([{ roles: ["viewer"], attributes: {} }]),
      logger: createLogger("error"),
      pauseMs: 0,
      parallel: 2,
    });
    await warm.pass();
    // Each read has a scope, so its questions are batched and asked once
    // rather than one check each; the two read together share theirs.
    expect(memos).toHaveLength(3);
    for (const { memo } of memos) expect(memo).toBeInstanceOf(Map);
    const [first, second, third] = memos.map(({ memo }) => memo);
    expect(second).toBe(first);
    expect(third).not.toBe(first);
    // No scope outlives the pass.
    expect(decisionMemo()).toBeUndefined();
  });
});
