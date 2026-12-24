import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { roleUrl } from "../../test/database.js";
import { asks, blockPage, NODES } from "../../test/search-block-pages.js";
import type { CatalogPage } from "../access/page-catalog.js";
import type { Authorizer } from "../access/authorize.js";
import { readableFigures, wholeFigures } from "./page-figures.js";
import { visibleSections } from "./pages.js";
import { readerBlocks, searchBlocks } from "./search-blocks.js";
import { createWordStems } from "./search-words.js";
import { blockAt, blockKey } from "./space-blocks.js";

// What a block says of itself names what it shows, so it reaches only a reader
// who sees the block whole (docs/specs/2026-12-23-questions-on-blocks.md, D4).

const db = new pg.Pool({ connectionString: roleUrl("api_rw") });
afterAll(() => db.end());
// One store for every reader here, as the service has.
const shared = createWordStems();

const margin = { dataset: "finance", metric: "margin" };
const sales = { dataset: "sales", metric: "net_sales" };

/** A finance block, then a table with one finance column, then a sales block. */
const PROFIT: CatalogPage["sections"][number] = {
  title: "Profit",
  blocks: [
    {
      kpi_tiles: {
        title: "Secret margin",
        about: asks("What is our hidden surcharge worth?"),
        metrics: [margin],
      },
    },
  ],
};
const MARKETS: CatalogPage["sections"][number] = {
  title: "Markets",
  blocks: [
    {
      table: {
        title: "Margin by market",
        about: asks("Which market carries the surcharge?"),
        rows: "sales.market",
        columns: [sales, margin],
        dataset: "sales",
      },
    },
    { trend: { title: "Sales over time", metrics: [sales] } },
  ],
};
const SECTIONS = [PROFIT, MARKETS];
const PAGE = blockPage("markets", "Markets", SECTIONS);
/** The same project as a reader without finance would write it. */
const WITHOUT = blockPage("markets", "Markets", [MARKETS]);

const ALL = new Set(["sales", "finance"]);
const SOME = new Set(["sales"]);

const search = async (
  page: CatalogPage,
  datasets: ReadonlySet<string>,
  query: string,
  limit = 10,
  stems = shared,
) => {
  const { blocks } = await readerBlocks(
    { pool: db, authorizer: {} as never, catalog: {} as never },
    {} as never,
    { visible: [page], datasets, queryable: datasets, labels: undefined },
  );
  return searchBlocks(
    db,
    blocks,
    { nodes: NODES, text: (value) => value, valueNames: {} },
    {
      query,
      limit,
      capped: false,
      rank: (position) => 1 / (60 + position),
      stems,
    },
  );
};

const QUERIES = [
  "what is our hidden surcharge worth",
  "secret margin",
  "contribution margin",
  "which market carries the surcharge",
  "net sales by market",
  "sales over time",
];

