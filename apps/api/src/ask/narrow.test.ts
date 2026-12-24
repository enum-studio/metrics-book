import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { roleUrl } from "../../test/database.js";
import { type ListBlock, type ListMetric, renderList } from "./list.js";
import { narrowList } from "./narrow.js";

const db = new pg.Pool({ connectionString: roleUrl("api_rw") });
afterAll(() => db.end());

const metric = (name: string, label: string): ListMetric => ({
  dataset: "sales",
  name,
  label,
  shortName: null,
  alsoCalled: [],
  definition: `The ${label.toLowerCase()} of the period.`,
  splits: [{ field: "orders.country", label: "Country" }],
});
const block = (name: string, key: string): ListBlock => ({
  page: { path: name, title: "Overview" },
  place: "0.0",
  key: "0123456789ab",
  section: undefined,
  name,
  kind: "table",
  questions: [`How are ${name}?`],
  metrics: [key],
  splitBy: [],
  choices: [],
  buttons: [],
  filters: [],
});
const metrics = [
  ...Array.from({ length: 200 }, (_, n) =>
    metric(`parcel_${String(n)}`, `Parcel weight ${String(n)}`),
  ),
  metric("refunds", "Refunds paid back"),
];
const blocks = [
  ...Array.from({ length: 100 }, (_, n) =>
    block(`parcels ${String(n)}`, `sales.parcel_${String(n)}`),
  ),
  block("refunds", "sales.refunds"),
];

describe("narrowList", () => {
  it("sends the whole list while it fits", async () => {
    const small = await narrowList(db, "refunds", blocks, metrics, 1_000_000);
    expect(small.text).toBe(renderList(blocks, metrics).text);
  });

  it("keeps what search finds, under the cap", async () => {
    const list = await narrowList(
      db,
      "what did we refund?",
      blocks,
      metrics,
      4000,
    );
    expect(list.text.length).toBeLessThanOrEqual(4000);
    expect([...list.refs.blocks.values()].map((each) => each.name)).toContain(
      "refunds",
    );
    expect([...list.refs.metrics.values()].map((each) => each.name)).toContain(
      "refunds",
    );
  });

  it("finds a block by the question written on it", async () => {
    const asked = {
      ...block("stock", "sales.parcel_0"),
      questions: ["Which shelves empty first?"],
    };
    const list = await narrowList(
      db,
      "which shelves are emptying?",
      [...blocks, asked],
      metrics,
      4000,
    );
    expect(list.text).toContain("answers: Which shelves empty first?");
  });

  it("passes over a block too wide to send, and takes the next", async () => {
    const wide = {
      ...block("refunds overview", "sales.refunds"),
      questions: ["refunds ".repeat(600)],
    };
    const list = await narrowList(
      db,
      "refunds",
      [wide, ...blocks],
      metrics,
      4000,
    );
    expect([...list.refs.blocks.values()].map((each) => each.name)).toContain(
      "refunds",
    );
  });

  it("still fills the list when no word matches", async () => {
    const list = await narrowList(db, "hvad så?", blocks, metrics, 4000);
    expect(list.refs.metrics.size).toBeGreaterThan(5);
    expect(list.text.length).toBeLessThanOrEqual(4000);
  });
});
