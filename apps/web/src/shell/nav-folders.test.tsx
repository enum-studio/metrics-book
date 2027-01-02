import { act } from "react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ownHomeQuery } from "../api/curation";
import { pageQuery, shellQuery } from "../pages/data";
import { close, openAt, PAGE, SHELL } from "../pages/test-open";
import { savedQuery } from "../saved/queries";

/*
 * Folders in the app's own navigation: what is remembered in this browser, and
 * that a page is never opened out of sight.
 */

const FOLDS = "mb-page-rail:folder:Management/Orders:person:viewer";
const entry = (path: string, folder?: string) => ({
  path,
  title: path,
  kind: "dashboard" as const,
  subpages: [],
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
            entry("orders/new", "Orders"),
            entry("stock/now", "Stock"),
          ],
        },
      ],
    });
    for (const each of ["front", "orders/late", "orders/new", "stock/now"])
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
const unfolded = (name: string) =>
  folder(name)?.getAttribute("aria-expanded") === "true";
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
});

it("opens the folder of the page that opens and shuts the one passed through", async () => {
  const { router } = await open("/pages/orders/late");
  expect([unfolded("Orders"), unfolded("Stock")]).toEqual([true, false]);
  await act(() =>
    router.navigate({ to: "/pages/$", params: { _splat: "stock/now" } }),
  );
  expect([unfolded("Orders"), unfolded("Stock")]).toEqual([false, true]);
  // Nothing was done by hand, so nothing is kept.
  expect(localStorage.getItem(FOLDS)).toBeNull();
});

it("keeps a folder opened by hand, also in the next visit", async () => {
  const { router } = await open("/pages/orders/late");
  press("Stock");
  await act(() =>
    router.navigate({ to: "/pages/$", params: { _splat: "front" } }),
  );
  expect([unfolded("Orders"), unfolded("Stock")]).toEqual([false, true]);
  close();
  await open("/pages/front");
  expect(unfolded("Stock")).toBe(true);
});

it("keeps the folder of the open page shut by hand until another page opens", async () => {
  await open("/pages/orders/late");
  press("Orders");
  expect(unfolded("Orders")).toBe(false);
  expect(folder("Orders")?.getAttribute("aria-current")).toBe("true");
  close();
  const { router } = await open("/pages/orders/late");
  expect(unfolded("Orders")).toBe(false);
  const go = (path: string) =>
    act(() => router.navigate({ to: "/pages/$", params: { _splat: path } }));
  await go("front");
  expect(localStorage.getItem(FOLDS)).toBeNull();
  await go("orders/late");
  expect(unfolded("Orders")).toBe(true);
});

it("lists the pages opened last from the home's read, and no other kind of thing", async () => {
  const { client } = await open("/pages/front");
  const recent = () =>
    [
      ...document.querySelectorAll(
        'aside[aria-label="Navigation"] nav[aria-label="Recent"] a',
      ),
    ].map((link) => link.textContent);
  const items = (["page", "metric"] as const).map((kind) => ({
    kind,
    target: "orders/late",
    label: `${kind} late`,
    href: "/pages/orders/late",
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
  expect(recent()).toEqual(["page late"]);
});
