import { describe, expect, it } from "vitest";
import type { SeenBlock } from "../services/search-blocks.js";
import { addressKey } from "../services/space-blocks.js";
import { listBlocks } from "./blocks.js";
import { renderList } from "./list.js";

const seen: SeenBlock[] = [
  {
    page: { path: "sales", title: "Sales", labels: [] },
    place: "0.1",
    section: "This week",
    block: {
      table: {
        rows: "orders.channel",
        split_key: "table.orders.by",
        splits: [
          { rows: "orders.channel" },
          { rows: "orders.country", button: "Market" },
          { rows: "orders.email" },
        ],
        columns: [{ metric: "net", dataset: "sales" }],
        about: [
          [
            {
              section: "question",
              name: "Question",
              origin: "core",
              text: "Where do we sell?",
            },
          ],
        ],
      },
    },
  },
] as unknown as SeenBlock[];
const node = (label: string, tags: string[] = []) => ({
  label,
  datasets: ["sales"],
  hidden: false,
  tags,
});
const pages = {
  shell: {
    filters: [
      { name: "period", kind: "period" },
      { name: "channel", kind: "dimension", dimension: "orders.channel" },
    ],
  },
  pages: [{ path: "sales", filters: ["period", "channel"] }],
} as unknown as Parameters<typeof listBlocks>[1];

describe("listBlocks", () => {
  it("sends none of the author's words of a block with a withheld number", () => {
    const [block] = listBlocks(
      [
        {
          ...seen[0],
          block: { table: { ...seen[0]?.block.table, title: "Net by market" } },
        },
      ] as unknown as SeenBlock[],
      pages,
      new Map([
        ["orders.channel", node("Channel")],
        ["orders.country", node("Country")],
      ]),
      (metric) => metric === "sales.net",
    );
    expect(block).toMatchObject({ page: { path: "sales" }, questions: [] });
    expect(JSON.stringify(block)).not.toMatch(
      /Net by market|Market"|Where do/u,
    );
  });

  it("names a block, what it asks and how it splits and narrows", () => {
    const [block] = listBlocks(
      seen,
      pages,
      new Map([
        ["orders.channel", node("Channel")],
        ["orders.country", node("Country")],
        ["orders.email", node("Email", ["personal"])],
      ]),
    );
    expect(block).toMatchObject({
      name: "This week",
      kind: "table",
      questions: ["Where do we sell?"],
      metrics: ["sales.net"],
      choices: [
        { label: "Channel", field: "orders.channel" },
        { label: "Market", field: "orders.country" },
      ],
      filters: ["orders.channel"],
    });
    expect(block?.splitBy).not.toContain("Email");
  });

  it("carries what a link to the block and its splits needs", () => {
    const [block] = listBlocks(
      seen,
      pages,
      new Map([["orders.country", node("Country")]]),
    );
    expect(block?.key).toMatch(/^[0-9a-f]{12}$/u);
    expect(block?.key).toBe(seen[0] && addressKey(seen[0].block));
    expect(block?.choices[0]?.opens).toEqual({
      split: "orders.country",
      key: "table.orders.by",
    });
  });

  it("puts a block's own question on its line of the list", () => {
    const list = renderList(listBlocks(seen, pages, new Map()), []);
    expect(list.text).toContain("answers: Where do we sell?");
  });
});
