import type { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach } from "vitest";
import { pageQuery, type Page } from "../../data";
import { close, openAt, PAGE } from "../../test-open";

type Query = {
  aql: string;
  dataset: string;
  limit: number;
  input: { filters: unknown[] };
};
type Answered = { status: number; body: unknown };
export const served: {
  queries: Query[];
  answer?: ((query: Query) => Answered) | undefined;
  /** What the page read adds to the table's own answer. */
  table?: Record<string, unknown> | undefined;
  /** The rows of the comparison period, for a table that shows a change. */
  comparison?: unknown[][] | undefined;
} = { queries: [] };
/** The client of these tests: one page whose table is read, and every query a row opened sends. */
export const breakdownClient = (
  original: typeof import("../../../api/client"),
) => ({
  ...original,
  api: original.createApi({
    baseUrl: "http://api.test",
    fetch: async (request) => {
      const { pathname } = new URL(request.url);
      if (pathname === "/api/v1/me/recents")
        return new Response(null, { status: 204 });
      if (pathname === "/api/v1/query") {
        const query = (await request.json()) as Query;
        served.queries.push(query);
        const { status, body } = (served.answer ?? parts)(query);
        return Response.json(body, { status });
      }
      return new Response(pageAnswer(), {
        headers: { "content-type": "application/x-ndjson" },
      });
    },
  }),
});

export const answer = (fields: string[], records: unknown[][]) => ({
  columns: fields.map((name) => ({ name, semantic_type: null })),
  result: { fields, records },
  result_id: "result",
  next_cursor: null,
  has_more: false,
  total_rows: records.length,
  warnings: [],
});
const METRICS = ["visits", "members", "rating"];
const pageAnswer = () =>
  [
    {
      block: "0.0",
      part: "table",
      answer: {
        ...answer(
          ["kind", ...METRICS],
          [
            ["Gym", 30, 12, 4.5],
            ["Spa", 8, 5, 4],
          ],
        ),
        table_layout: {
          dataset: "shop",
          key: "venues.kind",
          fields: [
            { name: "venues.kind", alias: "kind" },
            ...METRICS.map((name) => ({ name, alias: name })),
          ],
        },
        ...served.table,
      },
    },
    ...(served.comparison === undefined
      ? []
      : [
          {
            block: "0.0",
            part: "table_comparison:shop",
            answer: answer(["kind", "visits"], served.comparison),
          },
        ]),
    { done: true, queries: 1 },
  ]
    .map((line) => `${JSON.stringify(line)}\n`)
    .join("");
export const PARTS = ["kind", "sub_kind", ...METRICS];
/** The parts of both rows: Gym's add up, and Spa's miss one visit. */
export const parts = (): Answered => ({
  status: 200,
  body: answer(PARTS, [
    ["Gym", "Yoga", 10, 6, 4.1],
    ["Gym", "Boxing", 18, 9, 4.8],
    ["Gym", null, 2, 1, null],
    ["Spa", "Day", 7, 5, 4],
  ]),
});
afterEach(() => {
  close();
  served.queries.length = 0;
  served.answer = undefined;
  served.table = undefined;
  served.comparison = undefined;
});

export const TABLE = {
  rows: "venues.kind",
  dataset: "shop",
  breakdown: { by: "venues.sub_kind", kind: "one" },
  columns: METRICS.map((metric) => ({ metric, dataset: "shop" })),
};
const settle = () =>
  act(async () => {
    for (let turn = 0; turn < 8; turn += 1)
      await new Promise((resolve) => setTimeout(resolve, 0));
  });
export const open = async (
  search = "",
  table: Record<string, unknown> = TABLE,
  page: Partial<Page> = {},
  seed: (client: QueryClient) => void = () => undefined,
  viewer = "person:viewer",
) => {
  const metric = (label: string, rollup: string) => ({
    label,
    format: "#,##0.##",
    tags: ["unit:count", `rollup:${rollup}`],
    values: { date: "visits.visited_at" },
  });
  const opened = await openAt(`/pages/sales/overview${search}`, (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      metric_descriptors: {
        viewer,
        items: {
          "shop.visits": metric("Visits", "sum"),
          "shop.members": metric("Members", "distinct"),
          "shop.rating": metric("Rating", "average"),
        },
      },
      sections: [{ blocks: [{ table }] }],
      ...page,
    } as unknown as Page);
    seed(client);
    for (const name of ["read", "table"])
      client.setQueryDefaults(["pages", name], { enabled: true });
  });
  await settle();
  return opened;
};
export const button = (name: string) => {
  const found = [...document.querySelectorAll("button")].find(
    (each) => (each.ariaLabel ?? each.textContent) === name,
  );
  if (found === undefined) throw new Error(`no button ${name}`);
  return found;
};
export const press = async (name: string) => {
  act(() => {
    button(name).click();
  });
  await settle();
};
export const rows = () =>
  [...document.querySelectorAll("tbody tr")].map((row) =>
    [...row.querySelectorAll("th, td")].map((cell) => cell.textContent),
  );
export const notes = () =>
  [...document.querySelectorAll("[data-parts-note]")].map(
    (each) => each.textContent,
  );
