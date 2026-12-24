import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { roleUrl } from "../../test/database.js";
import { asks, blockPage, NODES } from "../../test/search-block-pages.js";
import type { CatalogPage } from "../access/page-catalog.js";
import {
  blockRefs,
  readerBlocks,
  searchBlocks,
  type SeenBlock,
} from "./search-blocks.js";
import { createWordStems } from "./search-words.js";

const db = new pg.Pool({ connectionString: roleUrl("api_rw") });
const stems = createWordStems();
afterAll(() => db.end());

const DATASETS = new Set(["sales", "returns", "marketing"]);
const metric = (ref: string) => {
  const [dataset = "", name = ""] = ref.split(".");
  return { dataset, metric: name };
};
const RETURNS = {
  table: {
    title: "Returns by reason",
    about: asks("Why are customers sending things back?"),
    rows: "returns.reason",
    columns: [metric("returns.return_rate")],
    dataset: "returns",
  },
};
const OPERATIONS = blockPage("operations", "Operations and returns", [
  {
    title: "Delivery and returns",
    blocks: [
      { kpi_tiles: { metrics: [metric("sales.orders")] } },
      RETURNS,
      { prose: { text: "Why are customers sending things back?" } },
    ],
  },
]);
const SALES = blockPage("sales", "Sales", [
  {
    title: "Net sales by month",
    blocks: [{ trend: { metrics: [metric("sales.net_sales")] } }],
  },
  {
    blocks: [
      {
        table: {
          rows: "marketing.platform",
          columns: [metric("sales.net_sales")],
          dataset: "marketing",
        },
      },
      { kpi_tiles: { metrics: [metric("sales.net_sales")] } },
      { trend: { metrics: [metric("sales.net_sales")] } },
    ],
  },
]);
const PAGES: CatalogPage[] = [OPERATIONS, SALES];

const seen = async (pages: CatalogPage[] = PAGES, labels?: string[]) =>
  (
    await readerBlocks(
      // No block here holds a limited figure, so nothing else is read.
      { pool: db, authorizer: {} as never, catalog: {} as never },
      {} as never,
      {
        visible: pages,
        datasets: DATASETS,
        queryable: DATASETS,
        labels,
      },
    )
  ).blocks;

const WORDS = {
  nodes: NODES,
  text: (value: string) => value,
  valueNames: {
    "marketing.platform": {
      names: { meta_ads: "Meta Ads" },
      also_called: { meta_ads: ["Facebook"] },
    },
  },
};

async function find(
  query: string,
  blocks?: SeenBlock[],
  { limit = 10, capped = true } = {},
) {
  return searchBlocks(db, blocks ?? (await seen()), WORDS, {
    query,
    limit,
    capped,
    rank: (position) => 1 / (60 + position),
    stems,
  });
}
const names = async (...asked: Parameters<typeof find>) =>
  (await find(...asked)).anchors.map(({ name }) => name);

