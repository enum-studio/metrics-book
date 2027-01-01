import type * as apiClient from "../../../api/client";
import { filtersOfBlock } from "@metrics-book/charts/drawn-refs";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { pageFilters } from "../../filters";
import { statementQuery } from "./data";

vi.mock("../../../api/client", async (original) => {
  const module = await original<typeof apiClient>();
  return {
    ...module,
    api: module.createApi({
      baseUrl: "http://api.test",
      fetch: (request) => fetch(request),
    }),
  };
});
afterEach(() => {
  vi.unstubAllGlobals();
});

it("says no total before a day is complete, where a count of no days would read 0", async () => {
  const metrics = ["orders", "plan_orders"];
  vi.stubGlobal("fetch", async (request: Request) => {
    const { aql } = (await request.clone().json()) as { aql: string };
    const columns = aql.includes("bucket");
    return Response.json({
      result_id: null,
      columns: [],
      next_cursor: null,
      result: {
        fields: [...(columns ? ["bucket"] : []), "value_0", "value_1"],
        records: columns ? [] : [["0", null]],
      },
    });
  });
  const inputs = {
    lines: metrics.map((metric) => ({ metric: { metric, dataset: "shop" } })),
  };
  const read = (period: string, today: string, through: string) =>
    new QueryClient().query(
      statementQuery(
        inputs,
        filtersOfBlock(
          "profit_and_loss",
          inputs,
          pageFilters(
            [{ name: "period", kind: "period", default: period }],
            {},
            { today, through, weekStarts: "monday" },
          ),
        ),
        null,
        Object.fromEntries(
          metrics.map((metric) => [
            `shop.${metric}`,
            {
              format: "#,##0",
              tags: [],
              values: { date: "orders.date" },
              label: metric,
            },
          ]),
        ),
        "person:p-1",
        undefined,
      ),
    );
  const first = await read("today", "2026-12-01", "2026-11-30");
  expect(first.current).toEqual([null, null]);
  // With a complete day, no orders is a number like any other.
  expect(
    (await read("month_to_date", "2026-12-05", "2026-12-04")).current,
  ).toEqual([0, null]);
});
