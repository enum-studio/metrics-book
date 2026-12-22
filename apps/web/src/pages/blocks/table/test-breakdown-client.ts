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
  /** The part reads a row opened sent. */
  queries: Query[];
  /** The rows read again before a difference is said. */
  rereads: Query[];
  /** What such a read answers; the page's own numbers when unset. */
  again?: unknown[][] | undefined;
  answer?: ((query: Query) => Answered | Promise<Answered>) | undefined;
  /** What the page read adds to the table's own answer. */
  table?: Record<string, unknown> | undefined;
  /** The Total row's own answer, for a table with `totals`. */
  total?: Record<string, unknown> | undefined;
  /** The rows of the comparison period, for a table that shows a change. */
  comparison?: unknown[][] | undefined;
  /** How often the version of the answers was asked for, and what it is. */
  versions: number;
  version: string;
} = { queries: [], rereads: [], versions: 0, version: "v1" };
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
      if (pathname === "/api/v1/cache") {
        served.versions += 1;
        return Response.json({ version: served.version, fresh_seconds: 300 });
      }
      if (pathname === "/api/v1/query") {
        const query = (await request.json()) as Query;
        if (!query.aql.includes("sub_category:")) {
          served.rereads.push(query);
          const asked = METRICS.filter((name) =>
            query.aql.includes(`${name}: `),
          );
          return Response.json(
            answer(["category", ...asked], served.again ?? shownRows(asked)),
          );
        }
        served.queries.push(query);
        const { status, body } = await (served.answer ?? parts)(query);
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
export const METRICS = ["net_sales", "customers", "rating"];
const tableAnswer = answer(
  ["category", ...METRICS],
  [
    ["Footwear", 30, 12, 4.5],
    ["Bags", 8, 5, 4],
  ],
);
/** The category and these metrics of each row the page shows. */
const shownRows = (metrics: readonly string[]) => {
  const { result } = (served.table ?? tableAnswer) as typeof tableAnswer;
  return result.records.map((row) => [
    row[0],
    ...metrics.map((name) => row[result.fields.indexOf(name)]),
  ]);
};
const pageAnswer = () =>
  [
    {
      block: "0.0",
      part: "table",
      answer: {
        ...tableAnswer,
        table_layout: {
          dataset: "shop",
          key: "products.category",
          fields: [
            { name: "products.category", alias: "category" },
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
            answer: answer(["category", "net_sales"], served.comparison),
          },
        ]),
    ...(served.total === undefined
      ? []
      : [{ block: "0.0", part: "table_total:shop", answer: served.total }]),
    { done: true, queries: 1 },
  ]
    .map((line) => `${JSON.stringify(line)}\n`)
    .join("");
export const PARTS = ["category", "sub_category", ...METRICS];
/** The parts of both rows: Footwear's add up, and the bags' miss one sale. */
export const parts = (): Answered => ({
  status: 200,
  body: answer(PARTS, [
    ["Footwear", "Sneakers", 10, 6, 4.1],
    ["Footwear", "Boots", 18, 9, 4.8],
    ["Footwear", null, 2, 1, null],
    ["Bags", "Totes", 7, 5, 4],
  ]),
});
