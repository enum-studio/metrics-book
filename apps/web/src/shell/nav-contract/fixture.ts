import type { Shell, ShellPage } from "../../pages/data";
import { parseBrand } from "../brand";
import type { NavInput } from "./nav-object";
import type { NavEntry } from "./types";

/* One made-up project that has everything the navigation can draw. */

export const page = (
  path: string,
  title: string,
  more: Partial<ShellPage> = {},
): ShellPage => ({
  path,
  title,
  kind: "dashboard",
  icon: null,
  badge: null,
  subpages: [],
  ...more,
});

export const BRAND = parseBrand({
  name: "Example Shop",
  locale: "en-GB",
  currency: "EUR",
  week_starts: "monday",
  modes: ["light", "dark"],
  default_mode: "system",
  density: "compact",
  paths: {
    logo: "/brand/logo.svg",
    mark: "/brand/mark.svg",
    logo_dark: "/brand/logo-dark.svg",
    mark_dark: "/brand/mark-dark.svg",
  },
  components: {
    rail: { style: "light" },
    page: { inset: "normal" },
    kpi_tiles: { layout: "joined" },
    segmented: { style: "joined" },
    section_titles: { numbered: false },
  },
});

export const SHELL: Shell = {
  days: { today: "2026-11-24", through: "2026-11-23" },
  csv: true,
  exports: [],
  filters: [],
  guide_jobs: [],
  team_names: { supply: "Supply chain" },
  ui: { enabled: true, links: {}, sections: { off: [] } },
  groups: [
    {
      name: "Supply",
      teams: ["supply"],
      pages: [
        page("products/stock", "Stock", {
          icon: "boxes",
          subpages: [
            { path: "products/stock/late", title: "Late stock", tab: "Late" },
          ],
        }),
        page("products/[product]", "Product", {
          subpages: [
            {
              path: "products/[product]/sales",
              title: "Product sales",
              tab: "Sales",
            },
          ],
        }),
        {
          app: "purchasing",
          screen: "orders",
          label: "Purchase orders",
          icon: "clipboard-list",
          path: "/orders",
        },
      ],
    },
    { name: "Everyone", pages: [page("goals", "Goals", { app: "goals" })] },
    {
      name: "Metrics Book",
      book: true,
      pages: [
        page("book/start", "Start here", { kind: "guide" }),
        page("book/margin", "Margin", { kind: "guide" }),
      ],
    },
  ],
  guides: (["start", "book"] as const).map((key) => ({
    key,
    title: key === "start" ? "Get started" : "Metrics Book",
    pages: [
      {
        core: true,
        path: `help/${key}`,
        reading_minutes: null,
        screens: key === "start" ? ["/pages/products/*"] : [],
        subtitle: "",
        title: `About ${key}`,
      },
    ],
  })),
};

const ORDERS = { name: "Orders", icon: "package" };
const SUPPLIERS = { name: "Suppliers" };
const [SUPPLY, ...OTHERS] = SHELL.groups;
/** The same project with folders in Supply, and a folder of the same name in another group. */
export const FOLDERED: Shell = {
  ...SHELL,
  groups: [
    {
      name: "Supply",
      teams: ["supply"],
      pages: [
        page("front", "Front"),
        page("orders/late", "Late orders", { folder: ORDERS }),
        page("orders/new", "New orders", {
          folder: ORDERS,
          subpages: [
            { path: "orders/new/today", title: "New today", tab: "Today" },
          ],
        }),
        ...(SUPPLY?.pages ?? []).map((entry) => ({
          ...entry,
          folder: SUPPLIERS,
        })),
      ],
    },
    {
      name: "Shops",
      pages: [page("shops/orders", "Shop orders", { folder: ORDERS })],
    },
    ...OTHERS,
  ],
};

export const SPACE: NonNullable<NavInput["space"]> = {
  folders: [
    { id: "f1", name: "Mine", parent_id: null, position: 0 },
    { id: "f2", name: "Older", parent_id: "f1", position: 0 },
    { id: "f3", name: "Later", parent_id: null, position: 1 },
  ],
  items: [
    ["page", "products/stock", "Stock", "f1", "/pages/products/stock"],
    ["report", "weekly", "Weekly", "f1", "https://example.com/weekly"],
    ["block", "b1", "A number", null, null],
  ].map(([kind, target, label, folder_id, href], position) => ({
    kind,
    target,
    label,
    folder_id,
    href,
    position,
    created_at: "2026-01-01T00:00:00Z",
  })),
} as unknown as NonNullable<NavInput["space"]>;

export const count = (value: number, says: string) => ({
  value,
  short: String(value),
  full: String(value),
  says,
});

export const input = (more: Partial<NavInput> = {}): NavInput => ({
  shell: SHELL,
  brand: BRAND,
  person: "person",
  viewing: false,
  team: "",
  open: {},
  path: "/",
  compact: false,
  place: "side",
  space: SPACE,
  bookAreas: [{ name: "sales", label: "Sales" }],
  ...more,
});

export const flat = (entries: readonly NavEntry[]): NavEntry[] =>
  entries.flatMap((entry) => [entry, ...flat(entry.entries ?? [])]);
