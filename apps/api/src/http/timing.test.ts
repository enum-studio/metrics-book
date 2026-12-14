import { describe, expect, it } from "vitest";
import type { Principal } from "../access/principal.js";
import type { SemanticEngine } from "../semantic/engine.js";
import {
  RequestTiming,
  STAGES,
  TIMED_ROUTES,
  currentTiming,
  measuredAnswer,
  recordEngineQuery,
  requestTiming,
  serverTiming,
  timeEngine,
  timeEveryMiddleware,
  timedMiddleware,
  timeMethods,
  timeService,
  timed,
  timedSync,
  untimed,
  withTiming,
} from "./timing.js";
import { type AuditLog, withLeading } from "../audit/audit-log.js";

/** A recorder whose spans are given as milliseconds from its origin. */
function spans(
  entries: [(typeof STAGES)[number], number, number][],
): RequestTiming {
  const timing = new RequestTiming();
  for (const [stage, from, to] of entries)
    timing.record(stage, timing.origin + from, timing.origin + to);
  return timing;
}

describe("a request's timing summary", () => {
  it("counts overlapping time once and splits the total by what runs", () => {
    const timing = spans([
      ["page_plan", 0, 20],
      ["catalog", 5, 15],
      ["cerbos", 10, 12],
      // Two queries in parallel lanes.
      ["anfra", 20, 60],
      ["warehouse", 30, 50],
      ["anfra", 25, 55],
      ["warehouse", 40, 52],
      ["audit", 60, 64],
      ["audit", 61, 63],
    ]);
    const summary = timing.summary(timing.origin + 80);
    expect(summary.total_ms).toBe(80);
    expect(summary.warehouse_ms).toBe(22);
    expect(summary.overhead_ms).toBe(58);
    expect(summary.stages.warehouse).toEqual({
      count: 2,
      wall_ms: 22,
      busy_ms: 32,
    });
    expect(summary.stages.audit).toEqual({ count: 2, wall_ms: 4, busy_ms: 6 });
    // Planning yields to the catalog and Cerbos calls it makes, which share
    // the two milliseconds they run together.
    expect(summary.critical_path).toEqual({
      warehouse: 22,
      cerbos: 1,
      audit: 4,
      catalog: 9,
      anfra: 18,
      page_plan: 10,
      other: 16,
    });
    const sum = Object.values(summary.critical_path).reduce(
      (left, right) => left + right,
      0,
    );
    expect(sum).toBeCloseTo(summary.total_ms, 5);
    expect(summary.spans).toBe(9);
  });

  it("shares time between work side by side, not between work and its own statements", () => {
    const timing = spans([
      // One query waits on its audit commit while another masks.
      ["audit", 0, 10],
      ["mask", 0, 10],
      // A catalog read and the statement it runs.
      ["catalog", 10, 20],
      ["db", 12, 18],
      // An anfra call waiting on its compile, beside a Cerbos decision.
      ["anfra", 20, 30],
      ["compile", 20, 30],
      ["cerbos", 20, 30],
    ]);
    const summary = timing.summary(timing.origin + 30);
    expect(summary.critical_path).toEqual({
      audit: 5,
      mask: 5,
      catalog: 10,
      compile: 5,
      cerbos: 5,
      other: 0,
    });
  });

  it("clips spans to the request and keeps counting past its span limit", () => {
    const timing = spans([["store", -5, 5]]);
    for (let at = 0; at < 9000; at++)
      timing.record("audit", timing.origin, timing.origin);
    const summary = timing.summary(timing.origin + 10);
    expect(summary.stages.store?.wall_ms).toBe(5);
    expect(summary.spans).toBe(8192);
    expect(summary.dropped_spans).toBe(809);
  });

  it("places anfra's compile and execution steps inside its call", () => {
    const timing = new RequestTiming();
    const start = timing.origin + 10;
    recordEngineQuery(timing, start, start + 40, {
      steps: [
        { step: "compiling_query", start_ms: 0 },
        { step: "connecting_to_dw", start_ms: 12 },
        { step: "executing_query", start_ms: 15 },
      ],
      end_ms: 35,
    });
    // A replayed answer carries no steps of its own run.
    recordEngineQuery(timing, start + 40, start + 41, undefined);
    const summary = timing.summary(timing.origin + 60);
    expect(summary.stages.compile).toEqual({
      count: 1,
      wall_ms: 12,
      busy_ms: 12,
    });
    expect(summary.warehouse_ms).toBe(20);
    expect(summary.stages.anfra?.count).toBe(2);
    expect(summary.critical_path.anfra).toBe(9);
  });
});

