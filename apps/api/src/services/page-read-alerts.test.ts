import { describe, expect, it } from "vitest";
import type { Principal } from "../access/principal.js";
import type { AlertRead } from "./alerts.js";
import {
  ALERTS_PART,
  createPageRead,
  type PageReadInput,
  type PageReadLine,
  type PageReadOptions,
} from "./page-read.js";
import type { PageAnswer } from "./pages.js";
import type { QueryAnswer, QueryService } from "./query.js";
import type { RateLimiter } from "./rate-limit.js";
import { ServiceError } from "./service-error.js";

// An alerts block is answered inside the page read: its rules evaluated as
// GET /api/v1/alerts evaluates them, its value queries carried by the read.

const DATE = "orders.date";
const SALES = { dataset: "sales", metric: "net_sales" };
const reader = {
  kind: "person",
  id: "reader-1",
  roles: ["admin"],
  via: "browser",
} as unknown as Principal;

const sections: PageAnswer["sections"] = [
  {
    title: "Top",
    blocks: [
      { kpi_tiles: { metrics: [SALES] } },
      // The same name twice and a lone name: each rule once, in order.
      { alerts: { rules: ["sales_down", "orders_down", "sales_down"] } },
    ],
  },
  {
    title: "Below",
    blocks: [
      { trend: { metrics: [SALES] } },
      { alerts: { rules: "late_orders" } },
      // Names no rule: the screen asks for one and reads nothing.
      { alerts: { rules: [] } },
      // More rules than an alerts request takes.
      {
        alerts: {
          rules: Array.from({ length: 21 }, (_, at) => `rule_${String(at)}`),
        },
      },
    ],
  },
];

function answerTo(aql: string): QueryAnswer {
  const fields = [...aql.matchAll(/(\w+):\s/gu)].map((match) => match[1] ?? "");
  return {
    result: { fields, records: [fields.map(() => "1")] },
    columns: fields.map((name) => ({ name })),
    total_rows: 1,
    result_id: null,
  } as unknown as QueryAnswer;
}

/** A read over fakes that records the order of its work and each alerts call. */
function read(
  evaluate: (rules: readonly string[]) => Promise<unknown[]> = (rules) =>
    Promise.resolve(rules.map((rule) => ({ rule }))),
) {
  const order: string[] = [];
  const calls: { rules: readonly string[]; read: AlertRead }[] = [];
  // The result writer slots each query was given.
  const writers = new Set<unknown>();
  const limiter = {
    take: () => Promise.resolve({ allowed: true }),
    peek: () => Promise.resolve({ allowed: true }),
  } as unknown as RateLimiter;
  const queries: Pick<
    QueryService,
    "queryDataset" | "queryPageDataset" | "weekStarts"
  > = {
    weekStarts: "monday",
    queryDataset: (_principal, input, options) => {
      order.push("query");
      writers.add(options?.resultWriters);
      return Promise.resolve(answerTo(input.aql));
    },
  };
  const pageRead = createPageRead({
    pages: {
      getPage: () =>
        Promise.resolve({
          days: { today: "2026-11-24", through: "2026-11-23" },
          sections,
          filter_definitions: [
            { name: "period", kind: "period", default: "last_month" },
          ],
          filters: ["period"],
          parameter: null,
          areas: [],
        }),
    },
    catalog: {
      forPrincipal: () => ({
        getMetric: () => Promise.resolve({ values: { date: DATE } }),
        pageMetricDescriptors: (_, names) =>
          Promise.resolve(
            Object.fromEntries(
              names.map((name) => [name, { values: { date: DATE } }]),
            ),
          ),
        catalogTree: () => Promise.reject(new Error("Not read here")),
        tableSchema: () => Promise.reject(new Error("Not read here")),
      }),
    },
    queries,
    datasets: { rowRules: () => [] },
    alerts: {
      evaluateInRead: (_principal, rules, at) => {
        order.push(`alerts ${rules.join(",")}`);
        calls.push({ rules, read: at });
        return evaluate(rules) as ReturnType<
          NonNullable<
            Parameters<typeof createPageRead>[0]["alerts"]
          >["evaluateInRead"]
        >;
      },
    },
    limiter,
  });
  return {
    order,
    calls,
    writers,
    async run(
      principal: Principal = reader,
      input: PageReadInput = {},
      options?: PageReadOptions,
    ) {
      const started = await pageRead.start(
        principal,
        "sales/overview",
        input,
        "request-1",
        options,
      );
      const lines: PageReadLine[] = [];
      await started.run((line) => {
        lines.push(line);
      });
      // Lines land as their work does: by block, to compare.
      const alerts = lines
        .flatMap((line) =>
          "block" in line && line.part === ALERTS_PART ? [line] : [],
        )
        .sort((left, right) => left.block.localeCompare(right.block));
      return { started, lines, alerts };
    },
  };
}

