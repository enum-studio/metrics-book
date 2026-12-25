import type { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it } from "vitest";
import { ApiError } from "../api/client";
import { ownHomeQuery } from "../api/curation";
import { metricQuery } from "../catalog/values/queries";
import { badgeQuery, pageQuery, shellQuery, type Shell } from "./data";
import { meQuery } from "../shell/theme";
import { pageFilters } from "./filters";
import { teamDestination } from "./rail";
import { close, openAt, PAGE, SHELL, TODAY } from "./test-open";
import { SAVED, seedSaved } from "../saved/test-saved";
import { savedQuery } from "../saved/queries";

afterEach(() => {
  close();
  for (const key of Object.keys(localStorage))
    if (key.startsWith("mb-page-rail:") || key === "mb-nav-collapsed")
      localStorage.removeItem(key);
});

const rail = () => {
  const found = document.querySelector("aside[aria-label=Navigation]");
  if (found === null) throw new Error("no rail");
  return found;
};

/** A failed read leaves the entry a link with one quiet mark, and no reason. */
const quietly = (message: string) => {
  const entry = rail().querySelector("a[href='/pages/sales/overview']");
  expect(entry?.querySelector("[data-badge-unavailable]")?.textContent).toBe(
    "Number not available",
  );
  expect(rail().querySelector("[role=alert]")).toBeNull();
  expect(rail().querySelector("[data-refusal]")).toBeNull();
  expect(rail().textContent).not.toContain(message);
};

it("puts Search and Home first, groups Pages in the middle and keeps Settings below Catalog", async () => {
  await openAt("/pages/sales/overview");
  const groups = [...rail().querySelectorAll("nav[aria-label=Pages] section")];
  expect(groups.map((group) => group.getAttribute("aria-label"))).toEqual([
    "Management",
    "Guides",
  ]);
  expect(groups[0]?.textContent).toContain("Sales overview");
  // An entity page sits in the sidebar like any page.
  expect(groups[0]?.textContent).toContain("Partner");
  const links = [...rail().querySelectorAll("a")].map((a) => a.textContent);
  const hrefs = [...rail().querySelectorAll("a")].map((link) =>
    link.getAttribute("href"),
  );
  // The logo, the bell, Search, then Home.
  expect(hrefs.slice(0, 4)).toEqual(["/", "/inbox", "/search", "/"]);
  expect(links[3]).toBe("Home");
  expect(hrefs.indexOf("/settings")).toBeGreaterThan(
    hrefs.indexOf("/pages/sales/overview"),
  );
  expect(links.indexOf("How it works")).toBeLessThan(links.indexOf("Catalog"));
  expect(
    rail()
      .querySelector("a[href='/pages/sales/overview']")
      ?.getAttribute("aria-current"),
  ).toBe("page");
});

it("shows a badge's number from the query service under the current filters", async () => {
  const badge = SHELL.groups[0]?.pages[0]?.badge;
  if (badge === null || badge === undefined) throw new Error("no badge");
  const filters = pageFilters(
    SHELL.filters,
    {},
    { today: TODAY, weekStarts: "monday" },
  );
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(badgeQuery(badge, filters).queryKey, 1234);
    client.setQueryData(metricQuery("shop.orders").queryKey, {
      name: "orders",
      dataset: "shop",
      label: null,
      tags: [],
      values: null,
      from_template: false,
      format: "#,##0",
    });
  });
  expect(
    rail().querySelector("a[href='/pages/sales/overview'] [data-badge]")
      ?.textContent,
  ).toBe("1,234");
});

it("asks for no badge number while a pick: one filter holds two values", async () => {
  const badges = async (countries: string[]) => {
    const value = encodeURIComponent(JSON.stringify(countries));
    const { client } = await openAt(
      `/pages/sales/overview?country=${value}`,
      (each) => {
        each.setQueryData(shellQuery.queryKey, {
          ...SHELL,
          filters: SHELL.filters.map((filter) =>
            filter.name === "country"
              ? { ...filter, pick: "one" as const }
              : filter,
          ),
        });
      },
    );
    return client.getQueryCache().findAll({ queryKey: ["pages", "badge"] });
  };
  expect(await badges(["DK"])).toHaveLength(1);
  close();
  expect(await badges(["DK", "SE"])).toEqual([]);
});

