import { icons } from "lucide-react";
import { describe, expect, it } from "vitest";
import type { Shell } from "../../pages/data";
import { pageIcon } from "../../pages/rail";
import { KINDS } from "../../space/order";
import { navIcon } from "../nav-icons";
import { RESOURCE_SECTIONS } from "../section";
import { count, flat, input, page, SHELL } from "./fixture";
import {
  pageIconName,
  RESOURCE_ICONS,
  ROUTE_ICONS,
  SAVED_ICONS,
} from "./icons";
import { appEntry, navObject } from "./nav-object";
import { ARIA_CURRENT } from "./types";

const find = (id: string, more: Parameters<typeof input>[0] = {}) =>
  flat(navObject(input(more)).entries).find((entry) => entry.id === id);
const ids = (more: Parameters<typeof input>[0] = {}) =>
  flat(navObject(input(more)).entries).map((entry) => entry.id);

const component = (name: string) =>
  icons[
    name
      .split("-")
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join("") as keyof typeof icons
  ];

describe("navObject", () => {
  it("is frozen data that survives JSON", () => {
    const made = navObject(input({ path: "/pages/products/stock/late" }));
    expect(JSON.parse(JSON.stringify(made))).toStrictEqual(made);
    expect(Object.isFrozen(made)).toBe(true);
    expect(Object.isFrozen(made.entries[0])).toBe(true);
  });

  it("draws the same before the shell has come", () => {
    const made = navObject(input({ shell: undefined, person: undefined }));
    expect(made.teams).toEqual([]);
    expect(made.entries.map((entry) => entry.id)).toContain("home");
  });

  it("marks the open page and what holds it", () => {
    const more = { path: "/pages/products/stock/late", team: "supply" };
    expect(find("page:products/stock/late", more)?.current).toBe("page");
    expect(find("page:products/stock", more)).toMatchObject({
      current: "parent",
      open: true,
    });
    expect(find("group:Supply", { ...more, team: "supply" })?.current).toBe(
      "parent",
    );
  });

  it("tells the place a person is in from what holds it", () => {
    // Today's sidebar gives Metrics aria-current="page" on every page below
    // it, and Guides "true" while one of its guides is open.
    const below = { path: "/catalog/metrics/a/b" };
    expect(find("resource:metrics", below)?.current).toBe("section");
    expect(find("core:resources", below)?.current).toBe("parent");
    const guide = { path: "/pages/help/start" };
    expect(find("guide:help/start", guide)?.current).toBe("page");
    expect(find("resource:guides", guide)?.current).toBe("parent");
    expect(ARIA_CURRENT).toEqual({
      page: "page",
      section: "page",
      parent: "true",
    });
    const order = {
      path: "/apps/purchasing/orders/17",
      team: "supply",
    };
    expect(find("app:purchasing/orders", order)?.current).toBe("section");
    // Two entries lead there: the one that names the screen is where they are.
    const [supply, ...rest] = SHELL.groups;
    if (supply === undefined) throw new Error("No group");
    const whole = {
      app: "purchasing",
      screen: null,
      label: "Purchasing",
      icon: null,
      path: "/orders",
    };
    const twice = {
      ...order,
      shell: {
        ...SHELL,
        groups: [{ ...supply, pages: [whole, ...supply.pages] }, ...rest],
      },
    };
    expect(find("app:purchasing", twice)?.current).toBeUndefined();
    expect(find("app:purchasing/orders", twice)?.current).toBe("section");
  });

  it("marks Guides as what holds a guide that has no row", () => {
    // Never "section": today's sidebar gives Guides "true" there as well.
    for (const path of ["/book/areas/unread", "/pages/help/gone"]) {
      const made = flat(navObject(input({ path })).entries);
      expect(
        made
          .filter(({ current }) => current !== undefined)
          .map(({ id, current }) => [id, current]),
        path,
      ).toEqual([
        ["core:resources", "parent"],
        ["resource:guides", "parent"],
      ]);
    }
  });

  it("marks a saved page whose address needs encoding", () => {
    const saved = (href: string, path: string, kind = "page") => {
      const space = {
        folders: [],
        items: [
          {
            kind,
            target: "t",
            label: "Saved",
            folder_id: null,
            href,
            position: 0,
            created_at: "2026-01-01T00:00:00Z",
          },
        ],
      } as unknown as NonNullable<Parameters<typeof input>[0]>["space"];
      return find(`saved:${kind}/t`, { path, ...(space && { space }) })
        ?.current;
    };
    // The open address is a page's own path, as `useOpenAddress` writes it.
    const open = "/pages/products/a b";
    expect(saved("/pages/products/a%20b", open)).toBe("page");
    expect(saved("/pages/products/a%20b?period=year", open)).toBe("page");
    expect(saved("/pages/products/a b", open)).toBe("page");
    expect(saved("/pages/products/a%2520b", open)).toBeUndefined();
    expect(saved("/pages/products/100%25", "/pages/products/100%")).toBe(
      "page",
    );
    // Elsewhere the router leaves a part of the address encoded.
    const lineage = "/catalog/lineage/dbt_model%3Ashop.orders";
    expect(saved(lineage, lineage, "model")).toBe("page");
  });

  it("is resolved for a narrow column of icons", () => {
    const more = {
      team: "supply",
      path: "/pages/products/stock/late",
      open: { "group:Supply": false, "core:resources": false },
      counts: {
        home: count(1, "thing to do"),
        "page:products/stock": count(12, "products low on stock"),
        "app:purchasing/orders": count(3, "orders to approve"),
        alerts: count(2, "Alerts, 2 unread"),
      },
    };
    const wide = navObject(input(more));
    const made = navObject(input({ ...more, compact: true }));
    const drawn = flat(made.entries);
    for (const id of ["group:Supply", "core:resources"]) {
      expect(flat(wide.entries).find((each) => each.id === id)?.open).toBe(
        false,
      );
      expect(drawn.find((each) => each.id === id)?.open, id).toBe(true);
    }
    expect(drawn.filter(({ kind }) => kind === "tab")).toEqual([]);
    expect(drawn.filter(({ count: number }) => number)).toEqual([]);
    // The page still says that what is open is inside it.
    expect(drawn.find(({ id }) => id === "page:products/stock")?.current).toBe(
      "parent",
    );
    expect(made.tools.find(({ id }) => id === "alerts")?.count).toEqual(
      more.counts.alerts,
    );
    const panel = (path: string) =>
      navObject(input({ path, compact: true })).panel;
    expect(panel("/catalog/metrics")).toBeUndefined();
    expect(panel("/reports")).toBeUndefined();
    expect(panel("/settings")).toEqual({
      id: "settings",
      replaces_entries: true,
    });
  });

  it("marks a parent only over an entry that is marked", () => {
    for (const path of [
      "/",
      "/goals",
      "/guides",
      "/pages/help/start",
      "/pages/products/stock/late",
      "/catalog/metrics/a/b",
      "/catalog/lineage/source%3Ashop",
    ]) {
      const made = navObject(input({ path, team: "supply" }));
      for (const held of flat(made.entries).filter(
        ({ current }) => current === "parent",
      ))
        expect(
          held.entries?.some(({ current }) => current !== undefined),
          `${path} ${held.id}`,
        ).toBe(true);
    }
  });

  it("keeps a person's folds, by entry id", () => {
    const open = { "group:Everyone": false, "page:products/stock": true };
    expect(find("group:Everyone", { open, person: "anonymous" })?.open).toBe(
      false,
    );
    expect(find("page:products/stock", { open, team: "supply" })?.open).toBe(
      true,
    );
  });

  it("shows an entity's tabs while one is open, with a stable id", () => {
    const tab = "page:products/[product]/sales";
    expect(ids({ team: "supply" })).not.toContain(tab);
    const open = {
      team: "supply",
      path: "/pages/products/a b/sales",
      entity: {
        path: "products/[product]",
        parameter: { name: "product", value: "a b" },
      },
    };
    expect(find(tab, open)).toMatchObject({
      href: "/pages/products/a%20b/sales",
      current: "page",
    });
    expect(find("page:products/[product]", open)?.current).toBe("page");
  });

  it("filters the groups to the chosen team", () => {
    expect(ids({ person: "anonymous" })).toContain("group:Supply");
    // All teams is a person's own space: a team's groups wait for the team.
    expect(ids()).not.toContain("group:Supply");
    const chosen = navObject(input({ team: "supply" }));
    expect(chosen.team).toBe("supply");
    expect(chosen.teams).toEqual([{ id: "supply", label: "Supply chain" }]);
    expect(ids({ team: "gone" })).not.toContain("group:Supply");
  });

  it("prefers the team the home's address names, and only there", () => {
    const team = (more: Parameters<typeof input>[0]) =>
      navObject(input(more)).team;
    const shell: Shell = {
      ...SHELL,
      groups: [
        ...SHELL.groups,
        { name: "Buying", teams: ["buying"], pages: [page("buy", "Buy")] },
      ],
    };
    const saved = { shell, team: "supply" };
    expect(team({ ...saved, askedTeam: "buying" })).toBe("buying");
    expect(team({ ...saved, askedTeam: "gone" })).toBe("supply");
    expect(team({ ...saved, askedTeam: ["buying"] })).toBe("supply");
    expect(team({ ...saved, askedTeam: "buying", path: "/goals" })).toBe(
      "supply",
    );
    expect(team({ shell, team: "gone", askedTeam: "gone" })).toBe("");
  });

  it("keeps the entries on a phone while Settings is open", () => {
    const panel = (place: "side" | "top" | "menu") =>
      navObject(input({ path: "/settings", place })).panel;
    expect(panel("side")).toEqual({ id: "settings", replaces_entries: true });
    for (const place of ["top", "menu"] as const)
      expect(panel(place)).toEqual({ id: "settings", replaces_entries: false });
  });

  it("gives no two rows one id, whatever a project names its own", () => {
    const shell: Shell = {
      ...SHELL,
      groups: [
        ...[
          "resources",
          "loose",
          "space/f1",
          "guides/start",
          "core:resources",
        ].map((name) => ({ name, pages: [page(`in/${name}`, name)] })),
        {
          name: "Metrics Book",
          book: true,
          pages: ["guides", "overview", "book", "book/areas/sales"].map(
            (path) => page(path, path, { kind: "guide" }),
          ),
        },
      ],
    };
    const all = ids({ shell });
    expect(all.filter((id, index) => all.indexOf(id) !== index)).toEqual([]);
    expect(all).toContain("group:resources");
    expect(all).toContain("core:resources");
  });

  it("takes app entries from the shell's answer", () => {
    const counts = {
      "app:purchasing/orders": count(3, "orders to approve"),
    };
    expect(find("app:purchasing/orders", { team: "supply", counts })).toEqual({
      id: "app:purchasing/orders",
      kind: "app",
      label: "Purchase orders",
      icon: "clipboard-list",
      href: "/apps/purchasing/orders",
      count: count(3, "orders to approve"),
    });
    expect(
      appEntry(
        { app: "a", screen: null, label: "C", icon: "no-such", path: "/" },
        input(),
      ),
    ).toEqual({
      id: "app:a",
      kind: "app",
      label: "C",
      icon: "layout-grid",
      href: "/apps/a",
    });
  });

  it("says that an app is paused in one word, by nobody's name and without a count", () => {
    const paused = { by: "Alex Winther", at: "2026-12-23T14:05:00Z" };
    const counts = { "app:a": count(3, "waiting for you") };
    const entry = appEntry(
      { app: "a", screen: null, label: "A", icon: null, path: "/", paused },
      input({ counts }),
    );
    expect(entry).toEqual({
      id: "app:a",
      kind: "app",
      label: "A",
      icon: "layout-grid",
      href: "/apps/a",
      note: "Paused",
    });
  });

  it("gives a demo visitor the entries of an app that takes guests alone", () => {
    const purchasing = {
      name: "purchasing",
      label: "Purchasing",
      labels: {},
      version: "1",
      origin: "https://purchasing.example.com",
      actions: [],
      opens: {},
      pages: [],
      permissions: [],
      reads: [],
      records: [],
      screens: [],
    };
    const seen = (app: NonNullable<Shell["apps"]>[number]) =>
      ids({
        person: "anonymous",
        team: "supply",
        shell: { ...SHELL, apps: [app] },
      });
    const entry = "app:purchasing/orders";
    expect(seen(purchasing)).not.toContain(entry);
    expect(seen({ ...purchasing, guest: true })).toContain(entry);
  });

  it("gives no app entry or count to a demo visitor or a view as someone", () => {
    const counts = {
      "app:purchasing/orders": count(3, "orders to approve"),
    };
    for (const more of [
      { person: "anonymous" },
      { person: "service_account" },
      { viewing: true },
    ] as const) {
      const made = JSON.stringify(
        navObject(input({ ...more, team: "supply", counts })),
      );
      expect(made).not.toContain("purchasing");
      expect(made).not.toContain("orders to approve");
    }
  });

  it("hides no app before the person or the view is read", () => {
    for (const more of [{ person: undefined }, { viewing: undefined }])
      expect(ids({ ...more, team: "supply" })).toContain(
        "app:purchasing/orders",
      );
  });

  it("shows a person's own space only once it is known whose view this is", () => {
    const loading = navObject(input({ viewing: undefined, team: "supply" }));
    expect(flat(loading.entries).map(({ kind }) => kind)).not.toContain(
      "space",
    );
    // The api leaves apps out of a view, so what it sent stays.
    expect(flat(loading.entries).map(({ id }) => id)).toContain(
      "app:purchasing/orders",
    );
    expect(navObject(input({ viewing: undefined })).own_space).toBeUndefined();
  });

  it("names no team for a group that holds only an app a visitor cannot open", () => {
    const shell: Shell = {
      ...SHELL,
      groups: [
        {
          name: "Buying",
          teams: ["buying"],
          pages: [
            { app: "p", screen: "o", label: "O", icon: null, path: "/o" },
          ],
        },
      ],
    };
    expect(navObject(input({ shell, person: "anonymous" })).teams).toEqual([]);
  });

  it("leaves out what a section that is off would open", () => {
    const off = (...sections: Shell["ui"]["sections"]["off"]) => ({
      shell: {
        ...SHELL,
        ui: { ...SHELL.ui, sections: { off: sections } },
      },
      team: "supply",
    });
    expect(ids(off("home"))).not.toContain("home");
    expect(navObject(input(off("home"))).brand.href).toBeUndefined();
    expect(ids(off("catalog"))).not.toContain("resource:metrics");
    expect(ids(off("catalog"))).toContain("resource:guides");
    expect(ids(off("goals"))).not.toContain("resource:goals");
    expect(ids(off("pages"))).not.toContain("page:products/stock");
    expect(ids(off())).toContain("app:purchasing/orders");
    expect(ids(off("apps"))).not.toContain("app:purchasing/orders");
    expect(ids(off("apps"))).toContain("page:products/stock");
    expect(ids(off("pages"))).toContain("app:purchasing/orders");
    expect(ids(off("pages", "apps"))).not.toContain("group:Supply");
    expect(ids(off("pages"))).not.toContain("resource:guides");
    expect(ids(off("book"))).not.toContain("guide:book/start");
    expect(ids(off("saved"))).not.toContain("space:f1");
    const tools = navObject(input(off("search", "inbox"))).tools;
    expect(tools.map((tool) => tool.id)).not.toContain("search");
    expect(tools.map((tool) => tool.id)).not.toContain("alerts");
  });

  it("shows no number a screen reader would hear bare", () => {
    const counts = { home: count(1, " ") };
    expect(find("home", { counts })?.count).toBeUndefined();
  });

  it("writes only same-origin addresses", () => {
    const made = navObject(
      input({
        brand: {
          ...input().brand,
          paths: { logo: "//example.com/logo.svg" },
        },
      }),
    );
    expect(made.brand.logo).toBeUndefined();
    const hrefs = [...flat(made.entries), ...made.tools].flatMap((each) =>
      each.href === undefined ? [] : [each.href],
    );
    for (const href of hrefs) expect(href).toMatch(/^\/(?!\/)/u);
    expect(find("saved:report/weekly")?.href).toBe("/saved?folder=f1");
  });
});