describe("an alerts block in the page read", () => {
  it("evaluates each block's rules once, carried by the read, in the page's order", async () => {
    const page = read();
    const { started, alerts } = await page.run();
    expect(started.alerts).toEqual([
      { block: "0.1", rules: ["sales_down", "orders_down"] },
      { block: "1.1", rules: ["late_orders"] },
    ]);
    expect(alerts).toEqual([
      {
        block: "0.1",
        part: "alerts",
        alerts: [{ rule: "sales_down" }, { rule: "orders_down" }],
      },
      { block: "1.1", part: "alerts", alerts: [{ rule: "late_orders" }] },
      // Refused as GET /api/v1/alerts refuses 21 rules, never evaluated.
      {
        block: "1.3",
        part: "alerts",
        error: expect.objectContaining({
          status: 400,
          code: "invalid_query",
          field: "rules",
        }) as unknown,
      },
    ]);
    expect(page.calls.map(({ rules }) => rules)).toEqual([
      ["sales_down", "orders_down"],
      ["late_orders"],
    ]);
    // Each takes the read's request and the rank of the query after it, so
    // anfra runs it where the page draws it. No read token: each value query
    // pays its own, as through GET /api/v1/alerts.
    // Its value queries share the read's result writer slots, the very
    // ones its other queries hold, so the read stays within them.
    expect(page.writers.size).toBe(1);
    const [slots] = page.writers;
    expect(slots).toBeDefined();
    for (const { read: carried } of page.calls) {
      expect(carried).toEqual({
        requestId: "request-1",
        place: { rank: carried.place?.rank, read: "request-1" },
        resultWriters: slots,
      });
    }
    // The first follows the tiles' query; the last follows every query.
    const ranks = page.calls.map(({ read: carried }) => carried.place?.rank);
    expect(ranks).toEqual([
      started.plan.queries.findIndex((query) => query.priority > 1),
      started.plan.queries.length,
    ]);
    expect(ranks[0]).toBeGreaterThan(0);
  });

  it("reads no alerts for an anonymous reader", async () => {
    const page = read();
    const { alerts, started } = await page.run({
      kind: "anonymous",
    } as unknown as Principal);
    expect(alerts).toEqual([]);
    expect(started.alerts).toEqual([]);
    expect(page.calls).toEqual([]);
  });

  it("leaves alerts out of a preview or export render, whose page asks GET /api/v1/alerts", async () => {
    // The renderer checks each rule and its datasets on that request
    // (stack/runner report_previews.py), so a render's read never carries them.
    const preview = {
      kind: "service_account",
      id: "report_preview",
      roles: ["viewer"],
      via: "api",
    } as unknown as Principal;
    const exported = {
      ...reader,
      via: "api",
      page_export: {
        format: "pdf",
        alert_rules: ["sales_down"],
        query_datasets: ["sales"],
        filters: [],
        conditions: [],
      },
    } as unknown as Principal;
    for (const principal of [preview, exported]) {
      const page = read();
      const { alerts, started } = await page.run(principal);
      expect(alerts).toEqual([]);
      expect(started.alerts).toEqual([]);
      expect(page.calls).toEqual([]);
    }
  });

  it("reads only the blocks asked for, and only those a reader shows", async () => {
    const only = read();
    expect((await only.run(reader, { blocks: ["1.1"] })).alerts).toEqual([
      { block: "1.1", part: "alerts", alerts: [{ rule: "late_orders" }] },
    ]);
    const shown = read();
    const { alerts } = await shown.run(
      reader,
      {},
      {
        alerts: (block) => block === "0.1",
      },
    );
    expect(alerts.map(({ block }) => block)).toEqual(["0.1"]);
    expect(shown.calls).toHaveLength(1);
  });

  it("refuses a block as its evaluation refuses it, and the rest still reads", async () => {
    const page = read((rules) =>
      rules.includes("late_orders")
        ? Promise.reject(
            new ServiceError(
              409,
              "values_unavailable",
              "The metric has no declared expected range.",
            ),
          )
        : Promise.resolve(rules.map((rule) => ({ rule }))),
    );
    const { alerts, lines } = await page.run();
    expect(alerts.find(({ block }) => block === "1.1")).toEqual({
      block: "1.1",
      part: "alerts",
      error: {
        status: 409,
        code: "values_unavailable",
        message: "The metric has no declared expected range.",
      },
    });
    expect(alerts.find(({ block }) => block === "0.1")).toHaveProperty(
      "alerts",
    );
    expect(lines.at(-1)).toMatchObject({ done: true });
  });

  it("fails the read on an error that is not a refusal", async () => {
    const page = read(() => Promise.reject(new TypeError("broken")));
    await expect(page.run()).rejects.toThrow("broken");
  });
});