it("waits for the metric's format before showing a badge", async () => {
  const badge = SHELL.groups[0]?.pages[0]?.badge;
  if (badge == null) throw new Error("no badge");
  const filters = pageFilters(
    SHELL.filters,
    {},
    { today: TODAY, weekStarts: "monday" },
  );
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(badgeQuery(badge, filters).queryKey, 1234.567);
  });
  expect(rail().querySelector("[data-badge]")).toBeNull();
});

it("only marks the page link when its badge's metric cannot be read", async () => {
  await openAt("/pages/sales/overview", (client) => {
    void client
      .query({
        queryKey: metricQuery("shop.orders").queryKey,
        queryFn: () =>
          Promise.reject(
            new ApiError(
              500,
              "catalog.failed",
              "The badge definition could not load",
            ),
          ),
        retry: false,
      })
      .catch((error: unknown) => {
        expect(error).toBeInstanceOf(ApiError);
      });
  });
  quietly("The badge definition could not load");
  expect(
    rail().querySelector("a[href='/pages/sales/overview']")?.textContent,
  ).toContain("Sales overview");
});

it("formats a badge with the metric's own format, not the raw float", async () => {
  const badge = SHELL.groups[0]?.pages[0]?.badge;
  if (badge === null || badge === undefined) throw new Error("no badge");
  const filters = pageFilters(
    SHELL.filters,
    {},
    { today: TODAY, weekStarts: "monday" },
  );
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(badgeQuery(badge, filters).queryKey, 281560.033);
    client.setQueryData(metricQuery("shop.orders").queryKey, {
      name: "orders",
      label: null,
      dataset: "shop",
      format: "#,##0",
      tags: [],
      values: null,
      from_template: false,
    });
  });
  expect(rail().querySelector("[data-badge]")?.textContent).toBe("281,560");
});

it("shows no chip and no reason when the badge's read was refused", async () => {
  const badge = SHELL.groups[0]?.pages[0]?.badge;
  if (badge === null || badge === undefined) throw new Error("no badge");
  const filters = pageFilters(
    SHELL.filters,
    {},
    { today: TODAY, weekStarts: "monday" },
  );
  const { client } = await openAt("/pages/sales/overview", (seeded) => {
    void seeded
      .query({
        queryKey: badgeQuery(badge, filters).queryKey,
        queryFn: () => Promise.reject(new ApiError(403, "forbidden", "No")),
        retry: false,
      })
      .catch(() => undefined);
  });
  expect(
    client.getQueryState(badgeQuery(badge, filters).queryKey)?.status,
  ).toBe("error");
  expect(rail().querySelector("[data-badge]")).toBeNull();
  quietly("forbidden");
  expect(rail().textContent).toContain("Sales overview");
});

it("lists the person's teams and keeps a page for every team open", async () => {
  const { router } = await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(ownHomeQuery.queryKey, {
      fallback: false,
      next_cursor: null,
      sections: [
        {
          role: "finance",
          heading: "Finance",
          items: [],
          item_count: 0,
          declared: true,
          revision: "1",
        },
        {
          role: "ops",
          heading: null,
          items: [],
          item_count: 0,
          revision: "1",
          declared: true,
        },
        // A home left for an access role is no team to switch to.
        {
          role: "viewer",
          heading: "Everyone",
          items: [],
          item_count: 0,
          declared: false,
          revision: "1",
        },
      ],
    });
  });
  const select = rail().querySelector<HTMLSelectElement>(
    "select[aria-label=Team]",
  );
  if (select === null) throw new Error("no team switcher");
  expect([...select.options].map((option) => option.textContent)).toEqual([
    "Your space",
    "Finance",
    "Ops",
  ]);
  // The open menu names itself; the closed one says what it picks, for the eye only.
  expect(select.querySelector("optgroup")?.label).toBe("Switch team");
  const label = rail().querySelector(".team-label");
  expect(label?.textContent).toBe("Team");
  expect(label?.getAttribute("aria-hidden")).toBe("true");
  await act(async () => {
    select.value = "ops";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await router.invalidate();
  });
  // The page's group names no team, so it is Ops' page too.
  expect(router.state.location.pathname).toBe("/pages/sales/overview");
  expect(select.value).toBe("ops");
});

it("shows no team switcher without curated teams", async () => {
  await openAt("/pages/sales/overview");
  expect(rail().querySelector("select[aria-label=Team]")).toBeNull();
});

const demoViewer = {
  kind: "anonymous",
  id: "anonymous",
  name: "Anonymous",
  email: "",
  may_admin: false,
  access_version: "v1",
  theme: "system",
} as const;