describe("recording spans", () => {
  it("records nothing outside a request and the stage inside one", async () => {
    expect(currentTiming()).toBeUndefined();
    await expect(timed("audit", () => Promise.resolve(1))).resolves.toBe(1);
    const timing = new RequestTiming();
    await withTiming(timing, async () => {
      await timed("audit", () => Promise.resolve());
      await expect(
        timed("cerbos", () => Promise.reject(new Error("no"))),
      ).rejects.toThrow("no");
      expect(() =>
        timedSync("serialize", () => {
          throw new Error("bad");
        }),
      ).toThrow("bad");
    });
    const summary = timing.summary();
    expect(Object.keys(summary.stages)).toEqual([
      "cerbos",
      "audit",
      "serialize",
    ]);
  });

  it("wraps methods in place, keeping sync answers sync", async () => {
    const service = {
      base: 2,
      double(value: number) {
        return value * this.base;
      },
      async later(value: number) {
        await Promise.resolve();
        return value + this.base;
      },
    };
    const same = timeMethods(service, "catalog", ["double", "later"]);
    expect(same).toBe(service);
    const timing = new RequestTiming();
    await withTiming(timing, async () => {
      expect(service.double(3)).toBe(6);
      await expect(service.later(3)).resolves.toBe(5);
    });
    expect(timing.summary().stages.catalog?.count).toBe(2);
  });

  it("counts a begun audit write only from the moment the request waits on it", async () => {
    // An audit log whose writes take 40 ms, timed as main.ts times it.
    const slow: AuditLog = {
      record: () => new Promise((resolve) => setTimeout(resolve, 40)),
    };
    timeMethods(slow, "audit", ["record"]);
    const event = {
      principal: {
        kind: "person" as const,
        id: "timed",
        roles: [],
        attributes: {},
        via: "browser" as const,
        client_id: null,
      },
      requestId: "request",
      action: "query",
      resource: { kind: "dataset", id: "sales" },
      decision: "allow" as const,
    };
    const timing = new RequestTiming();
    await withTiming(timing, async () => {
      const log = withLeading(slow, undefined);
      untimed(() => {
        log.begin(event);
      });
      // The request reads the catalog for 30 ms while the row is written.
      await timed(
        "catalog",
        () => new Promise((resolve) => setTimeout(resolve, 30)),
      );
      await timed("audit", () => log.written());
    });
    const { stages } = timing.summary();
    expect(stages.audit?.count).toBe(1);
    // Only the 10 ms or so left of the write once the request waits on it.
    expect(stages.audit?.wall_ms).toBeLessThan(30);
  });
});