describe("a block's words reach only a reader who sees it whole", () => {
  it("names a block left out of the view nowhere, and counts it nowhere", async () => {
    for (const query of QUERIES)
      for (const limit of [1, 10]) {
        const answer = await search(PAGE, SOME, query, limit);
        expect(JSON.stringify(answer)).not.toMatch(/secret|surcharge/iu);
        expect(answer).toEqual(await search(WITHOUT, SOME, query, limit));
      }
    // It is there for whoever may see it.
    expect(
      (await search(PAGE, ALL, "hidden surcharge worth")).anchors[0]?.name,
    ).toBe("Secret margin");
  });

  it("answers each reader from a full store of words as from an empty one", async () => {
    // Filled by the reader who sees everything, then read by one who does not.
    for (const datasets of [ALL, SOME, ALL])
      for (const query of QUERIES)
        for (const limit of [1, 10])
          expect(await search(PAGE, datasets, query, limit)).toEqual(
            await search(PAGE, datasets, query, limit, createWordStems()),
          );
    expect((await search(PAGE, ALL, "surcharge", 1)).truncated).toBe(true);
    expect(
      JSON.stringify(await search(PAGE, SOME, "market surcharge")),
    ).not.toMatch(/secret|surcharge/iu);
  });

  it("serves a trimmed block without its title and questions, found by neither", async () => {
    const whole = await search(PAGE, ALL, "which market carries the surcharge");
    expect(whole.anchors[0]?.name).toBe("Margin by market");
    expect((await search(PAGE, SOME, "surcharge")).anchors).toEqual([]);
    const [trimmed] = (await search(PAGE, SOME, "market")).anchors;
    expect(trimmed?.name).toBe("Markets");
    expect(trimmed?.summary).toBe("Net sales");

    const view = visibleSections(SECTIONS, SOME, SOME);
    const table = view[0]?.blocks[0]?.table;
    expect(table).not.toHaveProperty("title");
    expect(table).not.toHaveProperty("about");
    expect(view[0]?.blocks[1]?.trend?.title).toBe("Sales over time");
    expect(
      visibleSections(SECTIONS, ALL, ALL)[1]?.blocks[0]?.table?.title,
    ).toBe("Margin by market");
  });

  it("looks in no guide, no page kept from search and no entity page", async () => {
    const shown = (path: string, rest: Partial<CatalogPage> = {}) =>
      blockPage(path, "Markets", [MARKETS], rest);
    const { blocks } = await readerBlocks(
      { pool: db, authorizer: {} as never, catalog: {} as never },
      {} as never,
      {
        visible: [
          shown("markets"),
          shown("guides/markets", { kind: "guide" }),
          shown("hidden", { search: false }),
          shown("products/[product]", {
            parameter: "product",
            dimension: "sales.product",
          }),
        ],
        datasets: ALL,
        queryable: ALL,
        labels: undefined,
      },
    );
    expect([...new Set(blocks.map(({ page }) => page.path))]).toEqual([
      "markets",
    ]);
  });

  it("serves a map without its heat layer without its words", async () => {
    const map = {
      map: {
        title: "Surcharge by place",
        about: asks("Where does the surcharge bite?"),
        dataset: "sales",
        metric: sales,
        heat: { metric: margin },
      },
    } as CatalogPage["sections"][number]["blocks"][number];
    const sections: CatalogPage["sections"] = [
      { title: "Places", blocks: [map] },
    ];
    const cut = visibleSections(sections, SOME, SOME)[0]?.blocks[0]?.map;
    expect(cut).not.toHaveProperty("heat");
    expect(cut).not.toHaveProperty("title");
    expect(cut).not.toHaveProperty("about");
    expect(visibleSections(sections, ALL, ALL)).toEqual(sections);
    const page = blockPage("places", "Places", sections);
    expect((await search(page, SOME, "surcharge")).anchors).toEqual([]);
    expect((await search(page, ALL, "surcharge")).anchors[0]?.name).toBe(
      "Surcharge by place",
    );
  });

  it("drops the words of a tile block that loses what a tile applies to", () => {
    const tiles = {
      kpi_tiles: {
        title: "Stores with parking",
        about: asks("How do stores with parking do?"),
        metrics: [
          {
            ...sales,
            applies_when: {
              field: "stores.has_parking",
              values: [true],
              source: "finance",
            },
          },
        ],
      },
    };
    const sections: CatalogPage["sections"] = [{ blocks: [tiles] }];
    const cut = visibleSections(sections, SOME, SOME)[0]?.blocks[0]?.kpi_tiles;
    expect(cut?.metrics).toEqual([sales]);
    expect(cut).not.toHaveProperty("title");
    expect(cut).not.toHaveProperty("about");
    expect(visibleSections(sections, ALL, ALL)).toEqual(sections);
    expect(wholeFigures([sections])[0]?.[0]?.blocks[0]?.kpi_tiles).toEqual(cut);
  });

  it("drops the words of a block that loses a limited figure", async () => {
    const limited = {
      ...sales,
      label: "Sales in the north",
      where: [{ field: "sales.region", values: ["north"] }],
    };
    const sections: CatalogPage["sections"] = [
      {
        blocks: [
          {
            kpi_tiles: {
              title: "North and all",
              about: asks("How is the north doing?"),
              metrics: [sales, limited],
            },
          },
          { kpi_tiles: { title: "All sales", metrics: [sales] } },
        ],
      },
    ];
    const authorizer = {
      authorize: () => Promise.resolve([]),
    } as unknown as Authorizer;
    const { pages } = await readableFigures(
      { pool: db, authorizer, catalog: {} as never },
      {} as never,
      [sections],
      // A row rule protects the metric's dataset.
      () =>
        Promise.resolve({ tags: null, ruled: new Set(["sales.net_sales"]) }),
    );
    const [cut, whole] = pages[0]?.[0]?.blocks ?? [];
    expect(cut?.kpi_tiles?.metrics).toEqual([sales]);
    expect(cut?.kpi_tiles).not.toHaveProperty("title");
    expect(cut?.kpi_tiles).not.toHaveProperty("about");
    expect(whole?.kpi_tiles?.title).toBe("All sales");
  });

  it("gives an id that opens only what stands at that place of the reader's own page", async () => {
    const view = visibleSections(SECTIONS, SOME, SOME);
    const { anchors } = await search(PAGE, SOME, "market sales over time");
    expect(anchors.length).toBeGreaterThan(0);
    for (const { id } of anchors) {
      const [, path, place = "", key] =
        /^block:(.+)\/([0-9]+\.[0-9]+)-([0-9a-f]{12})$/u.exec(id) ?? [];
      expect(path).toBe("markets");
      const block = blockAt(view, place);
      expect(block && blockKey(block).slice(0, 12)).toBe(key);
    }
  });
});
