import { icons } from "lucide-react";
import { describe, expect, it } from "vitest";
import { pageIcon } from "../../pages/rail";
import { KINDS } from "../../space/order";
import { RESOURCE_SECTIONS } from "../section";
import { count, flat, input, page, SHELL } from "./fixture";
import {
  pageIconName,
  RESOURCE_ICONS,
  ROUTE_ICONS,
  SAVED_ICONS,
} from "./icons";
import { appEntry, navObject, type NavShell } from "./nav-object";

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
    expect(find("resource:metrics", { path: "/catalog/metrics/a/b" })).toEqual(
      expect.objectContaining({ current: "parent" }),
    );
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

  it("takes app entries from a made-up shell answer", () => {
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
        { kind: "app", app: "a b", screen: "c", title: "C", icon: null },
        input(),
      ),
    ).toEqual({
      id: "app:a b/c",
      kind: "app",
      label: "C",
      href: "/apps/a%20b/c",
    });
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

  it("names no team for a group that holds only an app a visitor cannot open", () => {
    const shell: NavShell = {
      ...SHELL,
      groups: [
        {
          name: "Buying",
          teams: ["buying"],
          pages: [
            { kind: "app", app: "p", screen: "o", title: "O", icon: null },
          ],
        },
      ],
    };
    expect(navObject(input({ shell, person: "anonymous" })).teams).toEqual([]);
  });

  it("leaves out what a section that is off would open", () => {
    const off = (...sections: NavShell["ui"]["sections"]["off"]) => ({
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
    expect(ids(off("pages"))).not.toContain("resource:guides");
    expect(ids(off("book"))).not.toContain("guide:book/start");
    expect(ids(off("saved"))).not.toContain("group:space/f1");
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
    expect(find("resource:saved/report/weekly")?.href).toBe("/saved?folder=f1");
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

  it("names a real icon for every resource and saved kind", () => {
    for (const { to } of RESOURCE_SECTIONS)
      expect(component(RESOURCE_ICONS[to]), to).toBeDefined();
    for (const [kind, [, icon]] of Object.entries(KINDS))
      expect(component(SAVED_ICONS[kind as keyof typeof KINDS])).toBe(icon);
  });
});
