/**
 * The keys of a page's layout that do nothing yet, as packages/layouts/README.md
 * lists them. Each key is changed and three pages are drawn at three widths: a
 * listed key leaves them as they were, and every other key changes one of them.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { usageQuery } from "../../api/usage";
import { resourceCountQuery } from "../../questions/data";
import { pageQuery, type Page } from "../data";
import { viewsQuery } from "../views";
import { FILL_LAYOUT, STANDARD_LAYOUT } from "../test-layouts";
import { close, openAt, PAGE } from "../test-open";

type Definition = Page["layout_definition"];
type Arrangement = Definition["widths"]["desktop"];
type Row = Arrangement["top"][number];
type Part = Row["start"][number];

const GROUPS = ["start", "middle", "end"] as const;
const WIDTHS = [1280, 768, 375];

const TWO_COLUMNS: Arrangement["body"]["columns"] = [
  { name: "main", span: 4, sticky: false, class: [] },
  { name: "side", span: 2, sticky: false, class: [] },
];
/** The standard layout with a second column, main first where they stack. */
const COLUMNS: Definition = structuredClone(STANDARD_LAYOUT);
for (const [width, arrangement] of Object.entries(COLUMNS.widths)) {
  arrangement.body.columns = TWO_COLUMNS;
  arrangement.body.stack = width === "desktop" ? [] : ["main", "side"];
}

const STANDARD: Page = {
  ...PAGE,
  family: {
    title: "Profit",
    tabs: [
      { path: PAGE.path, tab: "Overview" },
      { path: `${PAGE.path}/by-market`, tab: "By market" },
    ],
  },
  data_freshness: {
    complete: true,
    transformed_at: "2026-11-24T10:00:00Z",
    inputs: [
      {
        node_id: "dlt_source:shopify.orders",
        label: "Shopify orders",
        loaded_at: "2026-11-24T10:00:00Z",
        source_updated_at: "2026-11-24T09:30:00Z",
        behind: false,
      },
    ],
  },
  exports: ["pdf"],
  sections: [{ title: "Trend", blocks: [{ prose: { text: "One" } }] }],
};
const SCENES: [string, Page][] = [
  ["standard", STANDARD],
  [
    "entity",
    {
      ...STANDARD,
      parameter: {
        name: "partner",
        dimension: "partners.partner",
        value: "acme",
      },
    },
  ],
  [
    "columns",
    {
      ...STANDARD,
      layout: "side",
      layout_definition: COLUMNS,
      sections: [
        {
          title: "Trend",
          blocks: [
            {
              kpi_tiles: {
                metrics: [{ metric: "net_sales", dataset: "shop" }],
              },
            },
          ],
        },
        { title: "Summary", in: "side", blocks: [{ prose: { text: "Two" } }] },
      ],
    },
  ],
  [
    "fill",
    {
      ...STANDARD,
      layout: "fill",
      layout_definition: FILL_LAYOUT,
      sections: [{ blocks: [{ prose: { text: "The app" } }] }],
    },
  ],
];

const USAGE = {
  people_30d: 3,
  agents_30d: 0,
  reads_30d: 9,
  rank: 1,
  of: 4,
  weeks: [],
  doors: { web: 9, mcp: 0, api: 0, report: 0, sync: 0 },
  teams: [],
  last_read_day: "2026-11-23",
  unused_days: null,
  history_since: "2026-10-01",
  computed_through: "2026-11-23T10:00:00.000Z",
  how_counted: "Counted.",
};

const everywhere =
  (change: (arrangement: Arrangement) => void) => (definition: Definition) => {
    Object.values(definition.widths).forEach(change);
  };
const rows = (change: (row: Row) => void) =>
  everywhere(({ top }) => {
    top.forEach(change);
  });
/** The part taken out of its row into a new last one. */
const move = (part: Part) =>
  everywhere(({ top }) => {
    let held = false;
    for (const row of top)
      for (const group of GROUPS) {
        const at = row[group].indexOf(part);
        if (at === -1) continue;
        row[group].splice(at, 1);
        held = true;
      }
    if (held)
      top.push({
        row: "moved",
        sticky: false,
        scroll: "wrap",
        class: [],
        start: [part],
        middle: [],
        end: [],
      });
  });
const settings = (change: (options: Arrangement["settings"]) => void) =>
  everywhere((arrangement) => {
    change(arrangement.settings);
  });
