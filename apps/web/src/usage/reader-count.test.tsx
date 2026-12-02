import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { usageListQuery } from "../api/usage";
import { ReaderCount } from "./reader-count";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});

function show(seed: (client: QueryClient) => void) {
  const client = new QueryClient({
    defaultOptions: { queries: { enabled: false } },
  });
  seed(client);
  act(() => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <QueryClientProvider client={client}>
        <ReaderCount kind="metric" target="shop.net_sales" />
        <ReaderCount kind="metric" target="shop.retired" />
        <ReaderCount kind="metric" target="shop.unlisted" />
      </QueryClientProvider>,
    );
  });
}

it("joins the list by key: a count above zero, and nothing for a resource no one read or for a resource the list lacks", () => {
  show((client) => {
    client.setQueryData(usageListQuery("metric").queryKey, {
      items: [
        {
          key: "shop.net_sales",
          reads_30d: 90,
          people_30d: 12,
          agents_30d: 2,
          unused_90d: false,
        },
        {
          key: "shop.retired",
          reads_30d: 0,
          people_30d: 0,
          agents_30d: 0,
          unused_90d: true,
        },
      ],
    });
  });
  const counts = [...document.querySelectorAll(".u-count")];
  expect(counts.map((count) => count.textContent)).toEqual(["12"]);
  expect(counts[0]?.getAttribute("title")).toBe(
    "Read by 12 people and 2 agents in 30 days",
  );
});

it("shows nothing before the list arrives", () => {
  show(() => undefined);
  expect(document.querySelector(".u-count")).toBeNull();
});
