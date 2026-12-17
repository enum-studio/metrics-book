import type { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it } from "vitest";
import { pageQuery, shellQuery, type Page } from "./data";
import { readShared, SHARED_FILTERS_KEY, writeShared } from "./shared-filters";
import { viewingQuery, type Viewing } from "../shell/viewing";
import { close, openAt, PAGE, SHELL } from "./test-open";

const FAMILY = {
  title: "Profit",
  tabs: [
    { path: "management/profit", tab: "Overview" },
    { path: "management/profit/by-market", tab: "By market" },
    { path: "management/profit/margin-bridge", tab: "Margin bridge" },
  ],
};
const PROFIT: Page = {
  ...PAGE,
  path: "management/profit",
  title: "Profit",
  subtitle: "Where profit comes from.",
  filters: ["period", "compare", "country"],
  family: FAMILY,
};
const BY_MARKET: Page = {
  ...PAGE,
  path: "management/profit/by-market",
  title: "Profit by market",
  subtitle: "Profit per market.",
  filters: ["country"],
  family: FAMILY,
};

const ACQUISITION: Page = {
  ...PAGE,
  path: "management/acquisition",
  title: "Acquisition",
  subtitle: "What winning a customer costs.",
  filters: ["period", "compare"],
  family: null,
};

function seedFamily(client: QueryClient) {
  client.setQueryData(pageQuery(ACQUISITION.path).queryKey, ACQUISITION);
  client.setQueryData(pageQuery(PROFIT.path).queryKey, PROFIT);
  client.setQueryData(pageQuery(BY_MARKET.path).queryKey, BY_MARKET);
  client.setQueryData(shellQuery.queryKey, {
    ...SHELL,
    groups: [
      ...SHELL.groups,
      {
        name: "Finance",
        pages: [
          {
            path: "management/profit",
            title: "Profit",
            kind: "dashboard",
            badge: null,
            icon: null,
            subpages: [
              {
                path: "management/profit/by-market",
                title: "Profit by market",
                tab: "By market",
              },
              {
                path: "management/profit/margin-bridge",
                title: "Profit margin bridge",
                tab: "Margin bridge",
              },
            ],
          },
        ],
      },
    ],
  });
}

afterEach(close);

const settle = () => act(() => Promise.resolve());

it("fills an unfiltered address from the shared values, replacing the entry", async () => {
  writeShared(
    { country: ["DK"], period: "last_30_days", channel: ["web"] },
    "viewer",
  );
  const { router } = await openAt(
    "/pages/management/profit/by-market",
    seedFamily,
  );
  await settle();
  // By market declares only country: period and channel wait, unapplied.
  expect(router.state.location.search).toEqual({ country: ["DK"] });
  expect(router.history.length).toBe(1);
  expect(readShared("viewer")).toEqual({
    country: ["DK"],
    period: "last_30_days",
    channel: ["web"],
  });
});

it("lets an address with the page's filters win and writes it to the shared state", async () => {
  writeShared(
    { country: ["DK"], channel: ["web"], period: "last_30_days" },
    "viewer",
  );
  const { router } = await openAt(
    "/pages/management/profit?country=%5B%22SE%22%5D",
    seedFamily,
  );
  await settle();
  expect(router.state.location.search).toEqual({ country: ["SE"] });
  // The address names no period, so the page shows its default and the shared
  // period goes; channel, which Profit does not have, keeps waiting.
  expect(readShared("viewer")).toEqual({ country: ["SE"], channel: ["web"] });
});

it("carries a value set on one page to the next page in the same router", async () => {
  const { router } = await openAt(
    "/pages/management/profit?period=last_30_days",
    seedFamily,
  );
  await settle();
  expect(readShared("viewer")).toEqual({ period: "last_30_days" });
  // As a sidebar link does: the next page's bare address.
  await act(() =>
    router.navigate({
      to: "/pages/$",
      params: { _splat: "management/acquisition" },
    }),
  );
  await settle();
  expect(router.state.location.pathname).toBe("/pages/management/acquisition");
  expect(router.state.location.search).toEqual({ period: "last_30_days" });
  expect(readShared("viewer")).toEqual({ period: "last_30_days" });
});