/** A part's class, which every part takes. */
const classed = (part: keyof Arrangement["settings"]) =>
  settings((options) => {
    options[part].class = ["other"];
  });
/** One change of every key; `top.<part>` is the row the part stands in. */
const CHANGES: Record<string, (definition: Definition) => void> = {
  tablet: ({ widths }) => {
    widths.tablet = structuredClone(
      widths.tablet.body.scroll === "page" ? FILL_LAYOUT : STANDARD_LAYOUT,
    ).widths.tablet;
  },
  phone: ({ widths }) => {
    widths.phone = structuredClone(
      widths.phone.body.scroll === "page" ? FILL_LAYOUT : STANDARD_LAYOUT,
    ).widths.phone;
  },
  top_bar: everywhere((arrangement) => {
    arrangement.top_bar =
      arrangement.top_bar.length === 0 ? ["actions.save"] : [];
  }),
  below: everywhere((arrangement) => {
    arrangement.below = arrangement.below.length === 0 ? ["questions"] : [];
  }),
  "body.scroll": everywhere(({ body }) => {
    body.scroll = body.scroll === "page" ? "block" : "page";
  }),
  "body.top_band": everywhere(({ body }) => {
    body.top_band = body.top_band === "12rem" ? null : "12rem";
  }),
  "body.columns": everywhere(({ body }) => {
    body.columns = body.columns.length === 0 ? TWO_COLUMNS : [];
  }),
  "body.stack": everywhere(({ body }) => {
    body.stack = [...body.stack].reverse();
  }),
  "body.tiles": everywhere(({ body }) => {
    body.tiles = { per_row: 3 };
  }),
  "top.row": rows((row) => {
    row.row = `${row.row}-other`;
  }),
  "top.sticky": rows((row) => {
    row.sticky = !row.sticky;
  }),
  "top.scroll": rows((row) => {
    row.scroll = row.scroll === "wrap" ? "sideways" : "wrap";
  }),
  "top.class": rows((row) => {
    row.class = [...row.class, "other"];
  }),
  "top.groups": rows((row) => {
    row.middle = [...row.start, ...row.middle, ...row.end].reverse();
    row.start = [];
    row.end = [];
  }),
  "top.title": move("title"),
  "top.tabs": move("tabs"),
  "top.filters": move("filters"),
  "top.views": move("views"),
  "top.freshness": move("freshness"),
  "top.actions": move("actions"),
  "settings.title.size": settings(({ title }) => {
    title.size = title.size === "title" ? "heading" : "title";
  }),
  "settings.title.subtitle": settings(({ title }) => {
    title.subtitle = title.subtitle === "hint" ? "line" : "hint";
  }),
  "settings.title.crumb": settings(({ title }) => {
    title.crumb = title.crumb === "above" ? "inline" : "above";
  }),
  "settings.title.facts": settings(({ title }) => {
    title.facts = title.facts === "line" ? "inline" : "line";
  }),
  "settings.filters.period_first": settings(({ filters }) => {
    filters.period_first = !filters.period_first;
  }),
  "settings.filters.name_when_stuck": settings(({ filters }) => {
    filters.name_when_stuck = !filters.name_when_stuck;
  }),
  "settings.freshness.size": settings(({ freshness }) => {
    freshness.size = freshness.size === "chip" ? "icon" : "chip";
  }),
  "settings.actions.labels": settings(({ actions }) => {
    actions.labels = actions.labels === "words" ? "icons" : "words";
  }),
  "settings.actions.counts": settings(({ actions }) => {
    actions.counts = actions.counts === "shown" ? "hidden" : "shown";
  }),
  "settings.title.class": classed("title"),
  "settings.tabs.class": classed("tabs"),
  "settings.filters.class": classed("filters"),
  "settings.views.class": classed("views"),
  "settings.freshness.class": classed("freshness"),
  "settings.actions.class": classed("actions"),
  "settings.questions.class": classed("questions"),
  "settings.sections.class": classed("sections"),
};

/** Whether a query on the window's width holds, in either way it is written. */
function holds(query: string, width: number): boolean {
  const bounds = [
    ...query.matchAll(
      /(min-width:|max-width:|width\s*(?:<=|>=|<|>))\s*([\d.]+)(px|rem|em)/gu,
    ),
  ];
  return (
    bounds.length > 0 &&
    bounds.every(([, test = "", value, unit]) => {
      const edge = Number(value) * (unit === "px" ? 1 : 16);
      const way = test.replaceAll(" ", "");
      if (way === "min-width:" || way === "width>=") return width >= edge;
      if (way === "max-width:" || way === "width<=") return width <= edge;
      return way === "width<" ? width < edge : width > edge;
    })
  );
}