const teamShell: Shell = {
  ...SHELL,
  groups: [
    {
      name: "Finance",
      teams: ["finance"],
      pages: [
        {
          path: "sales/overview",
          title: "Sales overview",
          kind: "dashboard",
          subpages: [],
          badge: null,
          icon: null,
        },
      ],
    },
    {
      name: "Marketing",
      teams: ["marketing"],
      pages: [
        {
          path: "sales/acquisition",
          title: "Acquisition",
          kind: "dashboard",
          subpages: [],
          badge: null,
          icon: null,
        },
      ],
    },
    {
      name: "Planning",
      teams: ["finance", "marketing"],
      pages: [
        {
          path: "sales/planning",
          title: "Planning report",
          kind: "dashboard",
          subpages: [],
          badge: null,
          icon: null,
        },
      ],
    },
    ...(SHELL.groups[1] ? [SHELL.groups[1]] : []),
    { name: "No allowed pages", teams: ["private"], pages: [] },
  ],
};

function teamPageNames(scope: Element = rail()) {
  return [...scope.querySelectorAll('nav[aria-label="Pages"] a')].map(
    (link) => link.textContent,
  );
}
function teamSelect(scope: Element = rail()) {
  const select = scope.querySelector<HTMLSelectElement>(
    "select[aria-label=Team]",
  );
  if (!select) throw new Error("no team switcher");
  return select;
}
function selectTeam(team: string, scope?: Element) {
  const select = teamSelect(scope);
  select.value = team;
  select.dispatchEvent(new Event("change", { bubbles: true }));
}
function groupButton(name: string, scope: Element = rail()) {
  const button = [
    ...scope.querySelectorAll<HTMLButtonElement>(
      'nav[aria-label="Pages"] button',
    ),
  ].find((button) => button.textContent === name);
  if (!button) throw new Error(`no group button for ${name}`);
  return button;
}

it("persists the anonymous report team while keeping shared and multi-team links visible", async () => {
  const { router, client } = await openAt("/pages/sales/overview", (cache) => {
    cache.setQueryData(meQuery.queryKey, demoViewer);
    cache.setQueryData(shellQuery.queryKey, teamShell);
    cache.setQueryData(pageQuery("sales/acquisition").queryKey, {
      ...PAGE,
      path: "sales/acquisition",
      title: "Acquisition",
    });
  });
  expect([...teamSelect().options].map((option) => option.value)).toEqual([
    "",
    "finance",
    "marketing",
  ]);
  // Finance's page is not Marketing's: its first page opens, and Back
  // returns to the page before.
  await act(async () => {
    selectTeam("marketing");
    await router.invalidate();
  });
  expect(router.state.location.pathname).toBe("/pages/sales/acquisition");
  expect(teamPageNames()).toEqual([
    "Acquisition",
    "Planning report",
    "How it works",
  ]);
  expect(client.getQueryState(ownHomeQuery.queryKey)?.fetchStatus).toBe("idle");
  await act(async () => {
    router.history.back();
    await router.load();
  });
  expect(router.state.location.pathname).toBe("/pages/sales/overview");
  await act(async () => {
    router.history.forward();
    await router.load();
  });
  expect(router.state.location.pathname).toBe("/pages/sales/acquisition");
  expect(teamSelect().value).toBe("marketing");
  expect(teamPageNames()).toEqual([
    "Acquisition",
    "Planning report",
    "How it works",
  ]);
  await act(async () => {
    selectTeam("finance");
    await router.invalidate();
  });
  expect(router.state.location.pathname).toBe("/pages/sales/overview");
  expect(teamPageNames()).toEqual([
    "Sales overview",
    "Planning report",
    "How it works",
  ]);
  // All teams keeps the open page.
  await act(async () => {
    selectTeam("");
    await router.invalidate();
  });
  expect(router.state.location.pathname).toBe("/pages/sales/overview");
  expect(teamPageNames()).toEqual([
    "Sales overview",
    "Acquisition",
    "Planning report",
    "How it works",
  ]);
});

