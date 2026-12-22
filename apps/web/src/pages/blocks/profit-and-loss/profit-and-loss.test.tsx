import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { statementLines } from "@metrics-book/charts/profit-and-loss";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { StatementData } from "./data";
import { Statement } from "./index";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
let shown: StatementData;
let short = false;
afterEach(() => {
  shown = data;
  short = false;
  act(() => root?.unmount());
  document.body.replaceChildren();
});

const ref = (metric: string) => ({ metric, dataset: "shop" });
const lines = statementLines({
  lines: [
    { section: "Sales" },
    { metric: ref("net_sales"), base: true },
    { metric: ref("cost_of_goods"), sign: -1 },
    {
      label: "Fulfilment",
      sign: -1,
      lines: [{ metric: ref("order_costs") }, { metric: ref("return_costs") }],
    },
    { metric: ref("profit"), total: true },
    { metric: ref("margin"), ratio: true },
  ],
});
const names = [
  "Sales",
  "Net sales",
  "Cost of goods",
  "Fulfilment",
  "Order costs",
  "Return costs",
  "Profit",
  "Margin",
];
/** Raw amounts as the api answers them; the block shows costs negative. */
const data: StatementData = {
  lines: lines.map((line, index) => ({
    ...line,
    name: names[index] ?? "",
    format:
      line.kind === "ratio" ? "0.0%" : line.ref === null ? null : "[$€]#,##0",
    lowerIsBetter: false,
  })),
  grain: "month",
  steps: ["2026-11-01", "2026-12-01"],
  current: [null, 1000, 600, null, 50, 30, 320, 0.32],
  comparison: [null, 800, 500, null, 50, 20, 230, 0.2875],
  cells: [
    [null, null],
    [600, 400],
    [360, 240],
    [null, null],
    [30, 20],
    // A hair above nothing: the statement writes it as nil, not "-€0".
    [20, 0.004],
    [190, 130],
    [0.3167, 0.325],
  ],
  withheld: [],
};

shown = data;
const GROUPS = data.lines
  .filter((line) => line.children.length > 0)
  .map((line) => line.index);

function Folding({ expanded }: { expanded: boolean }) {
  const [folded, fold] = useState<ReadonlySet<number>>(
    () => new Set(expanded ? [] : GROUPS),
  );
  return (
    <Statement
      data={shown}
      short={short}
      brand={{ locale: "en-GB", currency: "EUR" }}
      filters={{
        compare: "prior_year",
        range: { start: "2026-11-01", end: "2026-12-10" },
      }}
      folded={folded}
      fold={fold}
    />
  );
}

async function show(expanded = true) {
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => <Folding expanded={expanded} />,
    }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await act(async () => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await router.load();
  });
}
const rows = () =>
  [...document.querySelectorAll("tbody tr")].map((row) =>
    [...row.children].map((cell) => cell.textContent.trim()),
  );

it("adds down: costs show negative, a group sums its lines and the bottom line closes the statement", async () => {
  await show();
  const headers = [...document.querySelectorAll("thead th")].map((cell) =>
    cell.textContent.trim(),
  );
  expect(headers).toEqual([
    "Line",
    "Nov 2026",
    "Dec 2026to date",
    "Total",
    "% of net sales",
    "vs last year",
  ]);
  expect(rows()).toEqual([
    ["Sales"],
    [
      "Net sales",
      "€600",
      "€400",
      "€1,000",
      "100.0%",
      expect.stringContaining("25.0%"),
    ],
    [
      "Cost of goods",
      "−€360",
      "−€240",
      "−€600",
      "−60.0%",
      expect.stringContaining("20.0%"),
    ],
    [
      "Fulfilment",
      "−€50",
      "−€20",
      "−€80",
      "−8.0%",
      expect.stringContaining("14.3%"),
    ],
    [
      "Order costs",
      "−€30",
      "−€20",
      "−€50",
      "−5.0%",
      expect.stringContaining("0.0%"),
    ],
    [
      "Return costs",
      "−€20",
      "–",
      "−€30",
      "−3.0%",
      expect.stringContaining("50.0%"),
    ],
    [
      "Profit",
      "€190",
      "€130",
      "€320",
      "32.0%",
      expect.stringContaining("39.1%"),
    ],
    // A rate adds to nothing: no share, and its change is in points.
    [
      "Margin",
      "31.7%",
      "32.5%",
      "32.0%",
      "",
      expect.stringContaining("3.3 pt"),
    ],
  ]);
  const returns = [...document.querySelectorAll("tbody tr")][5];
  expect(
    returns
      ?.querySelector("td:nth-child(3) [aria-label]")
      ?.getAttribute("aria-label"),
  ).toBe("Nil");
  const verdicts = [...document.querySelectorAll("td[data-change]")].map(
    (cell) => cell.getAttribute("data-verdict"),
  );
  // Costs rising is worse; a cost that held still is flat.
  expect(verdicts).toEqual([
    "better",
    "worse",
    "worse",
    "flat",
    "worse",
    "better",
    "better",
  ]);
  expect(
    [...document.querySelectorAll("tbody tr")].map((row) =>
      row.getAttribute("data-row"),
    ),
  ).toEqual([
    "section",
    "line",
    "line",
    "group",
    "line",
    "line",
    "bottom",
    "ratio",
  ]);
  expect(
    document.querySelector('a[href="/catalog/metrics/shop/net_sales"]')
      ?.textContent,
  ).toBe("Net sales");
});

it("folds a group's lines away and opens them again", async () => {
  await show(false);
  expect(rows().map((row) => row[0])).toEqual([
    "Sales",
    "Net sales",
    "Cost of goods",
    "Fulfilment",
    "Profit",
    "Margin",
  ]);
  const fold = document.querySelector<HTMLButtonElement>(
    "button[aria-expanded]",
  );
  expect(fold?.getAttribute("aria-expanded")).toBe("false");
  act(() => fold?.click());
  expect(fold?.getAttribute("aria-expanded")).toBe("true");
  expect(rows().map((row) => row[0])).toContain("Order costs");
});

it("writes amounts short on request: millions with two decimals, thousands with one, the exact amount in the title", async () => {
  shown = {
    ...data,
    current: [null, 13_580_136, 7_320_315, null, 56_700, 999, 5_940_000, 0.32],
    comparison: [null, 800, 500, null, 50, 20, 230, 0.2875],
    cells: data.cells.map(() => [null, null]),
  };
  short = true;
  await show();
  const total = (name: string) => {
    const row = [...document.querySelectorAll("tbody tr")].find((each) =>
      each.querySelector("th")?.textContent.includes(name),
    );
    return row?.querySelector("td[data-total] span");
  };
  expect(total("Net sales")?.textContent).toBe("€13.58M");
  expect(total("Net sales")?.getAttribute("title")).toBe("€13,580,136");
  expect(total("Cost of goods")?.textContent).toBe("\u2212€7.32M");
  expect(total("Order costs")?.textContent).toBe("\u2212€56.7K");
  // Below a thousand stays whole and has no other title.
  expect(total("Return costs")?.textContent).toBe("\u2212€999");
  expect(total("Return costs")?.getAttribute("title")).toBeNull();
});

it("keeps whole amounts without the option", async () => {
  shown = { ...data, current: [null, 13_580_136, 0, null, 0, 0, 0, 0.32] };
  await show();
  const row = [...document.querySelectorAll("tbody tr")].find((each) =>
    each.querySelector("th")?.textContent.includes("Net sales"),
  );
  expect(row?.querySelector("td[data-total]")?.textContent).toBe("€13,580,136");
});
