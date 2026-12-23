import { describe, expect, it } from "vitest";
import { RESOURCE_SECTIONS } from "../section";
import { count, flat, input } from "./fixture";
import { navObject, type NavInput } from "./nav-object";
import type { NavObject } from "./types";

/*
 * Everything the navigation draws today (nav.tsx, pages/rail.tsx,
 * sidebar-folders.tsx, space/rail.tsx and the Guides tree), and where it goes.
 * An entry, a tool or a field must be in the object. A host panel is drawn by
 * the core under or beside the entries; the object only names which one is
 * open. Outside stands outside every template.
 */

type Row = [
  thing: string,
  as: "entry" | "tool" | "field" | "host panel" | "outside",
  carried?: (made: NavObject) => unknown,
  from?: Partial<NavInput>,
];

const entry = (id: string) => (made: NavObject) =>
  flat(made.entries).find((each) => each.id === id);
const tool = (id: string) => (made: NavObject) =>
  made.tools.find((each) => each.id === id);
const panel = (id: string) => (made: NavObject) => made.panel?.id === id;

const supply = { team: "supply" };
const counts = {
  "page:products/stock": count(12, "products low on stock"),
  "app:purchasing/orders": count(3, "orders to approve"),
  alerts: count(2, "Alerts, 2 unread"),
};

const INVENTORY: Row[] = [
  ["logo, mark, their dark files, the name", "field", (m) => m.brand.logo_dark],
  ["the logo's link home", "field", (m) => m.brand.href],
  ["compact mode", "field", (m) => m.compact, { compact: true }],
  ["Home", "entry", entry("home")],
  ["Search, with its key", "tool", (m) => tool("search")(m)?.shortcut],
  ["team switcher", "field", (m) => m.teams.length > 0],
  ["the choice with no team", "field", (m) => m.no_team],
  ["shell groups", "entry", entry("group:Supply"), supply],
  ["a group's fold", "field", (m) => entry("group:Supply")(m)?.open, supply],
  ["pages", "entry", entry("page:products/stock"), supply],
  ["sub pages", "entry", entry("page:products/stock/late"), supply],
  [
    "an open entity's tabs",
    "entry",
    entry("page:products/[product]/sales"),
    {
      ...supply,
      entity: {
        path: "products/[product]",
        parameter: { name: "product", value: "p1" },
      },
    },
  ],
  ["badges", "field", (m) => entry("page:products/stock")(m)?.count, supply],
  [
    "a badge that could not be read",
    "field",
    (m) => entry("page:products/stock")(m)?.count,
    {
      ...supply,
      counts: {
        "page:products/stock": {
          unavailable: true,
          says: "Number not available",
        },
      },
    },
  ],
  ["apps", "entry", entry("app:purchasing/orders"), supply],
  ["Goals", "entry", entry("resource:goals")],
  ["your space's sections", "entry", entry("group:space/f1")],
  ["what sits in no section", "entry", entry("group:space/loose")],
  ["a section inside a section", "entry", entry("group:space/f2")],
  ["a saved thing", "entry", entry("resource:saved/page/products/stock")],
  ["an empty section's row", "entry", entry("group:space/f3/empty")],
  ["New section", "tool", tool("new_section")],
  ["the Resources group", "entry", entry("group:resources")],
  ...RESOURCE_SECTIONS.map(({ to, label }): Row => [
    label,
    "entry",
    entry(`resource:${to.split("/").at(-1) ?? ""}`),
  ]),
  ["Guides", "entry", entry("resource:guides")],
  ["a Guides section", "entry", entry("group:guides/start")],
  ["a guide", "entry", entry("guide:help/start")],
  ["the Metrics Book's areas", "entry", entry("guide:book/areas/sales")],
  ["a business guide", "entry", entry("guide:book/margin")],
  ["the alerts bell and its count", "tool", (m) => tool("alerts")(m)?.count],
  [
    "Help for this page",
    "tool",
    tool("help"),
    { path: "/pages/products/stock" },
  ],
  ["settings menu", "host panel", panel("settings"), { path: "/settings" }],
  ["Back to workspace", "host panel"],
  ["settings picker on a phone", "host panel"],
  [
    "metrics tree",
    "host panel",
    panel("metrics"),
    { path: "/catalog/metrics" },
  ],
  [
    "datasets tree",
    "host panel",
    panel("datasets"),
    { path: "/catalog/datasets" },
  ],
  ["terms tree", "host panel", panel("terms"), { path: "/catalog/terms" }],
  [
    "dbt model folders",
    "host panel",
    panel("models"),
    { path: "/catalog/lineage/dbt_model%3Ashop.orders" },
  ],
  [
    "data sources list",
    "host panel",
    panel("data_sources"),
    { path: "/catalog/lineage/source%3Ashop" },
  ],
  [
    "reverse ETL list",
    "host panel",
    panel("reverse_etl"),
    { path: "/catalog/reverse-etl" },
  ],
  [
    "policy tag list",
    "host panel",
    panel("policy_tags"),
    { path: "/catalog/policy-tags" },
  ],
  ["reports tree", "host panel", panel("reports"), { path: "/reports" }],
  ["account button, settings link and theme", "outside"],
  ["a theme that was not saved", "outside"],
  ["sample data notice", "outside"],
  ["viewing as someone bar", "outside"],
  ["the phone's top bar: section, title, page buttons", "outside"],
  ["collapse button and resize handle", "outside"],
  ["names beside the compact icons", "outside"],
];

describe("the inventory of today's navigation", () => {
  it.each(INVENTORY.filter((row) => row[2] !== undefined))(
    "carries %s (%s)",
    (_thing, _as, carried, from) => {
      expect(carried?.(navObject(input({ counts, ...from })))).toBeTruthy();
    },
  );
});
