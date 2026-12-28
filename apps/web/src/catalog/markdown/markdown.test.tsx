import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createRootRoute,
  createRouter,
  createMemoryHistory,
  RouterProvider,
  linkOptions,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { Markdown } from "./markdown";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const lookup = (key: string) =>
  key === "stock_value"
    ? linkOptions({
        to: "/catalog/metrics/$dataset/$metric",
        params: { dataset: "shop", metric: key },
      })
    : ["channel", "visit"].includes(key)
      ? linkOptions({
          to: "/catalog/terms/$name",
          params: { name: `dimension:stock.${key}` },
        })
      : undefined;
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});
async function show(
  text: string,
  name?: string | ((key: string) => string | undefined),
) {
  const routeTree = createRootRoute({
    component: () => (
      <Markdown
        text={text}
        lookup={lookup}
        label={typeof name === "string" ? () => name : name}
      />
    ),
  });
  const router = createRouter({
    routeTree,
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
  return router;
}
it("preserves ordinary prose even when a word is a lookup key", async () => {
  await show("The first page of the visit, in the channel.");
  expect(document.body.textContent).toBe(
    "The first page of the visit, in the channel.",
  );
  expect(document.querySelector("a")).toBeNull();
});
it("links metric keys in inline code and tables, term fields, and wiki metric keys", async () => {
  await show(
    "Use `stock_value`, `channel` and [[stock_value]].\n\n| Metric |\n| --- |\n| `stock_value` |",
  );
  expect(
    [...document.querySelectorAll("a")].map((link) =>
      link.getAttribute("href"),
    ),
  ).toEqual([
    "/catalog/metrics/shop/stock_value",
    "/catalog/terms/dimension%3Astock.channel",
    "/catalog/metrics/shop/stock_value",
    "/catalog/metrics/shop/stock_value",
  ]);
  expect(document.querySelector("a code")?.textContent).toBe("stock_value");
  expect(document.querySelector("table a")?.textContent).toBe("stock_value");
});
it("keeps explicit and reference links intact without nested links", async () => {
  await show(
    "[`channel`](/catalog/terms/one) and [`channel`][ref].\n\n[ref]: /catalog/terms/two",
  );
  expect(
    [...document.querySelectorAll("a")].map((link) =>
      link.getAttribute("href"),
    ),
  ).toEqual(["/catalog/terms/one", "/catalog/terms/two"]);
  expect(document.querySelector("a a")).toBeNull();
});
it("removes images before the browser requests them", async () => {
  await show(
    "Before ![external image](https://outside.example/image.png) after.",
  );
  expect(document.querySelector("img")).toBeNull();
  expect(document.body.textContent).toBe("Before  after.");
});
it.each(["javascript:alert(1)", "data:text/html,unsafe", "vbscript:unsafe"])(
  "renders a blocked URL as text: %s",
  async (url) => {
    await show(`[Unsafe](<${url}>)`);
    expect(document.body.textContent).toBe("Unsafe");
    expect(document.querySelector("a")).toBeNull();
  },
);
it("navigates markdown links through the router", async () => {
  const router = await show("`stock_value`");
  const link = document.querySelector("a");
  if (!link) throw new Error("No metric link");
  await act(async () => {
    link.dispatchEvent(
      new MouseEvent("click", { bubbles: true, button: 0, cancelable: true }),
    );
    await router.load();
  });
  expect(router.state.location.pathname).toBe(
    "/catalog/metrics/shop/stock_value",
  );
});
it("uses a metric label for a metric named in inline code", async () => {
  await show("Use `stock_value`.", "Stock value");
  expect(document.querySelector("a")?.textContent).toBe("Stock value");
  expect(document.querySelector("a code")).toBeNull();
});
it("uses a metric label for wiki links", async () => {
  const routeTree = createRootRoute({
    component: () => (
      <Markdown
        text="[[stock_value]]"
        lookup={lookup}
        label={() => "Stock value"}
      />
    ),
  });
  const router = createRouter({
    routeTree,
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
  expect(document.querySelector("a")?.textContent).toBe("Stock value");
});
it("reads a name without a page as plain words, never with its brackets", async () => {
  // Nobody tells this reader what `secret_margin` is, as nobody knows `no_such`.
  await show(
    "[[stock_value]], [[write_offs]], [[no_such]], [[shop.secret_margin]] and [[secret_margin]].\n\n[secret_margin]: https://outside.example",
    (key) => ({ stock_value: "Stock value", write_offs: "Written off" })[key],
  );
  expect(document.body.textContent).toBe(
    "Stock value, Written off, No such, Secret margin and Secret margin.",
  );
  expect(
    [...document.querySelectorAll("a")].map((link) => link.textContent),
  ).toEqual(["Stock value"]);
});
it("marks a list item that is only one link, and no item with text around it", async () => {
  await show(
    [
      "- [Returns](/catalog/terms/one)",
      "- See [returns](/catalog/terms/one) for refunds.",
      "- [Alone](/catalog/terms/one) and [two](/catalog/terms/two)",
      "",
      "- [Loose item](/catalog/terms/one)",
    ].join("\n"),
  );
  expect(
    [...document.querySelectorAll("li")].map((item) =>
      item.hasAttribute("data-link-only"),
    ),
  ).toEqual([true, false, false, true]);
});

it("keeps a footnote item's id, where its link jumps", async () => {
  await show("Net of returns.[^1]\n\n[^1]: Returns within 30 days.");
  const target = document
    .querySelector("sup a")
    ?.getAttribute("href")
    ?.split("#")[1];
  expect(target).toBeTruthy();
  expect(document.querySelector("li")?.id).toBe(target);
});
