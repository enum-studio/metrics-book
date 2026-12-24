import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import type { Block } from "./blocks/types";
import { PinnedBlock } from "./content";
import { pageQuery, type Page } from "./data";
import { pageFilters } from "./filters";
import { close, openAt, PAGE, SHELL, TODAY } from "./test-open";

// A block's `title` is drawn by the page, whatever draws the block
// (docs/specs/2026-12-23-questions-on-blocks.md, D1).

afterEach(close);

const metric = { dataset: "shop", metric: "sales" };
const table = { rows: "shop.name", columns: [metric] };
/** Every kind that takes a title, with enough inputs to stand on a page. */
const KINDS: Record<string, object> = {
  kpi_tiles: { metrics: [metric] },
  trend: { metrics: [metric] },
  table,
  pivot: { rows: ["shop.name"], columns: "shop.kind", metric },
  map: { dataset: "shop", metric: "sales" },
  waterfall: { metric },
  bridge: { metric },
  drivers: { metric },
  statement: { dataset: "shop", label: "shop.name" },
  profit_and_loss: { rows: [metric] },
  metric_card: { metric },
  custom: { script: "own" },
};

/** The heading of each kind's block, as markup, with our drawing or a script's. */
async function headings(draw: boolean) {
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      filter_definitions: [],
      filters: [],
      sections: [
        {
          blocks: Object.entries(KINDS).map(([kind, inputs]) => ({
            [kind]: {
              ...inputs,
              title: `The ${kind}`,
              ...(draw && kind !== "custom" && { draw: "own" }),
            },
          })),
        },
      ],
    } as Page);
  });
  const found = Object.fromEntries(
    Object.keys(KINDS).map((kind) => [
      kind,
      [
        ...document.querySelectorAll(
          `[data-block="${kind}"] [data-block-title]`,
        ),
      ].map((each) => each.outerHTML),
    ]),
  );
  close();
  return found;
}

it("heads every kind the same, whether our drawing or a script's", async () => {
  const ours = await headings(false);
  expect(ours).toEqual(
    Object.fromEntries(
      Object.keys(KINDS).map((kind) => [
        kind,
        [`<h3 data-block-title="true">The ${kind}</h3>`],
      ]),
    ),
  );
  expect(await headings(true)).toEqual(ours);
});

it("adds nothing round a block without a title", async () => {
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      filter_definitions: [],
      filters: [],
      sections: [{ blocks: [{ kpi_tiles: { metrics: [metric] } }, { table }] }],
    } as Page);
  });
  expect(document.querySelectorAll("[data-block]")).toHaveLength(2);
  expect(
    document.querySelector(".block-titled, [data-block-title]"),
  ).toBeNull();
});

it.each([
  ["Sales by country", 0],
  ["A name of my own", 1],
])(
  "draws a saved block's title only where its card says another name (%s)",
  (namedAbove, drawn) => {
    const Drawing: Block = () => <p>Figures</p>;
    const page = {
      ...PAGE,
      sections: [
        { blocks: [{ table: { ...table, title: "Sales by country" } }] },
      ],
    } as Page;
    const element = document.body.appendChild(document.createElement("div"));
    const root = createRoot(element);
    act(() => {
      root.render(
        <QueryClientProvider client={new QueryClient()}>
          <PinnedBlock
            page={page}
            place="0.0"
            filters={pageFilters(
              SHELL.filters,
              {},
              { today: TODAY, weekStarts: "monday" },
            )}
            theme="light"
            blocks={{ table: Drawing }}
            namedAbove={namedAbove}
          />
        </QueryClientProvider>,
      );
    });
    expect(element.textContent).toContain("Figures");
    expect(element.querySelectorAll("[data-block-title]")).toHaveLength(drawn);
    act(() => {
      root.unmount();
    });
    element.remove();
  },
);

it("leaves a block's title to the page: no drawing of ours reads it", () => {
  const blocks = join(import.meta.dirname, "blocks");
  const reads =
    /\binputs(?:\([^)]*\))?\??(?:\.title\b|\[["']title["']\])|\binputsOf\([^)]*\)\??\.title\b|\{[^{}=]*\btitle\b[^{}]*\}\s*=\s*(?:props\.inputs|inputs\b|inputsOf\()/u;
  const found = readdirSync(blocks, { recursive: true, encoding: "utf8" })
    .filter(
      (file) => /\.tsx?$/u.test(file) && !/\.(test|fixture)\./u.test(file),
    )
    .filter((file) => reads.test(readFileSync(join(blocks, file), "utf8")));
  // The script host names its frame and its CSV file by it, and draws no text
  // of it.
  expect(found).toEqual(["custom/index.tsx"]);
});