it("follows the address on an entity page whose key the router decodes", async () => {
  const customer = "customers/a@b.com";
  const { router } = await openAt("/pages/customers/a%40b.com", (client) => {
    seedFamily(client);
    client.setQueryData(pageQuery(customer).queryKey, {
      ...PAGE,
      path: "customers/[customer]",
      title: "Customer",
      filters: ["period"],
      family: null,
    });
  });
  await settle();
  await act(() =>
    router.navigate({
      to: "/pages/$",
      params: { _splat: customer },
      search: { period: "last_30_days" },
    }),
  );
  await settle();
  expect(readShared("viewer")).toEqual({ period: "last_30_days" });
  expect(
    [...document.querySelectorAll("button")].some(
      (button) => button.textContent === "Clear filters",
    ),
  ).toBe(true);
});

it("writes a change on the open page, and a removed value, to the shared state", async () => {
  const { router } = await openAt("/pages/management/profit", seedFamily);
  await settle();
  await act(() =>
    router.navigate({
      to: "/pages/$",
      params: { _splat: "management/profit" },
      search: { country: ["NO"], period: "last_30_days" },
    }),
  );
  expect(readShared("viewer")).toEqual({
    country: ["NO"],
    period: "last_30_days",
  });
  await act(() =>
    router.navigate({
      to: "/pages/$",
      params: { _splat: "management/profit" },
      search: { period: "last_30_days" },
    }),
  );
  expect(readShared("viewer")).toEqual({ period: "last_30_days" });
});

it("clears only the open page's filters from the shared state and the address", async () => {
  writeShared(
    { country: ["DK"], channel: ["web"], period: "last_30_days" },
    "viewer",
  );
  const { router } = await openAt(
    "/pages/management/profit/by-market",
    seedFamily,
  );
  await settle();
  const clear = [...document.querySelectorAll("button")].find(
    (button) => button.textContent === "Clear filters",
  );
  expect(clear).toBeDefined();
  await act(async () => {
    clear?.click();
    await Promise.resolve();
  });
  await settle();
  expect(router.state.location.search).toEqual({});
  expect(readShared("viewer")).toEqual({
    channel: ["web"],
    period: "last_30_days",
  });
  expect(
    [...document.querySelectorAll("button")].some(
      (button) => button.textContent === "Clear filters",
    ),
  ).toBe(false);
});

it("stores nothing for a filter left at its default", async () => {
  await openAt(
    "/pages/management/profit?period=month_to_date&compare=prior_period",
    seedFamily,
  );
  await settle();
  expect(localStorage.getItem(SHARED_FILTERS_KEY)).toBeNull();
});

it("neither reads nor writes the shared state for an export or Present", async () => {
  writeShared({ country: ["DK"] }, "viewer");
  const pdf = await openAt("/pages/management/profit?export=pdf", (client) => {
    seedFamily(client);
    client.setQueryData(pageQuery(PROFIT.path).queryKey, {
      ...PROFIT,
      exports: ["pdf"],
    });
  });
  await settle();
  expect(pdf.router.state.location.search).toEqual({ export: "pdf" });
  close();
  const present = await openAt(
    "/pages/management/profit?export=present&country=%5B%22SE%22%5D",
    (client) => {
      seedFamily(client);
      client.setQueryData(pageQuery(PROFIT.path).queryKey, {
        ...PROFIT,
        exports: ["present"],
      });
    },
  );
  await settle();
  expect(present.router.state.location.search).toEqual({
    export: "present",
    country: ["SE"],
  });
  expect(readShared("viewer")).toEqual({ country: ["DK"] });
});

