import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ownHomeQuery } from "../api/curation";
import { pageQuery, shellQuery } from "../pages/data";
import { close, openAt, PAGE, SHELL } from "../pages/test-open";
import { savedQuery } from "../saved/queries";

/*
 * Folders in the app's own navigation: what a person folds holds until another
 * address opens, and a page is never opened out of sight.
 */

const entry = (path: string, folder?: string, ...tabs: string[]) => ({
  path,
  title: path,
  kind: "dashboard" as const,
  subpages: tabs.map((tab) => ({ path: `${path}/${tab}`, title: tab, tab })),
  badge: null,
  icon: null,
  ...(folder !== undefined && { folder: { name: folder } }),
});
const open = (path: string) =>
  openAt(path, (client) => {
    client.setQueryData(shellQuery.queryKey, {
      ...structuredClone(SHELL),
      groups: [
        {
          name: "Management",
          pages: [
            entry("front"),
            entry("orders/late", "Orders"),
            entry("orders/new", "Orders", "today"),
            entry("shops/[shop]", "Shops"),
            entry("stock/now", "Stock"),
          ],
        },
      ],
    });
    // The page of a shop is not read, as while it loads.
    for (const each of [
      "front",
      "orders/late",
      "orders/new",
      "orders/new/today",
      "stock/now",
    ])
      client.setQueryData(pageQuery(each).queryKey, {
        ...structuredClone(PAGE),
        path: each,
        title: each,
      });
  });
const folder = (name: string) =>
  document.querySelector<HTMLButtonElement>(
    `aside[aria-label="Navigation"] button[title="${name}"]`,
  );
/** The folders that stand open, in the menu's order. */
const unfolded = () =>
  ["Orders", "Shops", "Stock"].filter(
    (name) => folder(name)?.getAttribute("aria-expanded") === "true",
  );
const press = (name: string) => {
  act(() => {
    folder(name)?.click();
  });
};

beforeEach(() => {
  localStorage.setItem("mb-nav-collapsed", "0");
});
afterEach(() => {
  close();
  localStorage.clear();
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
});

type Opened = Awaited<ReturnType<typeof open>>;
const to = ({ router }: Opened, path: string) =>
  act(() => router.navigate({ to: "/pages/$", params: { _splat: path } }));

it("opens the folder of the page that opens and shuts the one passed through", async () => {
  const app = await open("/pages/orders/late");
  expect(unfolded()).toEqual(["Orders"]);
  await to(app, "stock/now");
  expect(unfolded()).toEqual(["Stock"]);
});

it("keeps what was folded by hand until another address opens, and stores nothing", async () => {
  const app = await open("/pages/orders/late");
  press("Stock");
  press("Orders");
  expect(unfolded()).toEqual(["Stock"]);
  expect(folder("Orders")?.getAttribute("aria-current")).toBe("true");
  // A filter is the same address.
  await act(() =>
    app.router.navigate({
      to: "/pages/$",
      params: { _splat: "orders/late" },
      search: { period: "last_year" },
    }),
  );
  expect(unfolded()).toEqual(["Stock"]);
  await to(app, "orders/new");
  expect(unfolded()).toEqual(["Orders"]);
  // Nothing of it comes back with the first address.
  await to(app, "orders/late");
  expect(unfolded()).toEqual(["Orders"]);
  for (const kept of [localStorage, sessionStorage])
    expect(JSON.stringify(kept)).not.toMatch(/orders|stock/iu);
});

it("takes a sub page for another address, and never opens it out of sight", async () => {
  const app = await open("/pages/orders/new");
  press("Orders");
  expect(unfolded()).toEqual([]);
  await to(app, "orders/new/today");
  expect(unfolded()).toEqual(["Orders"]);
});

it("keeps the folder of an entity page open while the page loads, and from one entity to the next", async () => {
  const app = await open("/pages/shops/north");
  expect(unfolded()).toEqual(["Shops"]);
  press("Stock");
  await to(app, "shops/south");
  expect(unfolded()).toEqual(["Shops"]);
});

it("has the same folds in the phone's drawer, also when it opens again", async () => {
  const showModal = vi.fn();
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value: showModal,
  });
  await open("/pages/front");
  press("Stock");
  act(() => {
    document
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Open the navigation"]',
      )
      ?.click();
  });
  expect(showModal).toHaveBeenCalledOnce();
  const inDrawer = document.querySelector(
    'dialog[aria-label="Navigation"] button[title="Stock"]',
  );
  expect(inDrawer?.getAttribute("aria-expanded")).toBe("true");
});

it("lists the pages opened last from the home's read, and neither the open one nor another kind of thing", async () => {
  const { client } = await open("/pages/front");
  const recent = () =>
    [
      ...document.querySelectorAll(
        'aside[aria-label="Navigation"] nav[aria-label="Recent"] a',
      ),
    ].map((link) => link.textContent);
  // The open page, then more of other kinds than the home shows, then a page.
  const items = [
    ["page", "front"] as const,
    ...Array.from(
      { length: 12 },
      (_, at) => ["metric", `shop.metric_${String(at)}`] as const,
    ),
    ["page", "orders/late"] as const,
  ].map(([kind, target]) => ({
    kind,
    target,
    label: `${kind} ${target}`,
    href: "/",
    link_target: null,
    at: "2026-12-01T12:00:00Z",
  }));
  const given = (set: () => void) =>
    act(async () => {
      set();
      await new Promise((resolve) => setTimeout(resolve));
    });
  await given(() => {
    client.setQueryData(
      ownHomeQuery.queryKey,
      (home) => home && { ...home, recent: { items } },
    );
  });
  // What the person's own space lists is not read yet, so nothing shows twice.
  expect(recent()).toEqual([]);
  await given(() => {
    client.setQueryData(savedQuery.queryKey, {
      folders: [],
      items: [],
      pinned_count: 0,
    });
  });
  expect(recent()).toEqual(["page orders/late"]);
});