describe("search finds a block of a page", () => {
  it("answers with the block, its page, its first question and where to open it", async () => {
    const { anchors } = await find("why are people sending stuff back?");
    expect(anchors[0]).toEqual({
      kind: "block",
      id: expect.stringMatching(
        /^block:operations\/0\.1-[0-9a-f]{12}$/u,
      ) as string,
      name: "Returns by reason",
      summary: "Why are customers sending things back?",
      aliases: [],
      labels: [],
      page: { path: "operations", title: "Operations and returns" },
      score: 1 / 61,
      from_template: false,
      strong: true,
    });
  });

  it("finds a block by one shared word of its metric, field, value or page", async () => {
    // "Send-backs" is the metric's other name, "reason" its rows.
    expect(await names("send-backs")).toEqual(["Returns by reason"]);
    expect(await names("what reason do they give")).toEqual([
      "Returns by reason",
    ]);
    // Facebook is another word for a value of the rows.
    expect(await names("is facebook worth the money?")).toEqual([
      "Table on Sales",
    ]);
    expect(await names("unrelated salesperson")).toEqual([]);
  });

  it("names a block without a title by its section, else its kind and page", async () => {
    const { anchors } = await find("revenue", undefined, { capped: false });
    expect(anchors.map(({ name }) => name).sort()).toEqual([
      "KPI tiles on Sales",
      "Net sales by month",
      "Table on Sales",
      "Trend on Sales",
    ]);
    // Without a question the summary says what it measures.
    expect(anchors.map(({ summary }) => summary)).toEqual(
      Array<string>(4).fill("Net sales"),
    );
  });

  it("puts a word of a title before the same word of a name", async () => {
    expect((await names("net sales by month"))[0]).toBe("Net sales by month");
  });

  it("reads no prose", async () => {
    const answer = await find("why are customers sending things back");
    expect(answer.anchors.map(({ name }) => name)).toEqual([
      "Returns by reason",
    ]);
  });

  it("keeps to two blocks of a page unless blocks alone were asked for", async () => {
    const capped = await find("revenue");
    expect(capped.anchors).toHaveLength(2);
    expect(capped.truncated).toBe(true);
    const all = await find("revenue", undefined, { capped: false });
    expect(all.anchors).toHaveLength(4);
    expect(all.truncated).toBe(false);
  });

  it("returns at most five when no kind was named", async () => {
    const many = Array.from({ length: 4 }, (_, index) =>
      blockPage(`sales-${String(index)}`, "Sales", SALES.sections),
    );
    const blocks = await seen(many);
    expect((await find("revenue", blocks)).anchors).toHaveLength(5);
    expect(
      (await find("revenue", blocks, { capped: false })).anchors,
    ).toHaveLength(10);
  });

  it("looks only in pages with a wanted label", async () => {
    const pages = [{ ...OPERATIONS, labels: ["ops"] }, SALES];
    expect((await find("revenue", await seen(pages, ["ops"]))).anchors).toEqual(
      [],
    );
    expect(await seen(pages, ["ops"])).toHaveLength(2);
  });

  it("cuts a block's links as its page does, so its key is the same", async () => {
    const statement = {
      profit_and_loss: { dataset: "sales", link: "sales" },
    } as CatalogPage["sections"][number]["blocks"][number];
    const page = blockPage("close", "Close", [{ blocks: [statement] }]);
    const kept = (await seen([page, SALES]))[0]?.block;
    expect(kept).toEqual(statement);
    // A page the reader may not open is named nowhere.
    expect((await seen([page]))[0]?.block).toEqual({
      profit_and_loss: { dataset: "sales" },
    });
  });

  it("reads nothing of how a block is drawn", () => {
    const refs = blockRefs({
      custom: {
        datasets: ["sales"],
        metrics: [metric("sales.net_sales")],
        script: "reorder_planner",
        settings: [{ name: "weeks", value: ["a.b"] }],
        code: { text: "const x = data.net", sha256: "0".repeat(64) },
        draw: "bars.js",
      },
    });
    expect(refs).toEqual({
      metrics: new Set(["sales.net_sales"]),
      fields: new Set(),
      labels: new Set(),
    });
  });
});

describe("a hit whose question needs a press", () => {
  const ON_CATEGORY = asks("Which categories come back most?")[0] ?? [];
  const ON_BRAND = asks("Which brands come back most?")[0] ?? [];
  const page = blockPage("brands", "Brands", [
    {
      blocks: [
        {
          table: {
            about: [
              ON_CATEGORY,
              ON_BRAND.map((entry) => ({
                ...entry,
                opens: { split: "returns.brand" },
              })),
            ],
            rows: "returns.category",
            dataset: "returns",
            splits: [{ rows: "returns.category" }, { rows: "returns.brand" }],
            columns: [metric("returns.return_rate")],
          },
        },
      ],
    },
  ]);
  const hit = async (query: string) =>
    (
      await searchBlocks(db, await seen([page]), WORDS, {
        query,
        limit: 5,
        capped: false,
        rank: (position) => 1 / position,
        stems,
      })
    ).anchors[0];

  it("carries the press of the question that was asked", async () => {
    expect(await hit("which brands come back")).toMatchObject({
      summary: "Which brands come back most?",
      opens: { split: "returns.brand", key: "table.returns.category.by" },
    });
  });

  it("carries none where the question the block opens on was asked", async () => {
    const found = await hit("which categories come back");
    expect(found?.summary).toBe("Which categories come back most?");
    expect(found).not.toHaveProperty("opens");
  });
});