const read = (path: string) =>
  readFileSync(join(import.meta.dirname, "../../../../..", path), "utf8");
const LISTED = [
  ...(
    read("packages/layouts/README.md")
      .split("## What does nothing yet")[1]
      ?.split("\n## ")[0] ?? ""
  ).matchAll(/^- `([^`]+)`/gmu),
].map(([, key]) => key);

async function draw(page: Page, width: number): Promise<string> {
  localStorage.clear();
  vi.stubGlobal("innerWidth", width);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: holds(query, width),
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, structuredClone(page));
    // A saved view, so the views part draws a box.
    client.setQueryData(viewsQuery(PAGE.path).queryKey, {
      views: [
        {
          id: "1",
          name: "Last month",
          page_path: PAGE.path,
          search_params: { period: "last_month" },
          created_at: "2026-11-20T10:00:00Z",
        },
      ],
    });
    // The buttons' counts, which a layout may hide.
    client.setQueryData(usageQuery("page", PAGE.path).queryKey, USAGE);
    client.setQueryData(resourceCountQuery("page", PAGE.path).queryKey, {
      open: 2,
      answered: 0,
      verified: 0,
    });
  });
  // React numbers its ids by the order it mounts in, not by what it draws.
  const drawn = document.body.innerHTML.replace(/_r_\w+?_|«r\w+?»/gu, "id");
  close();
  return drawn;
}

const before = new Map<string, Promise<string>>();
async function changes(key: string): Promise<boolean> {
  for (const width of WIDTHS)
    for (const [name, page] of SCENES) {
      const scene = `${name} ${String(width)}`;
      const drawn = before.get(scene) ?? draw(page, width);
      before.set(scene, drawn);
      const layout_definition = structuredClone(page.layout_definition);
      CHANGES[key]?.(layout_definition);
      const was = await drawn;
      if ((await draw({ ...page, layout_definition }, width)) !== was)
        return true;
    }
  return false;
}

it("draws one page the same way twice, with what a key could change", async () => {
  for (const width of WIDTHS)
    for (const [, page] of SCENES)
      expect(await draw(page, width)).toBe(await draw(page, width));
  const drawn = await draw(STANDARD, 1280);
  for (const each of ["u-chip", "data-questions-chip", "Read by 3 people"])
    expect(drawn).toContain(each);
});

it("changes every key a layout has", () => {
  const { desktop } = STANDARD_LAYOUT.widths;
  const placed = [STANDARD_LAYOUT, FILL_LAYOUT].flatMap(({ widths }) =>
    Object.values(widths).flatMap(({ top }) =>
      top.flatMap((row) => GROUPS.flatMap((group) => row[group])),
    ),
  );
  const keys = new Set([
    "tablet",
    "phone",
    "below",
    "top_bar",
    "top.groups",
    ...Object.keys(desktop.body).map((key) => `body.${key}`),
    ...Object.keys(desktop.top[0] ?? {})
      .filter((key) => !GROUPS.some((group) => group === key))
      .map((key) => `top.${key}`),
    ...placed.map((part) => `top.${part}`),
    ...Object.entries(desktop.settings).flatMap(([part, options]) =>
      Object.keys(options).map((option) => `settings.${part}.${option}`),
    ),
  ]);
  expect(Object.keys(desktop)).toEqual([
    "top",
    "body",
    "below",
    "top_bar",
    "settings",
  ]);
  expect(Object.keys(CHANGES).sort()).toEqual([...keys].sort());
  expect(Object.keys(CHANGES)).toEqual(expect.arrayContaining(LISTED));
});

it.each(Object.keys(CHANGES))(
  "changes what a page draws with %s, unless the README lists it",
  async (key) => {
    expect(await changes(key)).toBe(!LISTED.includes(key));
  },
);

it.each(["apps/cli/src/metrics_book/layouts.py", "apps/api/src/rest/pages.ts"])(
  "has %s name the same keys as the README",
  (path) => {
    const text = read(path).replace(/\n\s*(\*\s)?/gu, " ");
    const named = /do nothing yet: (.+?)\.(?= |"|$)/u.exec(text)?.[1];
    // With nothing listed, neither text names a key.
    expect(named?.split(/, | and /u) ?? []).toEqual(LISTED);
  },
);
