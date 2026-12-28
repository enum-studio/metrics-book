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
const METRIC = "/catalog/metrics/shop/stock_value";
const lookup = (key: string) =>
  key === "stock_value"
    ? linkOptions({
        to: "/catalog/metrics/$dataset/$metric",
        params: { dataset: "shop", metric: key },
      })
    : undefined;
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});
async function open(text: string) {
  const routeTree = createRootRoute({
    component: () => <Markdown text={text} lookup={lookup} />,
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
it.each([
  "javascript:alert%281%29",
  "data:text/html,payload",
  "vbscript:msgbox%281%29",
])("removes the unsafe URL %s", async (url) => {
  await open(`[Unsafe](${url})`);
  expect(document.querySelector("a")).toBeNull();
  expect(document.body.textContent).toBe("Unsafe");
});
it("drops raw HTML rather than showing its source or creating elements", async () => {
  await open("Before\n\n<script>RAW_HTML_PAYLOAD</script>\n\nAfter");
  expect(document.querySelector("script")).toBeNull();
  expect(document.body.textContent).not.toContain("RAW_HTML_PAYLOAD");
});
it.each([
  ["[Term](/catalog/terms/cohort)", "/catalog/terms/cohort"],
  ["[[stock_value]]", METRIC],
  ["`stock_value`", METRIC],
])(
  "routes the internal link %s without a document navigation",
  async (text, target) => {
    const router = await open(text);
    const link = document.querySelector("a");
    if (!link) throw new Error("No link");
    const click = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      button: 0,
    });
    await act(async () => {
      link.dispatchEvent(click);
      await router.load();
    });
    expect(click.defaultPrevented).toBe(true);
    expect(router.state.location.pathname).toBe(target);
  },
);
it("keeps a link definition from hijacking wiki and code metric keys", async () => {
  await open(
    "[[stock_value]] and `stock_value`.\n\n[stock_value]: https://evil.example",
  );
  expect(
    [...document.querySelectorAll("a")].map((link) =>
      link.getAttribute("href"),
    ),
  ).toEqual([METRIC, METRIC]);
  expect(document.body.textContent).not.toContain("evil.example");
});
it.each([
  "https://evil.example/path",
  "//evil.example/path",
  "mailto:a@evil.example",
])(
  "marks the external link %s and prevents referrer and opener access",
  async (url) => {
    await open(`[stock_value](${url})`);
    const link = document.querySelector("a");
    expect(link?.rel.split(" ").sort()).toEqual(["noopener", "noreferrer"]);
    expect(link?.textContent).toContain("evil.example");
    expect(link?.querySelector('[aria-label="External link"]')).not.toBeNull();
  },
);
it.each(["ftp://evil.example", "irc://evil.example", "xmpp:a@evil.example"])(
  "keeps the unsupported protocol %s inert",
  async (url) => {
    await open(`[Unsafe](${url})`);
    expect(document.querySelector("a")).toBeNull();
    expect(document.body.textContent).toBe("Unsafe");
  },
);
it("keeps inline script markup inert", async () => {
  await open(
    "Before <script>document.body.dataset.executed = 'true'</script> after",
  );
  expect(document.querySelector("script")).toBeNull();
  expect(document.body.dataset.executed).toBeUndefined();
  expect(document.body.textContent).not.toContain("<script>");
});
