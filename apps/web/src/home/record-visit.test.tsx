import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as apiClient from "../api/client";
import { meQuery } from "../shell/theme";
import { viewingQuery } from "../shell/viewing";
import { ownHomeQuery } from "../api/curation";
import { pageQuery } from "../pages/data";
import { useRecordVisit } from "./record-visit";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

// An absolute origin, so each request reaches the fetch the test spies on.
vi.mock("../api/client", async (importOriginal) => {
  const client = await importOriginal<typeof apiClient>();
  return {
    ...client,
    api: client.createApi({
      baseUrl: "https://app.example.test",
      fetch: (request) => fetch(request),
    }),
  };
});

const ME = {
  kind: "person" as const,
  id: "viewer",
  name: "Viewer",
  email: "viewer@example.test",
  may_admin: false,
  access_version: "v1",
  theme: "system" as const,
};

type Call = { method: string; path: string; body: unknown };
let calls: Call[];
let reply: () => Response;
let root: Root | undefined;
beforeEach(() => {
  calls = [];
  reply = () => Response.json({ recorded: true });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request =
      input instanceof Request ? input : new Request(String(input), init);
    calls.push({
      method: request.method,
      path: new URL(request.url).pathname,
      body: JSON.parse(await request.clone().text()) as unknown,
    });
    return reply();
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

type Kind = Parameters<typeof useRecordVisit>[0];
function Visit(props: { kind: Kind; target: string; settled: boolean }) {
  useRecordVisit(props.kind, props.target, props.settled);
  return null;
}

function mount(fill: (client: QueryClient) => void, kind: Kind = "metric") {
  const client = new QueryClient({
    defaultOptions: { queries: { enabled: false } },
  });
  fill(client);
  root = createRoot(document.body.appendChild(document.createElement("div")));
  const render = async (props: { target: string; settled: boolean }) => {
    await act(async () => {
      root?.render(
        <QueryClientProvider client={client}>
          <Visit kind={kind} {...props} />
        </QueryClientProvider>,
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  };
  return render;
}

const asSelf = (client: QueryClient) => {
  client.setQueryData(meQuery.queryKey, ME);
  client.setQueryData(viewingQuery.queryKey, null);
};

it("records a visit once when the page settles, and again for another target", async () => {
  const render = mount(asSelf);
  await render({ target: "shop.net_sales", settled: false });
  expect(calls).toEqual([]);
  await render({ target: "shop.net_sales", settled: true });
  await render({ target: "shop.net_sales", settled: true });
  expect(calls).toEqual([
    {
      method: "POST",
      path: "/api/v1/me/recents",
      body: { kind: "metric", target: "shop.net_sales" },
    },
  ]);
  await render({ target: "shop.orders", settled: true });
  expect(calls.map((call) => call.body)).toEqual([
    { kind: "metric", target: "shop.net_sales" },
    { kind: "metric", target: "shop.orders" },
  ]);
});

it("records an earlier target again when the page goes back to it, and marks the home stale", async () => {
  let home: QueryClient | undefined;
  const render = mount((client) => {
    asSelf(client);
    client.setQueryData(ownHomeQuery.queryKey, {
      sections: [],
      fallback: true,
      next_cursor: null,
    });
    home = client;
  });
  await render({ target: "shop.net_sales", settled: true });
  await render({ target: "shop.orders", settled: true });
  await render({ target: "shop.net_sales", settled: true });
  expect(calls.map((call) => call.body)).toEqual([
    { kind: "metric", target: "shop.net_sales" },
    { kind: "metric", target: "shop.orders" },
    { kind: "metric", target: "shop.net_sales" },
  ]);
  expect(home?.getQueryState(ownHomeQuery.queryKey)?.isInvalidated).toBe(true);
});

it("puts a page first in the recents at once, and adds one the home has not read", async () => {
  const item = (target: string) => ({
    kind: "page" as const,
    target,
    label: target,
    href: `/pages/${target}`,
    link_target: null,
    at: "2026-12-01T12:00:00Z",
  });
  let home: QueryClient | undefined;
  const render = mount((client) => {
    asSelf(client);
    client.setQueryData(ownHomeQuery.queryKey, {
      sections: [],
      fallback: true,
      next_cursor: null,
      recent: { items: [item("orders/new"), item("orders/late")] },
    });
    for (const [path, parameter] of [
      ["front", null],
      ["products/shoes", { name: "product", value: "shoes" }],
    ] as const)
      client.setQueryData(pageQuery(path).queryKey, {
        path,
        title: "Front",
        parameter,
      } as never);
    home = client;
  }, "page");
  const recents = () =>
    home
      ?.getQueryData(ownHomeQuery.queryKey)
      ?.recent?.items.map(({ target, label }) => [target, label]);
  await render({ target: "orders/late", settled: true });
  expect(recents()?.[0]).toEqual(["orders/late", "orders/late"]);
  expect(recents()).toHaveLength(2);
  await render({ target: "front", settled: true });
  // The api lists no entity page, so none shows until the next read drops it.
  await render({ target: "products/shoes", settled: true });
  expect(recents()).toEqual([
    ["front", "Front"],
    ["orders/late", "orders/late"],
    ["orders/new", "orders/new"],
  ]);
});

it("records nothing while viewing as someone", async () => {
  const render = mount((client) => {
    client.setQueryData(meQuery.queryKey, ME);
    client.setQueryData(viewingQuery.queryKey, {
      user: { id: "other", name: "Other", email: "other@example.test" },
      expires_at: "2026-12-01T12:15:00Z",
    } as never);
  });
  await render({ target: "shop.net_sales", settled: true });
  expect(calls).toEqual([]);
});

it("records nothing for the demo's visitor", async () => {
  const render = mount((client) => {
    client.setQueryData(meQuery.queryKey, {
      ...ME,
      kind: "anonymous",
      id: "anonymous",
    });
    // Not viewing as anyone: only the visitor's kind stops the post.
    client.setQueryData(viewingQuery.queryKey, null);
  });
  await render({ target: "shop.net_sales", settled: true });
  expect(calls).toEqual([]);
});

it("swallows a refusal without throwing", async () => {
  reply = () =>
    Response.json(
      { code: "recents.rate_limited", message: "Too many visits." },
      { status: 429 },
    );
  const render = mount(asSelf);
  await render({ target: "shop.net_sales", settled: true });
  expect(calls).toHaveLength(1);
  expect(document.querySelector("[role=alert]")).toBeNull();
});