it("shows the family's title, the page's own lede behind its (?) and a tab per page", async () => {
  await openAt("/pages/management/profit/by-market", seedFamily);
  await settle();
  const main = document.querySelector("main");
  expect(main?.querySelector("h1")?.textContent).toBe("Profit");
  expect(main?.querySelector(".page-note")).toBeNull();
  await act(async () => {
    main?.querySelector<HTMLElement>(".page-title-line [data-hint]")?.click();
    await Promise.resolve();
  });
  await expect
    .poll(() => document.querySelector("[data-hint-text]")?.textContent)
    .toContain("Profit per market.");
  const tabs = main?.querySelector("nav[aria-label='Pages in Profit']");
  expect(
    [...(tabs?.querySelectorAll("a") ?? [])].map((tab) => [
      tab.textContent,
      tab.getAttribute("href"),
      tab.getAttribute("aria-current"),
    ]),
  ).toEqual([
    ["Overview", "/pages/management/profit", null],
    ["By market", "/pages/management/profit/by-market", "page"],
    ["Margin bridge", "/pages/management/profit/margin-bridge", null],
  ]);
  // The tabs sit under the header, before the filter bar.
  const fieldset = main?.querySelector("fieldset");
  expect(
    tabs !== null &&
      tabs !== undefined &&
      fieldset !== null &&
      fieldset !== undefined &&
      Boolean(
        tabs.compareDocumentPosition(fieldset) &
        Node.DOCUMENT_POSITION_FOLLOWING,
      ),
  ).toBe(true);
});

it("keeps an entity page's key and the filters on every tab", async () => {
  const partner = "partners/a@b.com";
  const parameter = {
    name: "partner",
    dimension: "partners.partner",
    value: "a@b.com",
  };
  const family = {
    title: "Partner",
    tabs: [
      { path: partner, tab: "Overview" },
      { path: `${partner}/usage`, tab: "Usage" },
    ],
  };
  const { router } = await openAt(
    "/pages/partners/a%40b.com/usage?period=last_30_days",
    (client) => {
      seedFamily(client);
      client.setQueryData(pageQuery(partner).queryKey, {
        ...PAGE,
        path: "partners/[partner]",
        title: "Partner",
        filters: ["period"],
        parameter,
        family,
      });
      client.setQueryData(pageQuery(`${partner}/usage`).queryKey, {
        ...PAGE,
        path: "partners/[partner]/usage",
        title: "Partner usage",
        filters: ["period"],
        parameter,
        family,
      });
    },
  );
  await settle();
  const tabs = () => [
    ...(document
      .querySelector("nav[aria-label='Pages in Partner']")
      ?.querySelectorAll("a") ?? []),
  ];
  expect(
    tabs().map((tab) => [
      tab.textContent,
      decodeURIComponent(tab.getAttribute("href") ?? ""),
      tab.getAttribute("aria-current"),
    ]),
  ).toEqual([
    ["Overview", "/pages/partners/a@b.com", null],
    ["Usage", "/pages/partners/a@b.com/usage", "page"],
  ]);
  await act(() => {
    tabs()[0]?.click();
    return Promise.resolve();
  });
  await settle();
  expect(decodeURIComponent(router.state.location.pathname)).toBe(
    "/pages/partners/a@b.com",
  );
  expect(router.state.location.search).toEqual({ period: "last_30_days" });
  expect(tabs().map((tab) => tab.getAttribute("aria-current"))).toEqual([
    "page",
    null,
  ]);
  // A filter changed on the parent, as the filter bar does: it replaces the entry.
  await act(() =>
    router.navigate({
      to: "/pages/$",
      params: { _splat: partner },
      search: { period: "last_7_days" },
      replace: true,
    }),
  );
  await settle();
  expect(router.state.location.search).toEqual({ period: "last_7_days" });
  // The back button returns to the tab left, with its key and its own filters,
  // not the parent's.
  await act(() => {
    router.history.back();
    return Promise.resolve();
  });
  await settle();
  expect(decodeURIComponent(router.state.location.pathname)).toBe(
    "/pages/partners/a@b.com/usage",
  );
  expect(router.state.location.search).toEqual({ period: "last_30_days" });
  expect(tabs().map((tab) => tab.getAttribute("aria-current"))).toEqual([
    null,
    "page",
  ]);
});

