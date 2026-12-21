import { QueryClient } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { customDataQuery } from "./blocks/custom/data";
import { tableQuery } from "./blocks/table/data";
import { pageFilters } from "./filters";

const served = vi.hoisted(() => ({
  answer: undefined as ((request: Request) => Promise<Response>) | undefined,
}));
vi.mock("../api/client", async (importOriginal) => {
  type ClientModule = typeof import("../api/client");
  const original = await importOriginal<ClientModule>();
  return {
    ...original,
    api: original.createApi({
      baseUrl: "http://api.test",
      fetch: (request) => {
        if (served.answer === undefined) throw new Error("no answer set");
        return served.answer(request);
      },
    }),
  };
});

const FILTERS = pageFilters(
  [
    { name: "period", kind: "period", default: "month_to_date" },
    { name: "compare", kind: "compare", default: "prior_period" },
  ],
  {},
  { today: "2026-11-24", weekStarts: "monday" },
);

it("draws every block of a page from the page's descriptors without a metric GET each", async () => {
  const names = ["orders", "profit", "refunds"];
  const refs = names.map((metric) => ({ dataset: "shop", metric }));
  const descriptors = Object.fromEntries(
    names.map((metric) => [
      `shop.${metric}`,
      {
        label: metric,
        format: "#,##0",
        tags: [],
        values: { date: "orders.shipped_on" },
      },
    ]),
  );
  const requests: string[] = [];
  const queries: string[] = [];
  served.answer = async (request) => {
    const path = new URL(request.url).pathname;
    requests.push(path);
    if (path.startsWith("/api/v1/datasets/"))
      return Response.json({
        models: [],
        dimensions: [{ name: "orders.channel" }],
      });
    if (path !== "/api/v1/query") throw new Error(`Unexpected GET ${path}`);
    const payload: unknown = await request.json();
    const { aql } = payload as { aql: string };
    queries.push(aql);
    return Response.json({
      result_id: "r1",
      next_cursor: null,
      columns: [],
      result: aql.includes("bucket:")
        ? { fields: ["bucket", "value"], records: [["2026-11-03", "42"]] }
        : {
            fields: ["value", "orders.channel", "orders", "profit", "refunds"],
            records: [["42", "web", 1, 2, 3]],
          },
    });
  };
  const base = {
    filters: { ...FILTERS, comparison: null },
    parameter: null,
    width: "full",
    theme: "light",
  } as const;
  const client = new QueryClient();
  const inputs = [
    { block: "kpi_tiles", metrics: refs },
    { block: "trend", metrics: refs, annotations: false },
    { block: "notice", metric: refs[0] },
  ];
  for (const each of inputs)
    await client.query(
      customDataQuery(
        { ...base, inputs: each },
        undefined,
        "anonymous",
        descriptors,
      ),
    );
  // A table, drawn by a script or not, reads its rows itself.
  await client.query(
    tableQuery(
      {
        rows: "orders.channel",
        columns: refs.map(({ dataset, metric }) => ({ metric, dataset })),
      },
      base.filters,
      null,
      undefined,
      "anonymous",
      descriptors,
    ),
  );
  expect(
    requests.filter((path) => path.startsWith("/api/v1/metrics/")),
  ).toEqual([]);
  expect(queries.length).toBeGreaterThan(inputs.length + 1);
  expect(queries.every((aql) => aql.includes("orders.shipped_on"))).toBe(true);
});