it("keeps a person's curated home available alongside page-only team choices", async () => {
  const { router } = await openAt("/pages/sales/overview", (cache) => {
    cache.setQueryData(shellQuery.queryKey, teamShell);
    cache.setQueryData(ownHomeQuery.queryKey, {
      fallback: false,
      next_cursor: null,
      sections: [
        {
          role: "design",
          heading: "Design",
          items: [],
          item_count: 0,
          declared: true,
          revision: "1",
        },
        {
          role: "finance",
          heading: "Finance home",
          items: [],
          item_count: 0,
          declared: true,
          revision: "1",
        },
      ],
    });
  });
  await act(async () => {
    selectTeam("design");
    await router.invalidate();
  });
  expect(teamPageNames()).toEqual(["How it works"]);
  await act(async () => {
    selectTeam("finance");
    await router.invalidate();
  });
  expect(router.state.location.pathname).toBe("/");
  expect(router.state.location.search).toEqual({ team: "finance" });
  expect(teamPageNames()).toEqual([
    "Sales overview",
    "Planning report",
    "How it works",
  ]);
  await act(async () => {
    selectTeam("marketing");
    await router.invalidate();
  });
  // Marketing has no home: its first group's first page opens.
  expect(router.state.location.pathname).toBe("/pages/sales/acquisition");
  expect(router.state.location.search).toEqual({});
  expect(teamSelect().value).toBe("marketing");
  expect(teamPageNames()).toEqual([
    "Acquisition",
    "Planning report",
    "How it works",
  ]);
});

it("puts a person's own space first, with the pages for everyone, and keeps team pages under their team", async () => {
  const { router } = await openAt("/pages/sales/overview", (cache) => {
    cache.setQueryData(shellQuery.queryKey, teamShell);
    seedSaved(cache);
  });
  expect(teamSelect().options[0]?.textContent).toBe("Your space");
  expect(teamSelect().value).toBe("");
  // Each top section is a group like a team's, its items and sub-sections
  // under it in order, then a New section row.
  const space = rail().querySelector('nav[aria-label="Your space"]');
  const groups = [...(space?.querySelectorAll("section") ?? [])].map(
    (group) => [
      group.getAttribute("aria-label"),
      [...group.querySelectorAll("a")].map((link) => [
        link.textContent,
        link.getAttribute("href"),
      ]),
    ],
  );
  expect(groups).toEqual([
    [
      "Q4 review",
      [
        ["Sales overview", "/pages/sales/overview"],
        ["Board pack", "/saved?folder=f2"],
      ],
    ],
    ["To read", [["Q4 report", "/reports/q4.html"]]],
  ]);
  expect(
    space?.querySelector("button[aria-haspopup=dialog]")?.textContent,
  ).toBe("New section");
  expect(teamPageNames()).toEqual(["How it works"]);
  await act(async () => {
    selectTeam("marketing");
    await router.invalidate();
  });
  expect(rail().querySelector('nav[aria-label="Your space"]')).toBeNull();
  expect(teamPageNames()).toEqual([
    "Acquisition",
    "Planning report",
    "How it works",
  ]);
  await act(async () => {
    selectTeam("");
    await router.invalidate();
  });
  expect(router.state.location.pathname).toBe("/saved");
});

it("shows a person without teams their space with no switcher", async () => {
  await openAt("/pages/sales/overview", (cache) => {
    seedSaved(cache, {
      ...SAVED,
      items: [],
      folders: SAVED.folders.filter((folder) => folder.id === "f3"),
    });
  });
  expect(rail().querySelector("select[aria-label=Team]")).toBeNull();
  // An empty section still opens: its one row says it is empty.
  const empty = rail().querySelector(
    'nav[aria-label="Your space"] section[aria-label="To read"] a',
  );
  expect(empty?.textContent).toBe("Empty");
  expect(empty?.getAttribute("href")).toBe("/saved?folder=f3");
});

