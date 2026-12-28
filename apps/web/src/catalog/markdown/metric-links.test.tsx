import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { treeQuery, type Tree } from "../../api/catalog";
import { HintsDrawn } from "../../pages/hint";
import { linked, operands } from "../metric/queries";
import { MetricSheetContext, type SheetMetric } from "../metric/sheet-link";
import { catalogHref, lookup } from "../terms/data";
import { Markdown } from "./markdown";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const metric = (dataset: string, name: string, summary: string | null) => ({
  dataset,
  name,
  label: name === "sales" ? "Total sales" : null,
  tier: null,
  summary,
});
const TEMPLATE = "template:shop@1/shop";
const tree = {
  domains: [
    {
      name: null,
      metrics: [
        metric(
          "shop",
          "sales",
          "All **sales** less [what came back](/catalog/metrics/shop/refunds). By day.",
        ),
        metric("shop", "refunds", null),
        metric(TEMPLATE, "sales", null),
      ],
    },
  ],
  terms: [],
} as unknown as Tree;
const SALES = "/catalog/metrics/shop/sales";

let root: Root | undefined;
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
});

async function show(
  text: string,
  {
    drawn = true,
    open,
    find = lookup(tree),
  }: {
    drawn?: boolean;
    open?: (metric: SheetMetric) => void;
    find?: ComponentProps<typeof Markdown>["lookup"];
  } = {},
) {
  const client = new QueryClient();
  client.setQueryData(treeQuery.queryKey, tree);
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <MetricSheetContext value={open}>
          <HintsDrawn value={drawn}>
            <Markdown text={text} lookup={find} />
          </HintsDrawn>
        </MetricSheetContext>
      ),
    }),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await act(async () => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await router.load();
  });
}
const links = () =>
  [...document.querySelectorAll("a")].map((link) => [
    link.textContent,
    link.getAttribute("href"),
  ]);

/** What the box says when the pointer rests on the only link. */
function pointed() {
  const name = document.querySelector("a .explained");
  if (name === null) return undefined;
  act(() => {
    name.dispatchEvent(
      Object.assign(new MouseEvent("pointerover", { bubbles: true }), {
        pointerType: "mouse",
      }),
    );
    vi.advanceTimersByTime(200);
  });
  return document.querySelector("[data-explained]")?.textContent;
}

it("draws a link to a metric with its own words, and says the metric's name and first sentence", async () => {
  await show(`Read [what we sold](${SALES}) first.`);
  expect(document.body.textContent).toBe("Read what we sold first.");
  expect(links()).toEqual([["what we sold", SALES]]);
  expect(pointed()).toBe("Total salesAll sales less what came back.");
});

it("says the same for the older form", async () => {
  await show("Read [[sales]] first.");
  expect(links()).toEqual([["sales", SALES]]);
  expect(pointed()).toBe("Total salesAll sales less what came back.");
});

it("opens the metric in the sheet where a page has one", async () => {
  const open = vi.fn();
  await show(`Read [what we sold](${SALES}).`, { open });
  act(() => {
    document
      .querySelector("a")
      ?.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
      );
  });
  expect(open.mock.calls[0]?.[0]).toEqual({ dataset: "shop", metric: "sales" });
});

it("opens no second box inside an open (?), and none without a sentence", async () => {
  await show(`Read [what we sold](${SALES}).`, { drawn: false });
  expect(links()).toHaveLength(1);
  expect(document.querySelector(".explained")).toBeNull();
  act(() => root?.unmount());
  document.body.replaceChildren();
  await show("Read [refunds](/catalog/metrics/shop/refunds).");
  expect(links()).toHaveLength(1);
  expect(document.querySelector(".explained")).toBeNull();
});

it.each([
  ["the reader's list lacks", "/catalog/metrics/shop/secret"],
  ["stands in another dataset", "/catalog/metrics/stock/sales"],
])("reads a metric that %s as plain words", async (_, href) => {
  const text = `See [some *words*](${href}).`;
  await show(text);
  expect(links()).toEqual([]);
  expect(document.body.textContent).toBe("See some words.");
  act(() => root?.unmount());
  document.body.replaceChildren();
  const resolve = operands(tree, "shop");
  await show(text, { find: (key) => linked(resolve(key)) });
  expect(links()).toEqual([]);
  expect(document.body.textContent).toBe("See some words.");
});

it("finds a metric by its address, in the text's own scope", () => {
  const project = operands(tree, "stock");
  expect(project(SALES)?.target).toEqual({ dataset: "shop", metric: "sales" });
  expect(operands(tree, TEMPLATE)(SALES)?.target).toEqual({
    dataset: TEMPLATE,
    metric: "sales",
  });
  expect(project("/catalog/metrics/stock/sales")).toBeUndefined();
  expect(catalogHref(lookup(tree)(SALES))).toBe(SALES);
  expect(lookup(tree)(`${SALES}/values`)).toBeUndefined();
});
