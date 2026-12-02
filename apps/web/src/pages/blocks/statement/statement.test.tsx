import type * as apiClient from "../../../api/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { statementQuery } from "./data";
import type { BlockProps } from "../types";
import { pageFilters } from "../../filters";
import Statement from "./index";

it.each(["a4", "letter"])(
  "prints the entity, period and %s page size",
  (size) => {
    const filters = pageFilters(
      [],
      {},
      { today: "2026-11-25", weekStarts: "monday" },
    );
    const html = renderToStaticMarkup(
      <Statement
        inputs={{ size }}
        parameter={{
          name: "order",
          dimension: "orders.number",
          value: "Order 42",
        }}
        filters={filters}
        width="full"
        theme="light"
      />,
    );
    expect(html).toContain("Order 42</h2>");
    expect(html).toContain('dateTime="2026-11-01"');
    expect(html).toContain(`data-statement-size="${size}"`);
  },
);

vi.mock("../../../api/client", async (importOriginal) => {
  const original = await importOriginal<typeof apiClient>();
  return {
    ...original,
    api: original.createApi({
      baseUrl: "http://api.test",
      fetch: (request) => fetch(request),
    }),
  };
});
afterEach(() => vi.unstubAllGlobals());

const labeled: BlockProps = {
  inputs: { label: "orders.order_number", dataset: "sales", size: "letter" },
  parameter: {
    name: "order",
    dimension: "orders.order_id",
    value: "stable-42",
  },
  filters: pageFilters([], {}, { today: "2026-11-25", weekStarts: "monday" }),
  width: "full",
  theme: "light",
};

it("queries the declared entity name under its stable key and prints it", async () => {
  const requests: unknown[] = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    requests.push(await request.json());
    return Response.json({
      total_rows: 1,
      result: { fields: ["entity_name"], records: [["Order 42"]] },
    });
  });
  const client = new QueryClient();
  try {
    await client.query(statementQuery(labeled));
    expect(requests).toEqual([
      {
        dataset: "sales",
        aql: "explore { dimensions { entity_name: orders.order_number } }",
        limit: 2,
        page_size: 2,
        input: {
          ...labeled.filters.input,
          filters: [
            { field: "orders.order_id", operator: "is", values: ["stable-42"] },
          ],
        },
      },
    ]);
    const html = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <Statement {...labeled} />
      </QueryClientProvider>,
    );
    expect(html).toContain("Order 42</h2>");
    expect(html).not.toContain("stable-42</h2>");
    expect(html).toContain('data-statement-size="letter"');
  } finally {
    client.clear();
  }
});

it.each([0, 2, 403])(
  "handles a missing, ambiguous or refused entity name (%i)",
  async (count) => {
    vi.stubGlobal("fetch", () =>
      Promise.resolve(
        count === 403
          ? Response.json(
              { error: "forbidden", message: "No access" },
              { status: 403 },
            )
          : Response.json({
              total_rows: count,
              result: {
                fields: ["entity_name"],
                records: count ? [["First"], ["Second"]] : [],
              },
            }),
      ),
    );
    const client = new QueryClient();
    try {
      const answer = client.query(statementQuery(labeled));
      if (count === 0) expect((await answer).title).toBe("stable-42");
      else
        await expect(answer).rejects.toMatchObject({
          status: count === 403 ? 403 : 422,
        });
    } finally {
      client.clear();
    }
  },
);