it("keeps a fold made in the drawer, while the compact rail shows every page", async () => {
  // A page Finance and Marketing share stays open when the team changes.
  await openAt("/pages/sales/planning", (cache) => {
    cache.setQueryData(meQuery.queryKey, demoViewer);
    cache.setQueryData(shellQuery.queryKey, teamShell);
    cache.setQueryData(pageQuery("sales/planning").queryKey, {
      ...PAGE,
      path: "sales/planning",
      title: "Planning report",
    });
  });
  const open = document.querySelector<HTMLButtonElement>(
    'button[aria-label="Open the navigation"]',
  );
  const drawer = document.querySelector<HTMLDialogElement>(
    'dialog[aria-label="Navigation"]',
  );
  if (!open || !drawer) throw new Error("no mobile navigation");
  // jsdom does not implement the native dialog transition.
  Object.defineProperty(drawer, "showModal", {
    value: () => {
      drawer.setAttribute("open", "");
    },
  });
  act(() => {
    open.click();
  });
  expect(drawer.open).toBe(true);
  act(() => {
    selectTeam("marketing", drawer);
  });
  expect(teamSelect().value).toBe("marketing");

  const group = groupButton("Marketing", drawer);
  expect(group.getAttribute("aria-expanded")).toBe("true");
  const listId = group.getAttribute("aria-controls");
  expect(listId).toBeTruthy();
  act(() => {
    group.click();
  });
  expect(group.getAttribute("aria-expanded")).toBe("false");
  expect(document.getElementById(listId ?? "")?.hidden).toBe(true);
  expect(teamPageNames(drawer)).toEqual(["Planning report", "How it works"]);

  const railToggle = rail().querySelector<HTMLButtonElement>(
    'button[aria-label="Collapse the navigation"]',
  );
  if (!railToggle) throw new Error("no rail toggle");
  act(() => {
    railToggle.click();
  });
  // The rail has no fold: the folded group's pages are all there.
  expect(
    rail().querySelector('nav[aria-label="Pages"] button[aria-expanded]'),
  ).toBeNull();
  expect(teamSelect().value).toBe("marketing");
  expect(teamPageNames()).toContain("Acquisition");
  // The fold is kept for the open column and the drawer.
  expect(group.getAttribute("aria-expanded")).toBe("false");
  expect(teamPageNames(drawer)).not.toContain("Acquisition");
});

it("only marks the page link when its badge's number cannot be read", async () => {
  const badge = SHELL.groups[0]?.pages[0]?.badge;
  if (badge == null) throw new Error("no badge");
  const filters = pageFilters(
    SHELL.filters,
    {},
    { today: TODAY, weekStarts: "monday" },
  );
  await openAt("/pages/sales/overview", (client) => {
    client
      .getQueryCache()
      .build(client, { queryKey: badgeQuery(badge, filters).queryKey })
      .setState({
        status: "error",
        error: new ApiError(
          500,
          "query.failed",
          "The badge value could not load",
        ),
      });
  });
  quietly("The badge value could not load");
});

it("reads no badge behind the settings menu, which takes the column", async () => {
  const badge = SHELL.groups[0]?.pages[0]?.badge;
  if (badge == null) throw new Error("no badge");
  const filters = pageFilters(
    SHELL.filters,
    {},
    { today: TODAY, weekStarts: "monday" },
  );
  const clients: QueryClient[] = [];
  await openAt("/settings", (client) => {
    clients.push(client);
  });
  expect(rail().querySelector("nav[aria-label='Pages']")).toBeNull();
  const queries = clients[0]?.getQueryCache();
  if (queries === undefined) throw new Error("no client");
  for (const queryKey of [
    badgeQuery(badge, filters).queryKey,
    metricQuery("shop.orders").queryKey,
  ])
    expect(queries.find({ queryKey })).toBeUndefined();
  // A switched-off query still has its place in the cache: nothing asks it.
  expect(
    queries.find({ queryKey: savedQuery.queryKey })?.isActive() ?? false,
  ).toBe(false);
});

it("keeps each project page reachable when the reader collapses the navigation", async () => {
  await openAt("/pages/sales/overview");
  const collapse = rail().querySelector<HTMLButtonElement>(
    'button[aria-label="Collapse the navigation"]',
  );
  expect(collapse).not.toBeNull();
  act(() => collapse?.click());
  const pages = rail().querySelector('nav[aria-label="Pages"]');
  const overview = pages?.querySelector('a[href="/pages/sales/overview"]');
  expect(overview?.getAttribute("title")).toBe("Sales overview");
  expect(overview?.getAttribute("aria-current")).toBe("page");
  expect(overview?.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
  expect(pages?.querySelectorAll("a").length).toBeGreaterThan(1);
});

it("places Goals after Management overview when the shell lists it", async () => {
  const shell: Shell = {
    ...SHELL,
    groups: [
      {
        name: "Overview",
        pages: [
          {
            path: "sales/overview",
            title: "Management overview",
            kind: "dashboard",
            subpages: [],
            badge: null,
            icon: null,
          },
          {
            app: "goals",
            path: "goals",
            title: "Goals",
            kind: "dashboard",
            subpages: [],
            badge: null,
            icon: null,
          },
        ],
      },
    ],
  };
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(shellQuery.queryKey, shell);
  });
  const links = [...rail().querySelectorAll("nav[aria-label=Pages] a")];
  expect(links.map((link) => link.textContent)).toEqual([
    "Management overview",
    "Goals",
  ]);
  expect(links[1]?.getAttribute("href")).toBe("/goals");
});

