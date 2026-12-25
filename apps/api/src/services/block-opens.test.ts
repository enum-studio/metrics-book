import { parse } from "libpg-query";
import { describe, expect, it } from "vitest";
import { asks, blockPage } from "../../test/search-block-pages.js";
import { openingAsks, opensOf } from "./block-opens.js";
import { blockMarkdown } from "./page-markdown-words.js";
import { visibleSections } from "./pages.js";
import { BLOCK_SEARCH_SQL, STEMMED_BLOCK_SEARCH_SQL } from "./search-blocks.js";

const metric = (ref: string) => {
  const [dataset = "", name = ""] = ref.split(".");
  return { dataset, metric: name };
};
const [ON_CATEGORY = [], ON_BRAND = []] = [
  "Which categories come back most?",
  "Which brands come back most?",
].map((text) => asks(text)[0]);
const table = {
  title: "Return rate",
  about: [
    ON_CATEGORY,
    ON_BRAND.map((entry) => ({
      ...entry,
      opens: { split: "products.brand" },
    })),
  ],
  rows: "products.category",
  dataset: "returns",
  splits: [
    { rows: "products.category", dataset: "returns" },
    { rows: "products.brand", dataset: "brands" },
  ],
  columns: [metric("returns.return_rate"), metric("margins.margin")],
};
const { sections } = blockPage("returns", "Returns", [{ blocks: [{ table }] }]);

const served = (...open: string[]) => {
  const datasets = new Set(open);
  const [block] =
    visibleSections(sections, datasets, datasets)[0]?.blocks ?? [];
  if (block === undefined) throw new Error("the table is left out");
  return block;
};

describe("a question's press", () => {
  it("names the split and the filter that holds it", () => {
    const block = served("returns", "brands", "margins");
    expect(openingAsks(block).map(({ opens }) => opens)).toEqual([
      undefined,
      { split: "products.brand", key: "table.products.category.by" },
    ]);
  });

  it.each([
    ["a split", ["returns", "margins"]],
    ["a column", ["returns", "brands"]],
  ])("goes with the block's words where %s is cut", (_, open) => {
    const block = served(...open);
    expect(block.table?.about).toBeUndefined();
    expect(openingAsks(block)).toEqual([]);
    expect(JSON.stringify(openingAsks(block))).not.toContain("products.brand");
  });

  it("is written under its question in the page's Markdown", () => {
    const written = (open: string[]) => {
      const inputs = Object.values(served(...open))[0] ?? {};
      return blockMarkdown(
        inputs,
        { hint: undefined, body: "| Rows |" },
        { inline: String, line: String, code: (value) => `\`${value}\`` },
      );
    };
    expect(written(["returns", "brands", "margins"])).toContain(
      '- Which brands come back most? Opens with `filters` `{"table.products.category.by":["products.brand"]}`.',
    );
    expect(written(["returns", "margins"])).toBe("| Rows |");
  });

  it("is never said for a split the block does not offer", () => {
    const block = served("returns", "brands", "margins");
    expect(opensOf(block, "products.colour")).toBeUndefined();
    expect(opensOf(served("returns", "margins"), "products.brand")).toBe(
      undefined,
    );
  });
});

// Parsed by Postgres's own parser, so a broken statement shows without one.
it("finds blocks with one statement that parses", async () => {
  for (const sql of [BLOCK_SEARCH_SQL, STEMMED_BLOCK_SEARCH_SQL])
    expect((await parse(sql)).stmts).toHaveLength(1);
});