it("lists the sub pages under their parent, which reads as current", async () => {
  await openAt("/pages/management/profit/by-market", seedFamily);
  await settle();
  const nav = document.querySelector("nav[aria-label='Pages']");
  const parent = nav?.querySelector("a[href='/pages/management/profit']");
  expect(parent?.getAttribute("aria-current")).toBe("true");
  const subs = parent?.closest("li")?.querySelectorAll(":scope > ul a");
  expect(
    [...(subs ?? [])].map((link) => [
      link.textContent,
      link.getAttribute("aria-current"),
    ]),
  ).toEqual([
    ["By market", "page"],
    ["Margin bridge", null],
  ]);
});

const viewingAs = (id: string) => (client: QueryClient) => {
  seedFamily(client);
  const view: Viewing = {
    actor: { id: "viewer", email: "viewer@example.test" },
    target: { id, email: `${id}@example.test` },
    remaining_seconds: 900,
  };
  client.setQueryData(viewingQuery.queryKey, view);
};

it("does not fill from another person's values during a view as someone else, nor on Return", async () => {
  writeShared({ country: ["DK"] }, "viewer");
  const viewed = await openAt(
    "/pages/management/profit/by-market",
    viewingAs("bob"),
  );
  await settle();
  expect(viewed.router.state.location.search).toEqual({});
  expect(readShared("viewer")).toEqual({ country: ["DK"] });
  close();
  writeShared({ country: ["SE"] }, "bob");
  const returned = await openAt(
    "/pages/management/profit/by-market",
    seedFamily,
  );
  await settle();
  expect(returned.router.state.location.search).toEqual({});
});

/** Sets the view and waits for the query's batched notice to render. */
async function changePerson(client: QueryClient, view: Viewing | null) {
  await act(async () => {
    client.setQueryData(viewingQuery.queryKey, view);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

it("writes nothing under the next person when the person changes on an open page", async () => {
  const { router, client } = await openAt(
    "/pages/management/profit/by-market?country=%5B%22SE%22%5D",
    seedFamily,
  );
  await settle();
  expect(readShared("viewer")).toEqual({ country: ["SE"] });
  const view: Viewing = {
    actor: { id: "viewer", email: "viewer@example.test" },
    target: { id: "bob", email: "bob@example.test" },
    remaining_seconds: 900,
  };
  await changePerson(client, view);
  // The address still holds the viewer's choice: it is not bob's to keep.
  expect(router.state.location.search).toEqual({ country: ["SE"] });
  expect(readShared("bob")).toEqual({});
  await act(() =>
    router.navigate({
      to: "/pages/$",
      params: { _splat: "management/profit/by-market" },
      search: { country: ["NO"] },
    }),
  );
  expect(readShared("bob")).toEqual({ country: ["NO"] });
  await changePerson(client, null);
  // On Return, bob's choice is not written under the viewer either.
  expect(readShared("viewer")).toEqual({});
});

it("shares nothing until the person is known", async () => {
  writeShared({ country: ["DK"] }, "viewer");
  const { router } = await openAt(
    "/pages/management/profit/by-market?country=%5B%22SE%22%5D",
    (client) => {
      seedFamily(client);
      client.removeQueries({ queryKey: viewingQuery.queryKey });
    },
  );
  await settle();
  expect(router.state.location.search).toEqual({ country: ["SE"] });
  expect(readShared("viewer")).toEqual({ country: ["DK"] });
});
