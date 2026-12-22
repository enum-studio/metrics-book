import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { MetricSelect } from "./blocks/metric-select";
import { PivotGrid } from "./blocks/pivot";
import { TrendTable } from "./blocks/trend";
import { PageDefinition } from "./definition-context";
import type { Page } from "./data";
import { HintsDrawn } from "./hint";
import { useMeanings, type Meanings } from "./meanings";

// Which names a page explains, and to whom. How the text opens:
// shell/explained.test.tsx; a table's headings: blocks/table/table.test.tsx.

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const SALES = { label: "Net sales", text: "What customers paid." };
const page = {
  descriptions: {
    viewer: "person:a",
    metrics: { "shop.net_sales": SALES },
    dimensions: { "orders.country": { label: null, text: "Where it ships." } },
  },
} as unknown as Page;
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});

function show(
  draw: (meanings: Meanings) => ReactNode,
  { viewer = "person:a", drawn = true } = {},
) {
  const Draw = () => draw(useMeanings(viewer as "anonymous"));
  act(() => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <PageDefinition.Provider value={page}>
        <HintsDrawn.Provider value={drawn}>
          <Draw />
        </HintsDrawn.Provider>
      </PageDefinition.Provider>,
    );
  });
  return [...document.querySelectorAll("[aria-description]")].map((each) => [
    each.textContent,
    each.getAttribute("aria-description"),
  ]);
}
const pivot = (meanings: Meanings) => (
  <PivotGrid
    pivot={{ rows: "orders.country", columns: "orders.channel", heat: false }}
    metric="net_sales"
    cells={[{ r: "DK", c: "web", v: 1 }]}
    partial={false}
    truncated={false}
    totals={null}
    format={String}
    meanings={meanings}
  />
);

it("explains a pivot's axes, a trend table's heading and the metric a menu has picked", () => {
  // A field without a description, here the channel, keeps its name alone.
  expect(show(pivot)).toEqual([["Country", "Country: Where it ships."]]);
  act(() => root?.unmount());
  expect(
    show((meanings) => (
      <>
        <TrendTable
          label="Sales"
          meaning={meanings.metric("shop", "net_sales", "Sales")}
          grain="day"
          current={[]}
          previous={[]}
          comparisonLabel="Last year"
          format={null}
          brand={{ locale: "en", currency: "EUR" }}
          better={null}
        />
        <MetricSelect
          label="Sort by"
          meaning={meanings.metric("shop", "net_sales", "Sales")}
        />
      </>
    )),
  ).toEqual([
    ["Sales", "Net sales: What customers paid."],
    ["Sort by", "Net sales: What customers paid."],
  ]);
  expect(document.querySelector("select")?.getAttribute("aria-label")).toBe(
    "Sort by",
  );
});

it("explains nothing to another viewer, and nothing where a (?) is not drawn", () => {
  expect(show(pivot, { viewer: "person:b" })).toEqual([]);
  act(() => root?.unmount());
  expect(show(pivot, { drawn: false })).toEqual([]);
});

it("names the page that holds a metric's definition only where a block asks, and never where nothing is explained", () => {
  const seen: unknown[] = [];
  const ask = (
    opens: boolean,
    options?: { drawn?: boolean; viewer?: string },
  ) => {
    const Draw = () => {
      const meanings = useMeanings(
        (options?.viewer ?? "person:a") as "anonymous",
        opens,
      );
      seen.push(meanings.metric("shop", "net_sales", "Sales"));
      return null;
    };
    act(() => {
      root = createRoot(
        document.body.appendChild(document.createElement("div")),
      );
      root.render(
        <PageDefinition.Provider value={page}>
          <HintsDrawn.Provider value={options?.drawn ?? true}>
            <Draw />
          </HintsDrawn.Provider>
        </PageDefinition.Provider>,
      );
    });
    act(() => root?.unmount());
  };
  ask(false);
  ask(true);
  // An export, a print and a preview draw nothing to point at, so no link.
  ask(true, { drawn: false });
  // Another viewer's page sentences are not this one's.
  ask(true, { viewer: "person:b" });
  expect(seen).toEqual([
    { name: "Net sales", text: "What customers paid." },
    {
      name: "Net sales",
      text: "What customers paid.",
      opens: { dataset: "shop", metric: "net_sales" },
    },
    undefined,
    undefined,
  ]);
});