it("draws the icon a project names, and the guessed one when it names none", async () => {
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(shellQuery.queryKey, {
      ...SHELL,
      groups: SHELL.groups.map((group) => ({
        ...group,
        pages: group.pages.map((page) =>
          page.path === "sales/overview"
            ? { ...page, icon: "handshake" }
            : page,
        ),
      })),
    });
  });
  const icon = (href: string) =>
    rail().querySelector(`a[href='${href}'] svg`)?.getAttribute("class");
  expect(icon("/pages/sales/overview")).toContain("lucide-handshake");
  expect(icon("/pages/sales/overview")).not.toContain(
    "lucide-layout-dashboard",
  );
});

/** A shell whose Margin page has two sub pages, beside the open Sales overview. */
const foldShell = (): Shell => {
  const shell = structuredClone(SHELL);
  shell.groups[0]?.pages.push({
    path: "sales/margin",
    title: "Margin",
    kind: "dashboard",
    subpages: [
      { path: "sales/margin/by-market", title: "By market", tab: "By market" },
      { path: "sales/margin/bridge", title: "Bridge", tab: "Bridge" },
    ],
    badge: null,
    icon: null,
  });
  return shell;
};
const marginToggle = () => {
  const toggle = rail().querySelector<HTMLButtonElement>(
    'button[aria-label="Show pages of Margin"]',
  );
  if (toggle === null) throw new Error("no sub pages toggle");
  return toggle;
};
const marginTabs = () =>
  [...rail().querySelectorAll("nav[aria-label=Pages] li li a")].map((link) =>
    link.getAttribute("href"),
  );

it("folds a page's sub pages until the reader opens them, without leaving the page", async () => {
  const { router } = await openAt("/pages/sales/overview", (cache) => {
    cache.setQueryData(shellQuery.queryKey, foldShell());
  });
  const toggle = marginToggle();
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  const list = document.getElementById(
    toggle.getAttribute("aria-controls") ?? "",
  );
  expect(list?.hidden).toBe(true);
  expect(marginTabs()).toEqual([]);
  await act(async () => {
    toggle.click();
    await router.invalidate();
  });
  expect(router.state.location.pathname).toBe("/pages/sales/overview");
  expect(marginToggle().getAttribute("aria-expanded")).toBe("true");
  expect(
    document.getElementById(marginToggle().getAttribute("aria-controls") ?? "")
      ?.hidden,
  ).toBe(false);
  expect(marginTabs()).toEqual([
    "/pages/sales/margin/by-market",
    "/pages/sales/margin/bridge",
  ]);
  act(() => {
    marginToggle().click();
  });
  expect(marginToggle().getAttribute("aria-expanded")).toBe("false");
  expect(marginTabs()).toEqual([]);
});

it("opens the sub pages of the page the reader is on, and of a sub page's parent", async () => {
  const { router } = await openAt("/pages/sales/margin/bridge", (cache) => {
    cache.setQueryData(shellQuery.queryKey, foldShell());
  });
  expect(marginToggle().getAttribute("aria-expanded")).toBe("true");
  expect(
    rail()
      .querySelector("a[href='/pages/sales/margin/bridge']")
      ?.getAttribute("aria-current"),
  ).toBe("page");
  // The reader may fold it where they are; opening the page shows them again.
  act(() => {
    marginToggle().click();
  });
  expect(marginTabs()).toEqual([]);
  await act(async () => {
    rail()
      .querySelector<HTMLAnchorElement>("a[href='/pages/sales/margin']")
      ?.click();
    await router.invalidate();
  });
  expect(router.state.location.pathname).toBe("/pages/sales/margin");
  expect(marginToggle().getAttribute("aria-expanded")).toBe("true");
  expect(marginTabs()).toHaveLength(2);
});

it("leaves the fold out of the compact rail", async () => {
  await openAt("/pages/sales/margin", (cache) => {
    cache.setQueryData(shellQuery.queryKey, foldShell());
  });
  act(() => {
    rail()
      .querySelector<HTMLButtonElement>(
        'button[aria-label="Collapse the navigation"]',
      )
      ?.click();
  });
  expect(
    rail().querySelector('button[aria-label="Show pages of Margin"]'),
  ).toBeNull();
  expect(marginTabs()).toEqual([]);
  expect(rail().querySelector("a[href='/pages/sales/margin']")).not.toBeNull();
});

