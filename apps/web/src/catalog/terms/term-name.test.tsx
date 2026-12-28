import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { treeQuery, type Tree } from "../../api/catalog";
import { HintsDrawn } from "../../pages/hint";
import { Markdown } from "../markdown/markdown";
import { lookup } from "./data";
import { termOf } from "./term-name";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const term = (name: string, summary: string | null, kind = "term") => ({
  id: kind === "term" ? `term:${name}` : `dimension:orders.${name}`,
  name,
  label: name === "churn" ? "Churn" : null,
  kind,
  summary,
  aliases: [],
  defined_in: null,
});
const tree = {
  domains: [],
  terms: [
    term(
      "churn",
      "Losing a **member**, see [Lost](/catalog/terms/term:lost). It counts after 30 days.",
    ),
    term("lost", null),
    term("channel", "How the buyer reached the shop.", "dimension"),
  ],
} as unknown as Tree;

let root: Root | undefined;
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
  vi.useRealTimers();
});

async function show(text: string, drawn = true) {
  const client = new QueryClient();
  client.setQueryData(treeQuery.queryKey, tree);
  const router = createRouter({
    routeTree: createRootRoute({
      component: () => (
        <HintsDrawn value={drawn}>
          <Markdown text={text} lookup={lookup(tree)} />
        </HintsDrawn>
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

it("says a term's first sentence in plain words, however the link is written", async () => {
  await show("Members we [churned](/catalog/terms/term:churn) in May.");
  expect(document.querySelector("a")?.textContent).toBe("churned");
  expect(document.querySelector("a")?.getAttribute("href")).toBe(
    "/catalog/terms/term:churn",
  );
  expect(pointed()).toBe("ChurnLosing a member, see Lost.");
});

it("says a field's sentence, and finds a term by its key", async () => {
  await show("By [channel](/catalog/terms/dimension:orders.channel).");
  expect(pointed()).toBe("ChannelHow the buyer reached the shop.");
  act(() => root?.unmount());
  document.body.replaceChildren();
  await show("Read [[churn]].");
  expect(pointed()).toBe("ChurnLosing a member, see Lost.");
});

it.each([
  ["a term without a definition", "[lost](/catalog/terms/term:lost)", true],
  ["a term the reader's list lacks", "[x](/catalog/terms/term:secret)", true],
  ["a link to a page", "[orders](/p/orders)", true],
  ["a file or an open (?)", "[churn](/catalog/terms/term:churn)", false],
])("leaves %s a plain link", async (_, text, drawn) => {
  await show(text, drawn);
  expect(document.querySelectorAll("a")).toHaveLength(1);
  expect(document.querySelector(".explained")).toBeNull();
});

it("reads the term out of an address, and nothing out of a broken one", () => {
  expect(termOf("/catalog/terms/dimension%3Aorders.channel?a=1#b")).toBe(
    "dimension:orders.channel",
  );
  expect(termOf("/catalog/terms/%")).toBeUndefined();
  expect(termOf("/catalog/metrics/orders/sales")).toBeUndefined();
});
