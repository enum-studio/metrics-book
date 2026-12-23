import { describe, expect, it } from "vitest";
import type { SeenBlock } from "../services/search-blocks.js";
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

  it("puts a block's own question on its line of the list", () => {
    const list = renderList(listBlocks(seen, pages, new Map()), []);
    expect(list.text).toContain("answers: Where do we sell?");
  });
});