const page = (path: string, subpages: string[] = []) => ({
  path,
  title: path,
  kind: "dashboard" as const,
  subpages: subpages.map((sub) => ({ path: sub, title: sub, tab: sub })),
  badge: null,
  icon: null,
});
const switchGroups: Shell["groups"] = [
  {
    name: "Finance",
    teams: ["finance"],
    pages: [page("finance/overview", ["finance/overview/cash"])],
  },
  {
    name: "Marketing",
    teams: ["marketing"],
    pages: [page("marketing/funnel"), page("marketing/[campaign]")],
  },
  { name: "Everyone", pages: [page("shared/overview")] },
  { name: "Metrics Book", book: true, pages: [page("book/finance")] },
];
const switchTo = (
  team: string,
  address: string,
  more: Partial<Parameters<typeof teamDestination>[0]> = {},
) =>
  teamDestination({
    team,
    groups: switchGroups,
    curated: [{ role: "finance" }],
    homeTeams: [],
    space: false,
    address,
    openPath: undefined,
    search: {},
    ...more,
  });

it("opens the home of a team that has one", () => {
  expect(switchTo("finance", "/pages/marketing/funnel")).toEqual({
    to: "/",
    search: { team: "finance" },
  });
  expect(switchTo("finance", "/", { search: { team: "marketing" } })).toEqual({
    to: "/",
    search: { team: "finance" },
  });
});

it("opens the home of a team with key numbers of its own", () => {
  expect(
    switchTo("marketing", "/pages/finance/overview", {
      homeTeams: [{ team: "marketing" }],
    }),
  ).toEqual({ to: "/", search: { team: "marketing" } });
});

it("opens the first page of a team without a home", () => {
  expect(switchTo("marketing", "/pages/finance/overview")).toEqual({
    to: "/pages/$",
    params: { _splat: "marketing/funnel" },
    search: {},
  });
  // A team's own page beats its home.
  expect(switchTo("finance", "/pages/finance/overview/cash")).toBeUndefined();
});

it("keeps a page for every team, a Metrics Book page and the team's own entity page", () => {
  expect(switchTo("marketing", "/pages/shared/overview")).toBeUndefined();
  expect(switchTo("marketing", "/pages/book/finance")).toBeUndefined();
  expect(
    switchTo("marketing", "/pages/marketing/acme", {
      openPath: "marketing/[campaign]",
    }),
  ).toBeUndefined();
});

it("leaves an entity page that no group lists for the new team's default", () => {
  // Opened by a click on a row: it belongs to no team's pages.
  expect(
    switchTo("marketing", "/pages/venues/v-1", { openPath: "venues/[venue]" }),
  ).toEqual({
    to: "/pages/$",
    params: { _splat: "marketing/funnel" },
    search: {},
  });
  expect(
    switchTo("finance", "/pages/venues/v-1", { openPath: "venues/[venue]" }),
  ).toEqual({ to: "/", search: { team: "finance" } });
});

it("keeps the open page under All teams, and opens a person's own space", () => {
  expect(switchTo("", "/pages/finance/overview")).toBeUndefined();
  expect(switchTo("", "/", { search: { team: "finance" } })).toEqual({
    to: "/",
    search: {},
  });
  expect(switchTo("", "/pages/finance/overview", { space: true })).toEqual({
    to: "/saved",
  });
});

it("carries the page filters to a page and none to the home", () => {
  const search = {
    period: "last_month",
    country: ["DK", "SE"],
    "trend.net_sales.grain": "week",
  };
  expect(switchTo("marketing", "/pages/finance/overview", { search })).toEqual({
    to: "/pages/$",
    params: { _splat: "marketing/funnel" },
    search: { period: "last_month", country: ["DK", "SE"] },
  });
  expect(switchTo("finance", "/pages/marketing/funnel", { search })).toEqual({
    to: "/",
    search: { team: "finance" },
  });
  // The home's own team is no page filter.
  expect(switchTo("marketing", "/", { search: { team: "finance" } })).toEqual({
    to: "/pages/$",
    params: { _splat: "marketing/funnel" },
    search: {},
  });
});