describe("the Server-Timing header", () => {
  it("names only fixed stages, totals first", () => {
    const timing = spans([
      ["cerbos", 0, 3],
      ["warehouse", 3, 5],
    ]);
    expect(serverTiming(timing.summary(timing.origin + 10))).toBe(
      'total;dur=10, warehouse;dur=2, overhead;dur=8, cerbos;dur=3;desc="1"',
    );
  });

  /**
   * Runs the middleware around a route that makes one Cerbos call and
   * answers `status`, as if `route` had matched.
   */
  const served = async (
    principal: Principal | undefined,
    route = "/api/v1/query",
    status = 200,
  ) => {
    const context = {
      var: principal === undefined ? {} : { principal },
      res: new Response("{}", { status }),
    };
    await requestTiming(() => route)(
      context as unknown as Parameters<ReturnType<typeof requestTiming>>[0],
      () => timed("cerbos", () => Promise.resolve()),
    );
    return context.res;
  };

  it("goes to a signed-in caller and never to an anonymous one", async () => {
    const person = { kind: "person", id: "p1" } as Principal;
    const signedIn = await served(person);
    expect(signedIn.headers.get("server-timing")).toMatch(
      /^total;dur=[\d.]+, warehouse;dur=0, overhead;dur=[\d.]+, cerbos;dur=[\d.]+;desc="1"$/u,
    );
    const anonymous = await served({
      kind: "anonymous",
      id: "a1",
    } as Principal);
    expect(anonymous.headers.get("server-timing")).toBeNull();
    const none = await served(undefined);
    expect(none.headers.get("server-timing")).toBeNull();
    // A hidden thing's refusal answers exactly like a missing one's.
    for (const status of [401, 403, 404, 429, 503]) {
      const refused = await served(person, "/api/v1/query", status);
      expect(refused.headers.get("server-timing"), String(status)).toBeNull();
    }
  });

  it("goes only on the named routes, never on a search or a list", async () => {
    const person = { kind: "person", id: "p1" } as Principal;
    expect(
      (await served(person, "/api/v1/pages/:path{.+}/read")).headers.get(
        "server-timing",
      ),
    ).not.toBeNull();
    // A search or a list leaves out what the caller may not see; its timing
    // would show that something was left out.
    for (const path of ["/api/v1/search", "/api/v1/catalog/metrics"]) {
      expect(
        (await served(person, path)).headers.get("server-timing"),
        path,
      ).toBeNull();
    }
    expect([...TIMED_ROUTES]).toEqual([
      "/api/v1/pages/:path{.+}/read",
      "/api/v1/query",
    ]);
  });
});

describe("a measured MCP answer", () => {
  const person = { kind: "person", id: "p1" } as Principal;
  const visitor = { kind: "anonymous", id: "a1" } as Principal;

  it("carries timing only when asked, inside a request, for a signed-in caller", async () => {
    const answer = { rows: 1 };
    expect(measuredAnswer(answer, true, person)).toBe(answer);
    const timing = new RequestTiming();
    await withTiming(timing, async () => {
      await timed("warehouse", () => Promise.resolve());
      expect(measuredAnswer(answer, undefined, person)).toBe(answer);
      expect(measuredAnswer(answer, true, visitor)).toBe(answer);
      const measured = measuredAnswer(answer, true, person);
      expect(measured).toMatchObject({
        rows: 1,
        timing: { stages: { warehouse: { count: 1 } } },
      });
    });
  });
});

