import type * as apiClient from "../../../api/client";
import { ANONYMOUS_TABLE_ROWS } from "@metrics-book/charts/page-queries";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { pageFilters } from "../../filters";
import { scenarioDataQuery } from "./data";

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

const INPUTS = {
  series: {
    by: "shop.day",
    dataset: "shop",
    metrics: [{ metric: "sales", dataset: "shop" }],
    max_rows: 20_000,
  },
  outputs: [{ name: "total", label: "Total", formula: "sum(sales)" }],
};

it.each([
  [true, ANONYMOUS_TABLE_ROWS + 1, ANONYMOUS_TABLE_ROWS + 1, true],
  [true, ANONYMOUS_TABLE_ROWS + 1, ANONYMOUS_TABLE_ROWS, false],
  [false, 20_001, ANONYMOUS_TABLE_ROWS + 1, false],
] as const)(
  "for an anonymous reader (%s) asks at most %i rows and, over %i rows, works out nothing: %s",
  async (anonymous, limit, count, overCap) => {
    const requests: Request[] = [];
    vi.stubGlobal("fetch", (request: Request) => {
      requests.push(request);
      return Promise.resolve(
        Response.json({
          result_id: "series",
          total_rows: count,
          result: {
            fields: ["scenario_by", "value_0"],
            records: Array.from({ length: count }, (_, index) => [index, 1]),
          },
          next_cursor: null,
        }),
      );
    });
    const client = new QueryClient();
    client.setQueryData(["catalog", "metric", "shop.sales"], {
      values: { date: null },
    });
    const answer = await client.query(
      scenarioDataQuery(
        {
          inputs: INPUTS,
          filters: pageFilters(
            [],
            {},
            { today: "2026-11-24", weekStarts: "monday" },
          ),
          parameter: null,
        },
        undefined,
        anonymous,
      ),
    );
    const body = (await requests
      .find((request) => request.method === "POST")
      ?.json()) as { limit: number };
    expect(body.limit).toBe(limit);
    expect(answer.rowCap).toBe(limit - 1);
    expect(answer.overCap).toBe(overCap);
    expect(answer.rows).toHaveLength(overCap ? 0 : count);
  },
);
