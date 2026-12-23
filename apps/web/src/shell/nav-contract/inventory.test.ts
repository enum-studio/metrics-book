import { describe, expect, it } from "vitest";
import { RESOURCE_SECTIONS } from "../section";
import { count, flat, input, SHELL } from "./fixture";
import { navObject, type NavInput } from "./nav-object";
import type { NavObject, NavPanelId, NavToolId } from "./types";
import { WORDS } from "./words";

/*
 * Everything the navigation drew before it became a template (nav.tsx,
 * pages/rail.tsx, sidebar-folders.tsx, space/rail.tsx and the Guides tree),
 * and where it goes.
 * An entry, a tool or a field must be in the object. A host panel is drawn by
 * the core under or beside the entries; the object only names which one is
 * open.
 */

type Row = [thing: string, as: As, from?: Partial<NavInput>];
type As =
  | { entry: string }
  | { tool: NavToolId }
  | { panel: NavPanelId }
  /** What the field reads, and what it must hold. */
  | { field: (made: NavObject) => unknown; holds: unknown };

const entry = (id: string): As => ({ entry: id });
const tool = (id: NavToolId): As => ({ tool: id });
const panel = (id: NavPanelId): As => ({ panel: id });
const field = (read: (made: NavObject) => unknown, holds: unknown): As => ({
  field: read,
  holds,
});
const at = (made: NavObject, id: string) =>
  flat(made.entries).find((each) => each.id === id);
const mark = (id: string, current: string) =>
  field((made) => at(made, id)?.current, current);
const toolIds = (made: NavObject) => made.tools.map((each) => each.id);

const supply = { team: "supply" };
const counts = {
  "page:products/stock": count(12, "products low on stock"),
  "app:purchasing/orders": count(3, "orders to approve"),
  alerts: count(2, "Alerts, 2 unread"),
};
const unread = {
  unavailable: true,
  says: WORDS.countUnavailable,
  title: WORDS.countUnavailableTitle,
} as const;

