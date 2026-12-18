/*
 * What the server answers in the tests of rows that open, and the client that
 * asks it. It imports nothing of the app: a mock of the client waits for this
 * file, and the app waits for the client.
 */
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
export const METRICS = ["visits", "members", "rating"];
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