describe("icon names", () => {
  it("names the icon the sidebar draws for a page", () => {
    const pages = [
      ...Object.keys(ROUTE_ICONS).map((route) => page(route, route)),
      page("unknown", "Unknown"),
      page("a/b", "B", { icon: "boxes" }),
      page("a/b", "B", { icon: "no-such-icon" }),
      page("help/a", "A", { kind: "guide" }),
    ];
    for (const each of pages)
      expect(component(pageIconName(each)), each.path).toBe(pageIcon(each));
  });

  it("gives the host a drawing for every name", () => {
    const names = [
      ...Object.values(ROUTE_ICONS),
      ...Object.values(RESOURCE_ICONS),
      ...Object.values(SAVED_ICONS),
      ...flat(navObject(input({ team: "supply" })).entries).flatMap((entry) =>
        entry.icon === undefined ? [] : [entry.icon],
      ),
      ...navObject(input({ path: "/pages/products/stock" })).tools.map(
        (tool) => tool.icon,
      ),
    ];
    for (const name of names) expect(navIcon(name), name).toBe(component(name));
  });

  it("names a real icon for every resource and saved kind", () => {
    for (const { to } of RESOURCE_SECTIONS)
      expect(component(RESOURCE_ICONS[to]), to).toBeDefined();
    for (const [kind, [, icon]] of Object.entries(KINDS))
      expect(component(SAVED_ICONS[kind as keyof typeof KINDS])).toBe(icon);
  });
});
