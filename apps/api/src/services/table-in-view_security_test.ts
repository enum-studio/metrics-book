import { describe, expect, it } from "vitest";
import type { CatalogPage } from "../access/page-catalog.js";
import { wholeFigures } from "./page-figures.js";
import { blockVisible, pageDatasets, visibleSections } from "./pages.js";

// A table joins several datasets, and a reader may be closed out of one of
// them. What they get must not say it exists: not its column, not a sort by
// it, not a button whose rows it decides.
type Table = NonNullable<
  CatalogPage["sections"][number]["blocks"][number]["table"]
>;
const country = { rows: "orders.country", button: "Country", dataset: "sales" };
const supplier = {
  rows: "invoices.supplier",
  label: "invoices.supplier_name",
  link: "suppliers/[supplier]",
  dataset: "finance",
};
const sold = {
  metric: "net_sales",
  dataset: "sales",
  change: "percent",
} as const;
const margin = {
  metric: "margin",
  dataset: "finance",
  change: "number",
} as const;
const table: Table = {
  rows: country.rows,
  dataset: "sales",
  splits: [country, supplier],
  columns: [sold, margin],
  sort: "margin.change",
  direction: "asc",
  totals: true,
};
const seen = (
  inputs: Table,
  datasets: readonly string[],
  queryable: readonly string[] = datasets,
) =>
  visibleSections(
    [{ title: "Sales", blocks: [{ table: inputs }] }],
    new Set(datasets),
    new Set(queryable),
  )[0]?.blocks[0]?.table;

