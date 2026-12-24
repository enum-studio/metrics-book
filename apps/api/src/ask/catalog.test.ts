import { describe, expect, it } from "vitest";
import { catalogEntries, type CatalogRow } from "./catalog.js";

const row = (over: Partial<CatalogRow> & { id: string }): CatalogRow => ({
  kind: "metric",
  name: "net",
  label: "Net sales",
  description: "**Read it by:** orders.country, orders.email",
  dataset: "sales",
  datasets: [],
  attrs: {
    short_name: "Sales",
    aliases: ["Sales", "revenue", "Secret plan"],
    definition_text: "Money taken.",
    aql: "sum(orders.amount)",
    values: { date: "dates.day", breakdowns: {} },
  },
  ...over,
});
const dimension = (field: string, attrs: unknown): CatalogRow =>
  row({
    id: `dimension:${field}`,
    kind: "dimension",
    name: field.split(".")[1] ?? "",
    label: null,
    dataset: null,
    datasets: ["sales"],
    attrs,
  });
const rows = [
  row({ id: "metric:sales.net" }),
  row({ id: "metric:finance.cost", name: "cost", dataset: "finance" }),
  row({
    id: "metric:sales.helper",
    name: "helper",
    attrs: { hidden: true },
  }),
  // Ordinary catalog tags, which protect nothing.
  dimension("orders.country", {
    tags: ["term", "template:ecommerce@1"],
    hidden: false,
  }),
  dimension("orders.email", { policy_tags: ["pii"], hidden: false }),
];

describe("catalogEntries", () => {
  it("lists what this reader may query, with no formula and no tagged field", () => {
    const { metrics } = catalogEntries(rows, new Set(["sales"]), (value) =>
      value === "Secret plan" ? null : value,
    );
    expect(metrics).toEqual([
      {
        dataset: "sales",
        name: "net",
        label: "Net sales",
        shortName: "Sales",
        alsoCalled: ["revenue"],
        definition: "Money taken.",
        splits: [{ field: "orders.country", label: "country" }],
      },
    ]);
  });

  it("marks a metric that has no date, which no period can narrow", () => {
    const { metrics } = catalogEntries(
      [
        row({ id: "metric:sales.net" }),
        row({
          id: "metric:sales.stock",
          name: "stock",
          attrs: { values: { breakdowns: {} } },
        }),
      ],
      new Set(["sales"]),
    );
    expect(metrics.map(({ name, undated }) => [name, undated])).toEqual([
      ["net", undefined],
      ["stock", true],
    ]);
  });

  it("reads a field's label as this reader may", () => {
    const field = {
      ...dimension("orders.country", { policy_tags: [] }),
      label: "Country of [[secret]]",
    };
    const label = (text?: (value: string) => string | null) =>
      catalogEntries([field], new Set(["sales"]), text).fields.get(
        "orders.country",
      )?.label;
    expect(label()).toBe("Country of [[secret]]");
    expect(label((value) => value.replace("[[secret]]", "a metric"))).toBe(
      "Country of a metric",
    );
    expect(label(() => null)).toBe("country");
  });

  it("leaves a field out when its policy tags cannot be read", () => {
    const { metrics } = catalogEntries(
      [
        rows[0] as CatalogRow,
        dimension("orders.country", { policy_tags: "pii" }),
      ],
      new Set(["sales"]),
    );
    expect(metrics[0]?.splits).toEqual([]);
  });
});
