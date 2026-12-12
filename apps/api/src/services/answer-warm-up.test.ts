import { describe, expect, it } from "vitest";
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
          plan: { queries: [], refused: [], dated_sql: { kept: true } },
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
    assignedShapes: () => Promise.resolve(shapes),
    logger: createLogger("error"),
    pauseMs: 0,
    spacingMs: 0,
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
    // A page read runs up to three queries: a quarter of the slots is one
    // read below 12 slots.
    expect(warmPacing(8)).toEqual({ pauseMs: 63, parallel: 1 });
    expect(warmPacing(16)).toEqual({ pauseMs: 31, parallel: 1 });
    expect(warmPacing(24)).toEqual({ pauseMs: 21, parallel: 2 });
    expect(warmPacing(64)).toEqual({ pauseMs: 8, parallel: 5 });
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
    [24, 2],
  ])(
    "reads at most a quarter of %i slots' worth of queries at once",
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
                plan: { queries: [], refused: [], dated_sql: { kept: true } },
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
      assignedShapes: () => Promise.resolve([]),
      logger: createLogger("error"),
      pauseMs: 0,
      spacingMs: 0,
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
  });
});