// The wrappers sit in front of fail-closed calls: Cerbos, the audit and the
// plan proofs. A refusal must reach the caller as it was thrown.
describe("wrapped calls fail as they did", () => {
  class Unavailable extends Error {}

  it("passes a wrapped method's rejection and a callback call through", async () => {
    const authorizer = {
      authorize: () => Promise.reject(new Unavailable("cerbos")),
      // pg's callback form answers undefined.
      connect: (callback: (error: Error) => void): unknown => {
        callback(new Unavailable("pool"));
        return undefined;
      },
    };
    timeMethods(authorizer, "cerbos", ["authorize", "connect"]);
    const timing = new RequestTiming();
    await withTiming(timing, async () => {
      await expect(authorizer.authorize()).rejects.toBeInstanceOf(Unavailable);
      let seen: unknown;
      const answer: unknown = authorizer.connect((error) => {
        seen = error;
      });
      expect(answer).toBeUndefined();
      expect(seen).toBeInstanceOf(Unavailable);
    });
    // The callback call records no span of its own.
    expect(timing.summary().stages.cerbos?.count).toBe(1);
  });

  it("fails a query whose plan proof or header check fails", async () => {
    const engine = {
      queryRows: async (
        _principal: unknown,
        input: {
          verifyPlan?: (sql: string) => Promise<void>;
          onHeader?: (columns: never[], fields: string[]) => Promise<void>;
        },
      ) => {
        await input.verifyPlan?.("select 1");
        await input.onHeader?.([], ["a"]);
        return { timings: { steps: [], end_ms: 1 } };
      },
      query: () => Promise.resolve({ timings: { steps: [], end_ms: 1 } }),
    } as unknown as SemanticEngine;
    timeEngine(engine);
    const run = (input: object) =>
      engine.queryRows(
        {} as Principal,
        input as Parameters<SemanticEngine["queryRows"]>[1],
        () => Promise.resolve(),
      );
    const timing = new RequestTiming();
    await withTiming(timing, async () => {
      await expect(
        run({ verifyPlan: () => Promise.reject(new Unavailable("plan")) }),
      ).rejects.toBeInstanceOf(Unavailable);
      await expect(
        run({ onHeader: () => Promise.reject(new Unavailable("header")) }),
      ).rejects.toBeInstanceOf(Unavailable);
      const checked: string[] = [];
      await run({
        verifyPlan: (sql: string) => {
          checked.push(sql);
          return Promise.resolve();
        },
        onHeader: (_columns: never[], fields: string[]) => {
          checked.push(...fields);
          return Promise.resolve();
        },
      });
      expect(checked).toEqual(["select 1", "a"]);
    });
    const summary = timing.summary();
    expect(summary.stages.anfra?.count).toBe(3);
    expect(summary.stages.mask?.count).toBe(4);
  });

  it("times a service's per-principal views", async () => {
    const view = { read: () => Promise.resolve(1) };
    const service = {
      forPrincipal: () => view,
      read: () => Promise.reject(new Unavailable("catalog")),
    };
    timeService(service, "catalog");
    const timing = new RequestTiming();
    await withTiming(timing, async () => {
      await expect(service.forPrincipal().read()).resolves.toBe(1);
      await expect(service.read()).rejects.toBeInstanceOf(Unavailable);
    });
    expect(timing.summary().stages.catalog?.count).toBe(2);
  });

  it("shows a download link holder nothing", () => {
    const link = {
      kind: "person",
      id: "p1",
      via: "download_link",
    } as Principal;
    expect(measuredAnswer({}, true, link)).toEqual({});
  });
});

describe("the middleware path", () => {
  const wait = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));

  it("times a middleware's own work around the rest, never the rest", async () => {
    const timing = new RequestTiming();
    const order: string[] = [];
    const middleware = timedMiddleware(
      async (_c: unknown, next: () => Promise<void>) => {
        order.push("before");
        await next();
        order.push("after");
      },
    );
    await withTiming(timing, () =>
      middleware({}, async () => {
        order.push("rest");
        await wait(30);
      }),
    );
    expect(order).toEqual(["before", "rest", "after"]);
    const { stages, total_ms } = timing.summary();
    expect(stages.middleware?.count).toBe(2);
    // The rest's 30 ms are not the middleware's.
    expect(stages.middleware?.wall_ms).toBeLessThan(total_ms - 25);
  });

  it("passes an answer and a refusal through unchanged", async () => {
    const answer = new Response("{}", { status: 414 });
    const answering: (
      c: unknown,
      next: () => Promise<void>,
    ) => Promise<Response> = () => Promise.resolve(answer);
    const answers = timedMiddleware(answering);
    const refusal = new Error("refused");
    const refuses = timedMiddleware(
      async (_c: unknown, next: () => Promise<void>) => {
        await next();
      },
    );
    const timing = new RequestTiming();
    await withTiming(timing, async () => {
      await expect(answers({}, () => Promise.resolve())).resolves.toBe(answer);
      await expect(refuses({}, () => Promise.reject(refusal))).rejects.toBe(
        refusal,
      );
    });
    expect(timing.summary().stages.middleware?.count).toBe(3);
  });

  it("wraps what app.use adds and keeps its path", () => {
    const added: unknown[][] = [];
    const app = {
      use(...handlers: unknown[]) {
        added.push(handlers);
        return this;
      },
    };
    const handler = () => Promise.resolve();
    timeEveryMiddleware(app);
    expect(app.use("/mcp", handler)).toBe(app);
    const [[path, wrapped]] = added as [[unknown, unknown]];
    expect(path).toBe("/mcp");
    expect(wrapped).toBeTypeOf("function");
    expect(wrapped).not.toBe(handler);
  });
});