const INVENTORY: Row[] = [
  [
    "logo, mark, their dark files, the name",
    field((made) => made.brand, {
      name: "Example Shop",
      href: "/",
      logo: "/brand/logo.svg",
      mark: "/brand/mark.svg",
      logo_dark: "/brand/logo-dark.svg",
      mark_dark: "/brand/mark-dark.svg",
    }),
  ],
  ["the logo's link home", field((made) => made.brand.href, "/")],
  ["compact mode", field((made) => made.compact, true), { compact: true }],
  ["where it is drawn", field((made) => made.place, "menu"), { place: "menu" }],
  [
    "a folded group, open in compact mode",
    field((made) => at(made, "group:Supply")?.open, true),
    { ...supply, compact: true, open: { "group:Supply": false } },
  ],
  [
    "a page without its tabs in compact mode",
    field((made) => at(made, "page:products/stock")?.entries, undefined),
    { ...supply, compact: true },
  ],
  [
    "no badge in compact mode",
    field((made) => at(made, "page:products/stock")?.count, undefined),
    { ...supply, compact: true },
  ],
  [
    "no metrics tree in compact mode",
    field((made) => made.panel, undefined),
    { compact: true, path: "/catalog/metrics" },
  ],
  ["Home", entry("home")],
  ["Search", tool("search")],
  [
    "the key that opens Search",
    field(
      (made) => made.tools.find(({ id }) => id === "search")?.shortcut,
      "/",
    ),
  ],
  [
    "team switcher",
    field((made) => made.teams, [{ id: "supply", label: "Supply chain" }]),
  ],
  ["the choice with no team", field((made) => made.no_team, "Your space")],
  ["the saved team", field((made) => made.team, "supply"), supply],
  [
    "a team the home's address names, before the saved one",
    field((made) => made.team, "supply"),
    { team: "gone", askedTeam: "supply" },
  ],
  [
    "an asked team that is gone, so the saved one stands",
    field((made) => made.team, "supply"),
    { ...supply, askedTeam: "gone" },
  ],
  ["shell groups", entry("group:Supply"), supply],
  [
    "a group's fold",
    field((made) => at(made, "group:Supply")?.open, false),
    { ...supply, open: { "group:Supply": false } },
  ],
  ["pages", entry("page:products/stock"), supply],
  ["sub pages", entry("page:products/stock/late"), supply],
  [
    "a sub page's whole title on hover",
    field((made) => at(made, "page:products/stock/late")?.title, "Late stock"),
    supply,
  ],
  [
    "the open page",
    mark("page:products/stock/late", "page"),
    { ...supply, path: "/pages/products/stock/late" },
  ],
  [
    "a page whose tab is open",
    mark("page:products/stock", "parent"),
    { ...supply, path: "/pages/products/stock/late" },
  ],
  [
    "a resource whose own page is open",
    mark("resource:metrics", "page"),
    { path: "/catalog/metrics" },
  ],
  [
    "a resource while a screen below it is open",
    mark("resource:metrics", "section"),
    { path: "/catalog/metrics/orders/net_sales" },
  ],
  [
    "Guides while one of its guides is open",
    mark("resource:guides", "parent"),
    { path: "/pages/help/start" },
  ],
  [
    "Guides while a guide without a row is open",
    mark("resource:guides", "parent"),
    { path: "/book/areas/unread" },
  ],
  [
    "an open entity's tabs",
    entry("page:products/[product]/sales"),
    {
      ...supply,
      entity: {
        path: "products/[product]",
        parameter: { name: "product", value: "p1" },
      },
    },
  ],
  [
    "badges",
    field(
      (made) => at(made, "page:products/stock")?.count,
      counts["page:products/stock"],
    ),
    supply,
  ],
  [
    "a badge that could not be read",
    field((made) => at(made, "page:products/stock")?.count, unread),
    { ...supply, counts: { "page:products/stock": unread } },
  ],
  ["apps", entry("app:purchasing/orders"), supply],
  ["Goals", entry("resource:goals")],
  [
    "Sent, for who may send or has sent",
    entry("resource:sent"),
    { shell: { ...SHELL, sends: true } },
  ],
  [
    "no Sent for who may not and has not",
    field((made) => at(made, "resource:sent"), undefined),
  ],
  [
    "no Sent for a visitor",
    field((made) => at(made, "resource:sent"), undefined),
    { shell: { ...SHELL, sends: true }, person: "anonymous" },
  ],
  ["your space's sections", entry("space:f1")],
  ["what sits in no section", entry("core:loose")],
  ["a section inside a section", entry("space:f2")],
  ["a saved thing", entry("saved:page/products/stock")],
  ["an empty section's row", entry("core:empty/f3")],
  [
    "which row only says that a section is empty",
    field(
      (made) =>
        flat(made.entries)
          .filter((each) => each.empty)
          .map(({ id }) => id),
      ["core:empty/f3"],
    ),
  ],
  [
    "the words of an empty section",
    field((made) => at(made, "core:empty/f3")?.label, "Empty"),
  ],
  [
    "its words in compact mode, which shows no heading",
    field((made) => at(made, "core:empty/f3")?.label, "Later: empty"),
    { compact: true },
  ],
  ["New section", tool("new_section")],
  [
    "the person's own space, also while it holds nothing",
    field((made) => made.own_space, true),
    { space: { folders: [], items: [] } },
  ],
  [
    "no space of their own under a team",
    field((made) => made.own_space, undefined),
    supply,
  ],
  [
    "the groups' place, also when the person sees none",
    field((made) => made.grouped, true),
    { shell: { ...SHELL, groups: [] } },
  ],
  [
    "no New section in compact mode",
    field(toolIds, ["search", "alerts"]),
    { compact: true },
  ],
  ["the Resources group", entry("core:resources")],
  ...RESOURCE_SECTIONS.map(({ to, label }): Row => [
    label,
    entry(`resource:${to.split("/").at(-1) ?? ""}`),
  ]),
  ["Guides", entry("resource:guides")],
  ["a Guides section", entry("guides:start")],
  ["the first page of Guides", entry("core:guides")],
  ["the first page of the Metrics Book", entry("core:book")],
  ["a guide", entry("guide:help/start")],
  ["the Metrics Book's areas", entry("area:sales")],
  ["a business guide", entry("guide:book/margin")],
  ["the alerts bell", tool("alerts")],
  [
    "the bell's count",
    field(
      (made) => made.tools.find(({ id }) => id === "alerts")?.count,
      counts.alerts,
    ),
  ],
  [
    "the bell's count in compact mode",
    field(
      (made) => made.tools.find(({ id }) => id === "alerts")?.count,
      counts.alerts,
    ),
    { compact: true },
  ],
  ["Help for this page", tool("help"), { path: "/pages/products/stock" }],
  ["settings menu", panel("settings"), { path: "/settings" }],
  [
    "the settings menu at the side, in place of the entries",
    field((made) => made.panel?.replaces_entries, true),
    { path: "/settings" },
  ],
  [
    "the phone's menu in Settings, which keeps the entries",
    field((made) => made.panel?.replaces_entries, false),
    { path: "/settings", place: "menu" },
  ],
  ["metrics tree", panel("metrics"), { path: "/catalog/metrics" }],
  ["datasets tree", panel("datasets"), { path: "/catalog/datasets" }],
  ["terms tree", panel("terms"), { path: "/catalog/terms" }],
  [
    "dbt model folders",
    panel("models"),
    { path: "/catalog/lineage/dbt_model%3Ashop.orders" },
  ],
  [
    "data sources list",
    panel("data_sources"),
    { path: "/catalog/lineage/source%3Ashop" },
  ],
  ["reverse ETL list", panel("reverse_etl"), { path: "/catalog/reverse-etl" }],
  ["policy tag list", panel("policy_tags"), { path: "/catalog/policy-tags" }],
  ["reports tree", panel("reports"), { path: "/reports" }],
];

/**
 * What the core draws and the object does not carry. Nothing runs these: they
 * are the rest of the list, for whoever moves the drawing.
 */
export const DOCUMENTATION = {
  "inside the settings panel": [
    "Back to workspace",
    "settings picker on a phone",
  ],
  "outside every template": [
    "account button, settings link and theme",
    "a theme that was not saved",
    "sample data notice",
    "viewing as someone bar",
    "the phone's top bar: section, title, page buttons",
    "collapse button and resize handle",
    "names beside the compact icons",
  ],
} as const;

describe("the inventory of today's navigation", () => {
  it.each(INVENTORY)("carries %s", (_thing, as, from) => {
    const made = navObject(input({ counts, ...from }));
    if ("entry" in as)
      expect(
        flat(made.entries).filter((each) => each.id === as.entry),
      ).toHaveLength(1);
    else if ("tool" in as)
      expect(toolIds(made).filter((id) => id === as.tool)).toHaveLength(1);
    else if ("panel" in as) expect(made.panel?.id).toBe(as.panel);
    else expect(as.field(made)).toEqual(as.holds);
  });
});