describe("a table over a dataset its reader may not read", () => {
  it("keeps the table and leaves no trace of the dataset", () => {
    const found = seen(table, ["sales"]);
    expect(found).toEqual({
      rows: country.rows,
      dataset: "sales",
      splits: [country],
      split_key: "table.orders.country.by",
      columns: [sold],
      totals: true,
    });
    const said = JSON.stringify(found);
    for (const name of ["finance", "margin", "supplier"])
      expect(said).not.toContain(name);
  });

  it("derives every date notice from the first visible metric per dataset", () => {
    const dated = { ...margin, follows_period: true } as const;
    const later = { ...sold, metric: "shipped", follows_period: true } as const;
    const mixed = {
      ...table,
      dates: "rows",
      splits: [{ ...country, dates: "rows" as const }, supplier],
      columns: [sold, dated, later],
    };
    expect(seen(mixed, ["sales", "finance"], ["sales"])).toEqual({
      rows: country.rows,
      dataset: "sales",
      dates: "all",
      splits: [{ ...country, dates: "all" }],
      split_key: "table.orders.country.by",
      columns: [sold, later],
      totals: true,
    });
    const extra = { ...sold, metric: "stock", dataset: "inventory" };
    expect(
      seen({ ...mixed, columns: [...mixed.columns, extra] }, [
        "sales",
        "finance",
      ]),
    ).toMatchObject({ dates: "rows", splits: mixed.splits });
    // A catalog predating the per-column markers cannot say whether
    // finance or inventory supplied the dated metric.
    const legacy = { ...mixed, columns: [sold, margin, extra] };
    expect(seen(legacy, ["sales", "finance"])?.dates).toBe("rows");
    expect(seen(legacy, ["sales"])?.dates).toBe("all");
    const hidden = {
      ...sold,
      where: [{ field: "orders.channel", label: "Channel", values: ["x"] }],
    };
    const [page] = wholeFigures([
      [
        {
          blocks: [
            {
              table: { ...mixed, columns: [hidden, ...mixed.columns.slice(1)] },
            },
          ],
        },
      ],
    ]);
    const visible = page?.[0]?.blocks[0]?.table;
    expect(visible).not.toHaveProperty("dates");
    // This answer is for when nobody can say what the reader may open, so it
    // names no other page.
    const { link, ...unlinked } = supplier;
    expect(visible?.splits).toEqual([country, unlinked]);
    expect(JSON.stringify(visible)).not.toContain(link);
  });

  it("tells a drawing the metrics it lists only where the reader may open their dataset", () => {
    const drawn: Table = {
      rows: country.rows,
      dataset: "sales",
      draw: "comparison",
      columns: [{ dimension: "orders.country" }],
      metrics: [
        { metric: "net_sales", dataset: "sales" },
        { metric: "margin", dataset: "finance" },
      ],
    };
    // Closed: the finance metric is not in the answer, nor is its dataset.
    const closed = seen(drawn, ["sales"]);
    expect(closed?.metrics).toEqual([
      { metric: "net_sales", dataset: "sales" },
    ]);
    for (const name of ["finance", "margin"])
      expect(JSON.stringify(closed)).not.toContain(name);
    // Described but not queryable counts as closed, as a column does.
    expect(seen(drawn, ["sales", "finance"], ["sales"])?.metrics).toHaveLength(
      1,
    );
    // Open: both, and the table is not asked to read finance.
    expect(seen(drawn, ["sales", "finance"])).toEqual(drawn);
    // Nothing left to tell is no reason to drop the table.
    const [, finance] = drawn.metrics ?? [];
    const only: Table = { ...drawn, metrics: finance ? [finance] : [] };
    expect(seen(only, ["sales"])?.metrics).toEqual([]);
    expect(seen(only, ["sales"])?.columns).toEqual(drawn.columns);
  });

  it("tells a script's drawing the same, in the shape the catalog gives it (draw and code)", () => {
    const scripted: Table = {
      rows: country.rows,
      dataset: "sales",
      draw: "comparison",
      code: { text: "draw()", sha256: "a".repeat(64) },
      columns: [{ dimension: "orders.country" }],
      metrics: [
        { metric: "net_sales", dataset: "sales" },
        { metric: "margin", dataset: "finance" },
      ],
    };
    const closed = seen(scripted, ["sales"]);
    expect(closed?.metrics).toEqual([
      { metric: "net_sales", dataset: "sales" },
    ]);
    for (const name of ["finance", "margin"])
      expect(JSON.stringify(closed)).not.toContain(name);
    expect(
      seen(scripted, ["sales", "finance"], ["sales"])?.metrics,
    ).toHaveLength(1);
    expect(seen(scripted, ["sales", "finance"])).toEqual(scripted);
  });

  it("is whole for a reader of both", () => {
    expect(seen(table, ["sales", "finance"])).toEqual({
      ...table,
      split_key: "table.orders.country.by",
    });
  });

  it("leaves out a dataset the reader may see described but not query", () => {
    expect(pageDatasets(seen(table, ["sales", "finance"], ["sales"]))).toEqual([
      "sales",
    ]);
  });

  it("omits describe-only rows, splits and tables with no queryable measure", () => {
    const describe = ["sales", "finance"];
    const query = ["sales"];
    expect(
      seen({ ...table, columns: [margin] }, describe, query),
    ).toBeUndefined();
    expect(
      seen({ ...table, splits: [supplier] }, describe, query),
    ).toBeUndefined();
    expect(
      seen({ ...supplier, columns: [sold] }, describe, query),
    ).toBeUndefined();
  });

  it("opens on the first split that is left", () => {
    expect(
      seen({ ...table, splits: [supplier, country], ...supplier }, ["sales"]),
    ).toMatchObject({
      rows: country.rows,
      dataset: "sales",
      splits: [country],
      columns: [sold],
    });
    expect(
      seen({ ...table, splits: [supplier, country], ...supplier }, ["sales"]),
    ).not.toHaveProperty("link");
  });

  it("goes whole when the dataset that decides its rows is closed", () => {
    const single: Table = {
      rows: country.rows,
      dataset: "sales",
      columns: [sold, margin],
    };
    expect(seen(single, ["finance"])).toBeUndefined();
    expect(
      seen({ ...single, splits: [country, country] }, ["finance"]),
    ).toBeUndefined();
  });

  it("goes whole when none of its metrics is left", () => {
    expect(
      seen({ rows: country.rows, dataset: "sales", columns: [margin] }, [
        "sales",
      ]),
    ).toBeUndefined();
  });

  it("keeps a second table's saved split key when its neighbour disappears", () => {
    const sections = visibleSections(
      [{ blocks: [{ table: { ...table, columns: [margin] } }, { table }] }],
      new Set(["sales", "finance"]),
      new Set(["sales"]),
    );
    expect(sections[0]?.blocks).toHaveLength(1);
    expect(sections[0]?.blocks[0]?.table).toMatchObject({
      split_key: "table.orders.country.2.by",
    });
  });

  it("is never cut when a script draws it: the code names every dataset", () => {
    const drawn = { ...table, code: { text: "", sha256: "0".repeat(64) } };
    expect(seen(drawn, ["sales"])).toBeUndefined();
  });

  it("leaves every other block to its own rule", () => {
    const block = { kpi_tiles: { metrics: [sold, margin] } };
    expect(blockVisible(block, new Set(["sales"]), new Set(["sales"]))).toBe(
      false,
    );
  });
});
