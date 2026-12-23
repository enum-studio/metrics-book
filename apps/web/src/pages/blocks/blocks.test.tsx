import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../api/client";
import { metricQuery as readingMetricQuery } from "../../catalog/metric/queries";
import { treeQuery } from "../../api/catalog";
import { meQuery } from "../../shell/theme";
import { brandQuery, type Brand } from "../../shell/brand";
import { pageQuery, type Page } from "../data";
import { pageFilters, trendRanges } from "../filters";
import {
  close,
  openAt,
  PAGE,
  seedRead,
  SHELL,
  TODAY,
  csvWritten,
} from "../test-open";
import {
  annotationsQuery,
  noticeQuery,
  tileQuery,
  trendQuery,
  type Annotation,
} from "./data";
import { breakdownRead } from "./breakdown/data";
import { publishHover } from "../../charts/hover-sync";
import { markersOn, trendNotesQuery } from "./trend";
import { periodText } from "../print-mode";
import { verdict } from "../../charts/change";
import { changeHint, compactValue } from "./kpi-tiles";
import { againstWords, statusChange } from "../../shell/status-chip";
import { metricRef } from "./types";

vi.mock("../../charts/line", () => ({
  LineView: (props: {
    categories: string[];
    lines: { name: string; previous?: boolean }[];
    markers?: unknown[];
    sparkline?: boolean;
    dateGrain?: "day" | "week" | "month";
    comparisonLabel?: string;
    better?: string | null;
    zoom?: boolean;
    scope?: { grain: string; range: { start: string; end: string } };
    toDate?: { words: string };
  }) => (
    <div
      data-line
      data-date-grain={props.dateGrain}
      data-comparison-label={props.comparisonLabel}
      data-better={props.better ?? undefined}
      data-zoom={props.zoom === true ? "yes" : "no"}
      data-scope={
        props.scope === undefined ? undefined : JSON.stringify(props.scope)
      }
      data-sparkline={props.sparkline === true ? "yes" : "no"}
      data-lines={props.lines
        .map((line) => `${line.name}${line.previous === true ? "*" : ""}`)
        .join("|")}
      data-points={String(props.categories.length)}
      data-to-date={props.toDate?.words}
      data-markers={JSON.stringify(props.markers ?? [])}
    />
  ),
}));

vi.mock("../../api/client", async (importOriginal) => {
  type ClientModule = typeof import("../../api/client");
  const original = await importOriginal<ClientModule>();
  return {
    ...original,
    api: original.createApi({
      baseUrl: "http://api.test",
      fetch: (request) => fetch(request),
    }),
  };
});

afterEach(close);

const SALES = { metric: "net_sales", dataset: "shop" };
const ORDERS = { metric: "orders", dataset: "shop" };
/**
 * A day whose numbers are all in, so a tile's change is of the number it shows.
 * What a running day does has a test of its own.
 */
const OVER = { today: TODAY, through: TODAY };
const FILTERS = pageFilters(
  SHELL.filters,
  {},
  { ...OVER, weekStarts: "monday" },
);

/** The page at /pages/sales/overview holding these blocks, and what the test seeds into the query cache. */
const show = (
  blocks: Page["sections"][number]["blocks"],
  seed: (client: QueryClient) => void,
  parameter: Page["parameter"] = null,
  days: Page["days"] = OVER,
) =>
  openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      days,
      parameter,
      sections: [{ blocks }],
    });
    seed(client);
  });

const reject = (client: QueryClient, key: readonly unknown[], error: Error) => {
  void client
    .query({
      queryKey: key,
      queryFn: () => Promise.reject(error),
      retry: false,
    })
    .catch(() => undefined);
};

const block = (name: string) => {
  const found = document.querySelector(`[data-block=${name}]`);
  if (found === null) throw new Error(`no ${name} block`);
  return found;
};

const TILE = {
  data: {
    current: { value: 1200, columns: [], rows: [["1200"]] },
    comparison: null,
    spark: null,
  },
  label: "Net sales",
  format: "#,##0",
  direction: "higher" as const,
  value: 1200,
  comparison: 1000,
  spark: [
    { date: "2026-11-01", value: 1 },
    { date: "2026-11-02", value: 2 },
  ],
};

it("colours a change by the metric's direction tag, and gives a metric with none no verdict", () => {
  expect(verdict(5, "higher")).toBe("better");
  expect(verdict(5, "lower")).toBe("worse");
  expect(verdict(-5, "lower")).toBe("better");
  expect(verdict(5, null)).toBeNull();
  expect(verdict(0, "higher")).toBe("flat");
});

it("reads each tile of an opted-in block from its own part of the page read, in declared order", async () => {
  const metrics = [SALES, ORDERS];
  await show([{ kpi_tiles: { metrics, query_together: true } }], (client) => {
    const part = seedRead(client);
    client.setQueryData(
      tileQuery(SALES, FILTERS, null, false, undefined, part("0.0", "tile:0"))
        .queryKey,
      { ...TILE, label: "Sales from the read", value: 10 },
    );
    client.setQueryData(
      tileQuery(ORDERS, FILTERS, null, false, undefined, part("0.0", "tile:1"))
        .queryKey,
      { ...TILE, label: "Orders from the read", value: 11 },
    );
  });
  const tiles = [...block("kpi_tiles").querySelectorAll("[data-kpi-tile]")];
  expect(tiles.map((tile) => tile.querySelector("p")?.textContent)).toEqual([
    "Sales from the read",
    "Orders from the read",
  ]);
});

it("shows a tile's value, its absolute and percent change with a verdict, and a sparkline when asked", async () => {
  await show(
    [{ kpi_tiles: { metrics: [SALES], sparkline: true } }],
    (client) => {
      client.setQueryData(tileQuery(SALES, FILTERS, null, true).queryKey, TILE);
    },
  );
  const tile = block("kpi_tiles");
  expect(tile.querySelector("[data-kpi-value]")?.textContent).toBe("1,200");
  const change = tile.querySelector("[data-kpi-change]");
  expect(change?.textContent).toBe("↑ 200 (20.0%) better");
  expect(change?.getAttribute("data-verdict")).toBe("better");
  expect(
    tile.querySelector("[data-line]")?.getAttribute("data-sparkline"),
  ).toBe("yes");
});

it("shows the number with today so far and compares its complete days, saying to which", async () => {
  const running = { today: TODAY, through: "2026-11-23" };
  const filters = pageFilters(
    SHELL.filters,
    {},
    { ...running, weekStarts: "monday" },
  );
  await show(
    [{ kpi_tiles: { metrics: [SALES] } }],
    (client) => {
      client.setQueryData(tileQuery(SALES, filters, null, false).queryKey, {
        ...TILE,
        whole: 1100,
      });
    },
    null,
    running,
  );
  const tile = block("kpi_tiles");
  expect(tile.querySelector("[data-kpi-value]")?.textContent).toBe("1,200");
  expect(tile.querySelector("[data-kpi-change]")?.textContent).toBe(
    "↑ 100 (10.0%) to 23 Nov better",
  );
  expect(tile.querySelector("[data-kpi-hint]")?.textContent).toBe(
    "Up 100 on 1,000 in the previous period, to 23 Nov.",
  );
});

it("shows a conditional format's label as a chip in its section's kit status", async () => {
  await show([{ kpi_tiles: { metrics: [SALES] } }], (client) => {
    client.setQueryData(tileQuery(SALES, FILTERS, null, false).queryKey, {
      ...TILE,
      format:
        '[>=2000][status:worse]"At risk";[>=1000][status:warning]"Watch";[status:better]"Healthy"',
    });
  });
  const value = block("kpi_tiles").querySelector("[data-kpi-value]");
  expect(value?.textContent).toBe("Watch");
  const chip = value?.querySelector("[data-status]");
  expect(chip?.getAttribute("data-status")).toBe("warning");
  expect(chip?.className).toBe("mb-status");
  // Words alone: the kit draws them one step below the value.
  expect(chip?.hasAttribute("data-figure")).toBe(false);
  // The headline look the kit draws: a dot and the word, not a large chip.
  expect(value?.getAttribute("data-headline")).toBe("dot");
});

it("keeps the coloured change line of a tile without a status", async () => {
  await show([{ kpi_tiles: { metrics: [SALES] } }], (client) => {
    client.setQueryData(tileQuery(SALES, FILTERS, null, false).queryKey, TILE);
  });
  const tile = block("kpi_tiles");
  expect(
    tile.querySelector("[data-kpi-value]")?.hasAttribute("data-headline"),
  ).toBe(false);
  expect(tile.querySelector("[data-kpi-status-change]")).toBeNull();
  expect(
    tile.querySelector("[data-kpi-change]")?.getAttribute("data-outcome"),
  ).toBe("better");
});

it("writes a labelled tile's change as muted words of its level, with no arrow or colour", async () => {
  const format =
    '[>=2][status:worse]"At risk";[>=1][status:warning]"Watch";[status:better]"Healthy"';
  await show([{ kpi_tiles: { metrics: [SALES] } }], (client) => {
    client.setQueryData(tileQuery(SALES, FILTERS, null, false).queryKey, {
      ...TILE,
      data: { ...TILE.data, current: { value: 1, columns: [], rows: [["1"]] } },
      format,
      value: 1,
      comparison: 0,
      spark: [],
    });
  });
  const tile = block("kpi_tiles");
  expect(tile.querySelector("[data-kpi-value]")?.textContent).toBe("Watch");
  // Healthy to Watch: the value rose, which its direction calls better, but
  // its status got worse. The line says the level, and the chip the colour.
  const change = tile.querySelector("[data-kpi-change]");
  expect(change?.textContent).toBe(
    `1 level worse than ${againstWords(FILTERS.compare)}`,
  );
  expect(change?.hasAttribute("data-kpi-status-change")).toBe(true);
  expect(change?.hasAttribute("data-outcome")).toBe(false);
  expect(change?.className).toBe("mb-change");
  expect(
    changeHint({
      value: 3,
      comparison: 0,
      compare: "prior_period",
      format,
      brand: BRAND,
    }),
  ).toBe("Up 3 on Healthy in the previous period.");
});

const NUMERIC = "[<0][status:worse]0.0%;[status:better]0.0%";

const numericTile = (over: object) => ({
  ...TILE,
  data: { ...TILE.data, current: { value: 1, columns: [], rows: [["1"]] } },
  format: NUMERIC,
  spark: [],
  ...over,
});

it("keeps a numeric status's figure and adds the words, muted", async () => {
  await show([{ kpi_tiles: { metrics: [SALES] } }], (client) => {
    client.setQueryData(
      tileQuery(SALES, FILTERS, null, false).queryKey,
      numericTile({ value: -0.01, comparison: 0.04 }),
    );
  });
  const tile = block("kpi_tiles");
  const value = tile.querySelector("[data-kpi-value]");
  expect(value?.textContent).toBe("-1.0%");
  // The figure keeps the headline's size: only a words-only status steps down.
  expect(
    value?.querySelector("[data-status]")?.hasAttribute("data-figure"),
  ).toBe(true);
  const change = tile.querySelector("[data-kpi-change]");
  expect(change?.textContent).toBe(
    `↓ 5.0% · 2 levels worse than ${againstWords(FILTERS.compare)}`,
  );
  // Two parts: the figure stays whole and the words after it wrap.
  expect(
    [...(change?.querySelectorAll(":scope > span") ?? [])].map(
      (part) => part.textContent,
    ),
  ).toEqual(["↓ 5.0%", `2 levels worse than ${againstWords(FILTERS.compare)}`]);
  expect(change?.hasAttribute("data-kpi-status-change")).toBe(true);
  expect(change?.hasAttribute("data-outcome")).toBe(false);
  expect(change?.hasAttribute("data-verdict")).toBe(false);
});

it("shows no arrow before a status's figure when its change rounds to 0.0%", async () => {
  await show([{ kpi_tiles: { metrics: [SALES] } }], (client) => {
    client.setQueryData(
      tileQuery(SALES, FILTERS, null, false).queryKey,
      numericTile({ value: 0.040004, comparison: 0.04 }),
    );
  });
  const change = block("kpi_tiles").querySelector("[data-kpi-change]");
  expect(change?.textContent).toBe(
    `0.0% · Same level as ${againstWords(FILTERS.compare)}`,
  );
});

it("drops the change line and keeps the dot when nothing is compared", async () => {
  await show([{ kpi_tiles: { metrics: [SALES] } }], (client) => {
    client.setQueryData(
      tileQuery(SALES, FILTERS, null, false).queryKey,
      numericTile({ value: -0.01, comparison: null }),
    );
  });
  const tile = block("kpi_tiles");
  expect(tile.querySelector("[data-kpi-change]")).toBeNull();
  expect(
    tile.querySelector("[data-kpi-value] [data-status]")?.textContent,
  ).toBe("-1.0%");
});

it("drops the change line and keeps the dot when the comparison has no status", async () => {
  await show([{ kpi_tiles: { metrics: [SALES] } }], (client) => {
    client.setQueryData(tileQuery(SALES, FILTERS, null, false).queryKey, {
      ...TILE,
      format: '[>=2][status:worse]"At risk";"Fine"',
      value: 2,
      comparison: 1,
      spark: [],
    });
  });
  const tile = block("kpi_tiles");
  expect(tile.querySelector("[data-kpi-change]")).toBeNull();
  expect(
    tile.querySelector("[data-kpi-value] [data-status]")?.textContent,
  ).toBe("At risk");
});

it("draws the tiles with the kit's markup, the change a pill in a dashboard's grid", async () => {
  await show([{ kpi_tiles: { metrics: [SALES] } }], (client) => {
    client.setQueryData(tileQuery(SALES, FILTERS, null, false).queryKey, TILE);
  });
  const row = block("kpi_tiles").querySelector(".mb-kpi-row");
  expect(row?.getAttribute("data-layout")).toBe("joined");
  const tile = row?.querySelector(":scope > .mb-kpi[data-kpi-tile]");
  expect(tile?.querySelector("a[data-kpi-link]")).not.toBeNull();
  expect(tile?.querySelector("[data-kpi-label]")?.className).toBe(
    "mb-kpi-label",
  );
  expect(tile?.querySelector("[data-kpi-value]")?.className).toBe(
    "mb-kpi-value",
  );
  const change = tile?.querySelector("[data-kpi-change]");
  expect(change?.className).toBe("mb-change pill");
  expect(change?.getAttribute("data-outcome")).toBe("better");
  // Its two parts each stay on one line (tiles.css): a narrow tile wraps
  // between them, never inside one.
  expect(
    [
      ...(change?.querySelectorAll(":scope > span:not([data-kpi-verdict])") ??
        []),
    ].map((part) => part.textContent),
  ).toEqual(["↑ 200", "(20.0%)"]);
});

it("draws a guide's tile change without the pill", async () => {
  await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      kind: "guide",
      sections: [{ blocks: [{ kpi_tiles: { metrics: [SALES] } }] }],
    });
    client.setQueryData(tileQuery(SALES, FILTERS, null, false).queryKey, TILE);
  });
  const change = block("kpi_tiles").querySelector("[data-kpi-change]");
  expect(change?.className).toBe("mb-change");
  expect(change?.getAttribute("data-outcome")).toBe("better");
});

it("reads an inline change as the arrow, the signed share and what it is against", async () => {
  await show([{ kpi_tiles: { metrics: [SALES] } }], (client) => {
    const brand = client.getQueryData<Brand>(brandQuery.queryKey);
    if (brand === undefined) throw new Error("No brand");
    client.setQueryData(brandQuery.queryKey, {
      ...brand,
      components: {
        ...brand.components,
        kpi_tiles: { layout: "cards", change: "inline", label: "dotted" },
      },
    });
    client.setQueryData(tileQuery(SALES, FILTERS, null, false).queryKey, TILE);
  });
  const change = block("kpi_tiles").querySelector("[data-kpi-change]");
  expect(change?.hasAttribute("data-kpi-inline")).toBe(true);
  expect(change?.textContent).toBe("↑ +20.0% vs prior period better");
  expect(change?.querySelector("[data-kpi-against]")?.className).toContain(
    "text-ink-muted",
  );
  // The inline change is the kit's change without its pill.
  expect(change?.className).toBe("mb-change");
  expect(change?.getAttribute("data-outcome")).toBe("better");
});

it.each([
  [1000276, 1000000, "276"],
  [999724, 1000000, "276"],
])(
  "shows a change that rounds to 0.0%% as neutral, with its amount and no arrow or tone (%s against %s)",
  async (value, comparison, amount) => {
    await show([{ kpi_tiles: { metrics: [SALES] } }], (client) => {
      client.setQueryData(tileQuery(SALES, FILTERS, null, false).queryKey, {
        ...TILE,
        value,
        comparison,
      });
    });
    const change = block("kpi_tiles").querySelector("[data-kpi-change]");
    expect(change?.textContent).toBe(`${amount} (0.0%)`);
    expect(change?.getAttribute("data-verdict")).toBe("flat");
    expect(change?.hasAttribute("data-outcome")).toBe(false);
  },
);

it.each([
  ["[$€]#,##0.00", 0.0049, "€0.00", "flat"],
  ["[$€]#,##0.00", -0.0049, "€0.00", "flat"],
  ["[$€]#,##0.00", 0.0051, "↑ €0.01 better", "better"],
  ["[$€]#,##0.00", -0.0051, "↓ €0.01 worse", "worse"],
  ["#,##0", 0.49, "0", "flat"],
  ["#,##0", -0.49, "0", "flat"],
  ["#,##0", 0.51, "↑ 1 better", "better"],
  ["#,##0", -0.51, "↓ 1 worse", "worse"],
])(
  "shows an amount that rounds to zero as neutral when the comparison is 0 (%s, %s)",
  async (format, value, text, said) => {
    await show([{ kpi_tiles: { metrics: [SALES] } }], (client) => {
      client.setQueryData(tileQuery(SALES, FILTERS, null, false).queryKey, {
        ...TILE,
        format,
        value,
        comparison: 0,
      });
    });
    const change = block("kpi_tiles").querySelector("[data-kpi-change]");
    expect(change?.textContent).toBe(text);
    expect(change?.getAttribute("data-verdict")).toBe(said);
    expect(change?.hasAttribute("data-outcome")).toBe(said !== "flat");
  },
);

it.each([
  [0.0049, "Level with €0.00 in the previous period."],
  [-0.0049, "Level with €0.00 in the previous period."],
  [0.0051, "Up €0.01 on €0.00 in the previous period."],
  [-0.0051, "Down €0.01 on €0.00 in the previous period."],
])("words a change from 0 by its amount: %s is %s", (value, sentence) => {
  expect(
    changeHint({
      value,
      comparison: 0,
      compare: "prior_period",
      format: "[$€]#,##0.00",
      brand: BRAND,
    }),
  ).toBe(sentence);
});

it("says Level with only when the percent rounds to zero too, and otherwise writes the percent", () => {
  const hint = (value: number, comparison: number, format: string) =>
    changeHint({
      value,
      comparison,
      compare: "prior_period",
      format,
      brand: BRAND,
    });
  // The amount shows as 0.0% but the change is 2.0% of the base.
  expect(hint(0.0102, 0.01, "0.0%")).toBe(
    "Up 2.0% on 1.0% in the previous period.",
  );
  expect(hint(0.0098, 0.01, "0.0%")).toBe(
    "Down 2.0% on 1.0% in the previous period.",
  );
  // The percent rounds to zero: level, whatever the amount.
  expect(hint(1000276, 1000000, "#,##0")).toBe(
    "Level with 1,000,000 in the previous period.",
  );
});

it.each([
  [0.0049, "0.00"],
  [-0.0049, "0.00"],
  [0.0051, "\u2191 0.01"],
  [-0.0051, "\u2193 0.01"],
])(
  "draws no arrow on a status change from 0 whose amount rounds to zero (%s)",
  (value, figure) => {
    expect(
      statusChange(
        value,
        0,
        "[<0][status:worse]#,##0.00;[status:better]#,##0.00",
        "prior_period",
        BRAND,
      )?.figure,
    ).toBe(figure);
  },
);

it("keeps the arrow and tone for a change just over half a tenth of a percent", async () => {
  await show([{ kpi_tiles: { metrics: [SALES] } }], (client) => {
    client.setQueryData(tileQuery(SALES, FILTERS, null, false).queryKey, {
      ...TILE,
      value: 1000510,
      comparison: 1000000,
    });
  });
  const change = block("kpi_tiles").querySelector("[data-kpi-change]");
  expect(change?.textContent).toBe("↑ 510 (0.1%) better");
  expect(change?.getAttribute("data-outcome")).toBe("better");
});

it.each([
  [
    "+#,##0",
    800,
    1000,
    "↓ 200 (20.0%) worse",
    -5,
    "↓ -5 vs prior period worse",
  ],
  [
    "+0.0%",
    0.8,
    1,
    "↓ 20.0% (20.0%) worse",
    -0.05,
    "↓ -5.0 pp vs prior period worse",
  ],
])(
  "writes a tile's change with one sign when its format %s writes its own",
  async (format, value, comparison, pill, fromZero, inline) => {
    await show([{ kpi_tiles: { metrics: [SALES] } }], (client) => {
      client.setQueryData(tileQuery(SALES, FILTERS, null, false).queryKey, {
        ...TILE,
        format,
        value,
        comparison,
        spark: [],
      });
    });
    expect(
      block("kpi_tiles").querySelector("[data-kpi-change]")?.textContent,
    ).toBe(pill);
    close();
    // With nothing to compare a share against, the inline change is the
    // difference itself, signed once.
    await show([{ kpi_tiles: { metrics: [SALES] } }], (client) => {
      const brand = client.getQueryData<Brand>(brandQuery.queryKey);
      if (brand === undefined) throw new Error("No brand");
      client.setQueryData(brandQuery.queryKey, {
        ...brand,
        components: {
          ...brand.components,
          kpi_tiles: { layout: "cards", change: "inline", label: "dotted" },
        },
      });
      client.setQueryData(tileQuery(SALES, FILTERS, null, false).queryKey, {
        ...TILE,
        format,
        value: fromZero,
        comparison: 0,
        spark: [],
      });
    });
    expect(
      block("kpi_tiles").querySelector("[data-kpi-change]")?.textContent,
    ).toBe(inline);
    const hint = changeHint({
      value,
      comparison,
      compare: "prior_period",
      format,
      brand: BRAND,
      spark: [{ date: "2026-11-09", value }],
      previousSpark: [{ date: "2026-10-12", value: comparison }],
    });
    expect(hint).not.toMatch(/[+-]{2}|[+-]\s*[+-]/);
    expect(hint).toMatch(/^Down [^+-]/);
    expect(hint).toMatch(/, -[^+-]*\.$/);
  },
);

it("marks a fall in a higher-is-better metric worse and draws no sparkline without the input", async () => {
  await show([{ kpi_tiles: { metrics: [SALES] } }], (client) => {
    client.setQueryData(tileQuery(SALES, FILTERS, null, false).queryKey, {
      ...TILE,
      value: 800,
      spark: [],
    });
  });
  const tile = block("kpi_tiles");
  expect(tile.querySelector("[data-kpi-change]")?.textContent).toBe(
    "↓ 200 (20.0%) worse",
  );
  expect(
    tile.querySelector("[data-kpi-change]")?.getAttribute("data-outcome"),
  ).toBe("worse");
  expect(tile.querySelector("[data-line]")).toBeNull();
});

it("offers Clear filters under a tile with no value only while a filter is set", async () => {
  const empty = { ...TILE, value: null, comparison: null, spark: [] };
  await show([{ kpi_tiles: { metrics: [SALES] } }], (client) => {
    client.setQueryData(tileQuery(SALES, FILTERS, null, false).queryKey, empty);
  });
  expect(block("kpi_tiles").querySelector("[data-kpi-missing]")).not.toBeNull();
  expect(
    block("kpi_tiles").querySelector("[data-filtered-no-data]"),
  ).toBeNull();
  close();
  const filtered = pageFilters(
    SHELL.filters,
    { period: "last_30_days" },
    { ...OVER, weekStarts: "monday" },
  );
  try {
    await openAt("/pages/sales/overview?period=last_30_days", (client) => {
      client.setQueryData(pageQuery(PAGE.path).queryKey, {
        ...PAGE,
        sections: [{ blocks: [{ kpi_tiles: { metrics: [SALES] } }] }],
      });
      client.setQueryData(
        tileQuery(SALES, filtered, null, false).queryKey,
        empty,
      );
    });
    const note = block("kpi_tiles").querySelector("[data-filtered-no-data]");
    expect(note?.textContent).toContain("No data for these filters");
    expect(note?.querySelector("button")?.textContent).toBe("Clear filters");
  } finally {
    localStorage.clear();
  }
});

it("shows no change when the page does not compare", async () => {
  await show([{ kpi_tiles: { metrics: [SALES] } }], (client) => {
    client.setQueryData(tileQuery(SALES, FILTERS, null, false).queryKey, {
      ...TILE,
      comparison: null,
      spark: [],
    });
  });
  expect(block("kpi_tiles").querySelector("[data-kpi-change]")).toBeNull();
});

it("shows a tile loading until its answer arrives, and a refusal in that tile only", async () => {
  await show([{ kpi_tiles: { metrics: [SALES, ORDERS] } }], (client) => {
    reject(
      client,
      tileQuery(SALES, FILTERS, null, false).queryKey,
      new ApiError(403, "forbidden", "No access to net_sales"),
    );
    client.setQueryData(tileQuery(ORDERS, FILTERS, null, false).queryKey, {
      ...TILE,
      label: "Orders",
    });
  });
  const tiles = [...block("kpi_tiles").querySelectorAll("[data-kpi-tile]")];
  expect(tiles[0]?.querySelector("[data-refusal]")?.textContent).toContain(
    "No access to net_sales",
  );
  expect(tiles[1]?.textContent).toContain("Orders");
});

it("names the number a locked tile would show, beside the tiles that answer", async () => {
  await show([{ kpi_tiles: { metrics: [SALES, ORDERS] } }], (client) => {
    reject(
      client,
      tileQuery(SALES, FILTERS, null, false).queryKey,
      new ApiError(403, "policy_tags.lineage_untagged", "shop.amount is pii"),
    );
    client.setQueryData(tileQuery(ORDERS, FILTERS, null, false).queryKey, {
      ...TILE,
      label: "Orders",
    });
  });
  const tiles = [...block("kpi_tiles").querySelectorAll("[data-kpi-tile]")];
  expect(tiles[0]?.textContent).toBe(
    "Net salesLocked until your data team confirms who may see this data.",
  );
  expect(tiles[1]?.textContent).toContain("Orders");
});

it("shows a tile's loading state before the answer", async () => {
  await show([{ kpi_tiles: { metrics: [SALES] } }], () => undefined);
  expect(block("kpi_tiles").querySelector("[data-loading]")).not.toBeNull();
});

it("shows an empty state for tiles naming no metric", async () => {
  await show([{ kpi_tiles: { metrics: [] } }], () => undefined);
  expect(block("kpi_tiles").querySelector("[data-empty-state]")).not.toBeNull();
});

it("holds a tile to the entity the page is for", async () => {
  const parameter = {
    name: "partner",
    dimension: "partners.partner",
    value: "acme",
  };
  await show(
    [{ kpi_tiles: { metrics: [SALES] } }],
    (client) => {
      client.setQueryData(
        tileQuery(SALES, FILTERS, parameter, false).queryKey,
        TILE,
      );
    },
    parameter,
  );
  expect(
    block("kpi_tiles").querySelector("[data-kpi-value]")?.textContent,
  ).toBe("1,200");
  expect(tileQuery(SALES, FILTERS, parameter, false).queryKey).not.toEqual(
    tileQuery(SALES, FILTERS, null, false).queryKey,
  );
});

const TREND = {
  data: { current: { points: [], columns: [], rows: [] }, previous: null },
  label: "Net sales",
  format: null,
  direction: null,
  current: [
    { date: "2026-11-01", value: 1 },
    { date: "2026-11-08", value: 2 },
  ],
  previous: [{ date: "2025-11-01", value: 1 }],
};

it("ends a windowed trend on a whole week and says which days it holds", async () => {
  const filters = pageFilters(
    SHELL.filters,
    { period: "yesterday" },
    { ...OVER, weekStarts: "monday" },
  );
  const inputs = {
    metrics: [SALES],
    grain: "week" as const,
    window: 4,
    compare: false,
  };
  const drawn = trendRanges(inputs, filters);
  // Yesterday is a Monday, so the four weeks end on the Sunday before it.
  const range = { start: "2026-10-26", end: "2026-11-22" };
  expect(drawn.range).toEqual(range);
  await openAt("/pages/sales/overview?period=yesterday", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      sections: [{ blocks: [{ trend: inputs }] }],
    });
    client.setQueryData(
      trendQuery(
        SALES,
        { ...filters, range, comparison: drawn.comparison },
        null,
        "week",
        false,
      ).queryKey,
      {
        ...TREND,
        previous: [],
        current: [
          { date: "2026-11-09", value: 1 },
          { date: "2026-11-16", value: 2 },
        ],
      },
    );
  });
  expect(block("trend").querySelector("[data-covered-days]")?.textContent).toBe(
    periodText(range.start, range.end, "en-GB", "short"),
  );
  // A note on the day left out marks no point; the list keeps it.
  const note = (date: string) => ({
    id: date,
    text: `Note ${date}`,
    date,
    to: null,
    narrow: {},
  });
  expect(
    markersOn(
      ["2026-11-09", "2026-11-16"],
      [note("2026-11-18"), note("2026-11-23"), note("2026-10-20")],
      undefined,
      range,
    ),
  ).toEqual([{ category: "2026-11-16", text: "Note 2026-11-18" }]);
  // Its last week is whole: no "1 of 7 days".
  expect(
    block("trend").querySelector("[data-line]")?.hasAttribute("data-to-date"),
  ).toBe(false);
});

it("marks a note from a day without rows on the last day that has a value", async () => {
  const note: Annotation = {
    id: "a",
    date: "2026-11-14",
    to: null,
    narrow: {},
    text: "Price change",
    author: "person-1",
    author_name: null,
    fields: { text: "Price change" },
  };
  fetched(() => Response.json({ records: [] }));
  try {
    await show(
      [{ trend: { metrics: [SALES], grain: "day", compare: false } }],
      (client) => {
        client.setQueryData(
          trendQuery(SALES, FILTERS, null, "day", false).queryKey,
          {
            ...TREND,
            current: [
              { date: "2026-11-13", value: 1 },
              { date: "2026-11-14", value: null },
              { date: "2026-11-15", value: 2 },
            ],
            previous: [],
          },
        );
        client.setQueryData(
          trendNotesQuery(SALES, FILTERS, null, "person:viewer").queryKey,
          [note],
        );
      },
    );
    expect(
      block("trend").querySelector("[data-line]")?.getAttribute("data-markers"),
    ).toBe('[{"category":"2026-11-13","text":"Price change"}]');
  } finally {
    vi.unstubAllGlobals();
  }
});

it("draws both signed-in trend lines and removes the note when the viewer becomes anonymous", async () => {
  const notes: Annotation[] = [
    {
      id: "a",
      date: "2026-11-09",
      to: null,
      narrow: { "partners.market": "AE" },
      text: "Price change",
      author: "person-1",
      author_name: null,
      fields: { text: "Price change" },
    },
  ];
  const requests = fetched(() => Response.json({ records: [] }));
  try {
    const { client } = await show(
      [{ trend: { metrics: [SALES], grain: "week" } }],
      (client) => {
        client.setQueryData(
          trendQuery(SALES, FILTERS, null, "week", true).queryKey,
          TREND,
        );
        client.setQueryData(
          trendNotesQuery(SALES, FILTERS, null, "person:viewer").queryKey,
          notes,
        );
      },
    );
    const line = () => block("trend").querySelector("[data-line]");
    expect(line()?.getAttribute("data-lines")).toBe(
      "Net sales|Previous period*",
    );
    expect(line()?.getAttribute("data-date-grain")).toBe("week");
    expect(line()?.getAttribute("data-markers")).toBe(
      '[{"category":"2026-11-08","text":"Price change (market: AE)"}]',
    );
    expect(
      block("trend").querySelector("[data-trend-notes]")?.textContent,
    ).toBe("Notes9 Nov 2026: Price change (market: AE) · Someone");
    requests.length = 0;
    act(() => {
      client.setQueryData(meQuery.queryKey, {
        kind: "anonymous",
        id: "anonymous",
        name: "Public demo",
        email: "",
        may_admin: false,
        access_version: "v1",
        theme: "system",
      });
    });
    await vi.waitFor(() => {
      expect(line()?.getAttribute("data-markers")).toBe("[]");
    });
    expect(block("trend").querySelector("[data-trend-notes]")).toBeNull();
    expect(
      requests.some((url) => url.pathname.startsWith("/api/v1/records/")),
    ).toBe(false);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("draws tabs for several metrics and the chosen metric's line", async () => {
  await show(
    [{ trend: { metrics: [SALES, ORDERS], compare: false } }],
    (client) => {
      client.setQueryData(
        trendQuery(SALES, FILTERS, null, "day", false).queryKey,
        { ...TREND, previous: [] },
      );
      client.setQueryData(
        trendQuery(ORDERS, FILTERS, null, "day", false).queryKey,
        { ...TREND, label: "Orders", previous: [] },
      );
    },
  );
  const tabs = [...block("trend").querySelectorAll("[role=tab]")];
  expect(tabs.map((tab) => tab.textContent)).toEqual(["Net sales", "Orders"]);
  expect(
    block("trend").querySelector("[data-line]")?.getAttribute("data-lines"),
  ).toBe("Net sales");
  const ordersTab = tabs[1];
  if (!(ordersTab instanceof HTMLButtonElement))
    throw new Error("no Orders tab");
  act(() => {
    ordersTab.click();
  });
  expect(
    block("trend").querySelector("[data-line]")?.getAttribute("data-lines"),
  ).toBe("Orders");
});

it("shows empty, loading and refused trend states", async () => {
  await show(
    [
      { trend: { metrics: [SALES] } },
      { trend: { metrics: [ORDERS], annotations: false } },
    ],
    (client) => {
      client.setQueryData(
        trendQuery(SALES, FILTERS, null, "day", true).queryKey,
        {
          ...TREND,
          current: [],
          previous: [],
        },
      );
      reject(
        client,
        trendQuery(ORDERS, FILTERS, null, "day", true).queryKey,
        new ApiError(403, "forbidden", "No access to orders"),
      );
    },
  );
  const [empty, refused] = [...document.querySelectorAll("[data-block=trend]")];
  expect(empty?.querySelector("[data-empty-state]")).not.toBeNull();
  expect(refused?.querySelector("[data-refusal]")).not.toBeNull();
});

it("shows a trend loading before its answer", async () => {
  await show([{ trend: { metrics: [SALES] } }], () => undefined);
  expect(block("trend").querySelector("[data-loading]")).not.toBeNull();
});

it("puts each note on the last point at or before its date and drops one before the period", () => {
  expect(
    markersOn(
      ["2026-11-01", "2026-11-08"],
      [
        { id: "1", date: "2026-11-08", to: null, narrow: {}, text: "On" },
        { id: "2", date: "2026-11-05", to: null, narrow: {}, text: "Between" },
        {
          id: "3",
          date: "2026-10-01",
          to: "2026-10-20",
          narrow: {},
          text: "Gone",
        },
      ],
    ),
  ).toEqual([
    { category: "2026-11-08", text: "On" },
    { category: "2026-11-01", text: "Between" },
  ]);
});

it("puts a note that began before the window and reaches into it on the first point, with its narrowing", () => {
  expect(
    markersOn(
      ["2026-11-01", "2026-11-08"],
      [
        {
          id: "1",
          date: "2026-10-01",
          to: "2026-11-03",
          narrow: { "partners.market": "AE" },
          text: "Ramadan",
        },
        // One day before the first point: not on the chart.
        { id: "2", date: "2026-10-01", to: null, narrow: {}, text: "One day" },
      ],
    ),
  ).toEqual([{ category: "2026-11-01", text: "Ramadan (market: AE)" }]);
});

const fetched = (answer: (url: URL) => Response) => {
  const urls: URL[] = [];
  vi.stubGlobal("fetch", (input: Request) => {
    const url = new URL(input.url);
    if (url.pathname === "/api/auth/impersonation/context")
      return Promise.resolve(Response.json(null));
    // The page records the visit for the home's Recent once it settles.
    if (url.pathname === "/api/v1/me/recents")
      return Promise.resolve(Response.json({ recorded: true }));
    urls.push(url);
    return Promise.resolve(answer(url));
  });
  return urls;
};

it("reads annotations from the records route for the metric and period, narrowed to the page's filters", async () => {
  const urls = fetched(() =>
    Response.json({
      records: [
        {
          id: "r1",
          fields: { text: "Launch" },
          author: "person-1",
          from: "2026-11-02T00:00:00Z",
          to: "2026-11-02",
          narrow: { "partners.country": "DK" },
          hidden: false,
        },
      ],
    }),
  );
  const filters = pageFilters(
    SHELL.filters,
    { country: "DK" },
    { ...OVER, weekStarts: "monday" },
  );
  const { client } = await openAt("/pages/sales/overview");
  const parameter = {
    name: "partner",
    dimension: "partners.partner",
    value: "acme",
  };
  const notes = await client.query(annotationsQuery(SALES, filters, parameter));
  expect(notes).toEqual([
    {
      id: "r1",
      date: "2026-11-02",
      to: "2026-11-02",
      narrow: { "partners.country": "DK" },
      text: "Launch",
      author: "person-1",
      fields: { text: "Launch" },
    },
  ]);
  expect(urls[0]?.pathname).toBe("/api/v1/records/annotation");
  expect(urls[0]?.searchParams.get("metric")).toBe("net_sales");
  expect(urls[0]?.searchParams.get("from")).toBe(filters.range.start);
  expect(urls[0]?.searchParams.get("narrow.partners.country")).toBe("DK");
  expect(urls[0]?.searchParams.get("narrow.partners.partner")).toBe("acme");
});

it("reads each selected annotation scope once and deduplicates global notes", async () => {
  const urls = fetched(() =>
    Response.json({
      records: [
        {
          id: "global",
          fields: { text: "Launch" },
          author: "person-1",
          from: "2026-11-02",
          narrow: {},
          hidden: false,
        },
      ],
    }),
  );
  const filters = pageFilters(
    SHELL.filters,
    { country: ["DK", "SE"] },
    { ...OVER, weekStarts: "monday" },
  );
  const { client } = await openAt("/pages/sales/overview");
  expect(await client.query(annotationsQuery(SALES, filters, null))).toEqual([
    {
      id: "global",
      date: "2026-11-02",
      to: null,
      narrow: {},
      text: "Launch",
      author: "person-1",
      fields: { text: "Launch" },
    },
  ]);
  expect(
    urls.map((url) => url.searchParams.get("narrow.partners.country")),
  ).toEqual(["DK", "SE"]);
});

it("treats a project with no annotation record type as having none, without an error", async () => {
  fetched(() => new Response(null, { status: 404 }));
  const { client } = await openAt("/pages/sales/overview");
  expect(await client.query(annotationsQuery(SALES, FILTERS, null))).toEqual(
    [],
  );
});

it("fails an annotation read that is not a 404", async () => {
  fetched(() => Response.json({}, { status: 500 }));
  const { client } = await openAt("/pages/sales/overview");
  await expect(
    client.query(annotationsQuery(SALES, FILTERS, null)),
  ).rejects.toBeInstanceOf(ApiError);
});

const NOTICE = { metric: SALES, text: "Refunds this period: {value}." };

it("puts the metric's value in the notice's sentence", async () => {
  await show([{ notice: { metric: SALES, text: NOTICE.text } }], (client) => {
    client.setQueryData(noticeQuery(SALES, FILTERS, null).queryKey, {
      format: "#,##0",
      data: { value: 4200, columns: [], rows: [["4200"]] },
      value: 4200,
    });
  });
  expect(block("notice").textContent).toBe("Refunds this period: 4,200.");
});

it.each([0, null])("hides a notice whose value is %s", async (value) => {
  await show([{ notice: NOTICE }], (client) => {
    client.setQueryData(noticeQuery(SALES, FILTERS, null).queryKey, {
      format: null,
      // The api records every number as a string with every digit.
      data: {
        value,
        columns: [],
        rows: [[value === null ? null : String(value)]],
      },
      value,
    });
  });
  expect(block("notice").textContent).toBe("");
});

it("shows a notice's loading state and its refusal", async () => {
  await show([{ notice: NOTICE }], () => undefined);
  expect(block("notice").querySelector("[data-loading]")).not.toBeNull();
  close();
  await show([{ notice: NOTICE }], (client) => {
    reject(
      client,
      noticeQuery(SALES, FILTERS, null).queryKey,
      new ApiError(403, "forbidden", "No access"),
    );
  });
  expect(block("notice").querySelector("[data-refusal]")).not.toBeNull();
});

it("draws prose as Markdown and opens a metric link in the catalog", async () => {
  await show(
    [{ prose: { text: "Read **this**. See [[net_sales]]." } }],
    (client) => {
      client.setQueryData(treeQuery.queryKey, {
        bridge: null,
        domains: [
          {
            name: "sales",
            metrics: [
              {
                dataset: "shop",
                name: "net_sales",
                label: "Net sales",
                tier: "driver",
              },
            ],
          },
        ],
        datasets: [{ id: "dataset:shop", name: "shop", label: null }],
        terms: [],
        truncated: false,
        catalog: { git_sha: "abc1234", synced_at: "2026-10-30T10:00:00Z" },
      });
    },
  );
  // The Markdown renderer loads on demand (#345): wait for it to draw.
  await expect
    .poll(() => block("prose").querySelector("[data-loading]"))
    .toBeNull();
  const prose = block("prose");
  expect(prose.querySelector("strong")?.textContent).toBe("this");
  expect(
    prose.querySelector("a[href='/catalog/metrics/shop/net_sales']"),
  ).not.toBeNull();
});

it("shows an empty state for prose with no text", async () => {
  await show([{ prose: {} }], () => undefined);
  expect(block("prose").querySelector("[data-empty-state]")).not.toBeNull();
});

it.each(["kpi_tiles", "trend", "notice"])(
  "shows a query error inside %s",
  async (name) => {
    const key =
      name === "kpi_tiles"
        ? tileQuery(SALES, FILTERS, null, false).queryKey
        : name === "trend"
          ? trendQuery(SALES, FILTERS, null, "day", true).queryKey
          : noticeQuery(SALES, FILTERS, null).queryKey;
    await show([{ [name]: { metrics: [SALES], ...NOTICE } }], (client) => {
      reject(
        client,
        key,
        new ApiError(500, "query.failed", "The query failed"),
      );
    });
    // The block keeps its place quietly; the page says it once, calmly.
    expect(
      block(name).querySelector("[data-block-unavailable]"),
    ).not.toBeNull();
    const notice = document.querySelector("[data-page-failure]");
    expect(notice?.textContent).toContain(
      "These numbers can't be shown right now.",
    );
    expect(notice?.textContent).not.toContain("The query failed");
  },
);

it.each(["loading", "error", "refusal"])(
  "shows prose's catalog %s state",
  async (state) => {
    await show([{ prose: { text: "See [[net_sales]]." } }], (client) => {
      client.removeQueries({ queryKey: treeQuery.queryKey });
      if (state !== "loading")
        reject(
          client,
          treeQuery.queryKey,
          new ApiError(
            state === "refusal" ? 403 : 500,
            "catalog.failed",
            "Catalog unavailable",
          ),
        );
    });
    expect(
      block("prose").querySelector(
        state === "loading"
          ? "[data-loading]"
          : state === "refusal"
            ? "[data-refusal]"
            : "[data-block-unavailable]",
      ),
    ).not.toBeNull();
  },
);

it.each(
  ["equation", "metric_card"].flatMap((name) =>
    ["empty", "loading", "error", "refusal"].map((state) => [name, state]),
  ),
)("shows %s in its %s state", async (name, state) => {
  await show(
    [{ [name]: state === "empty" ? {} : { metric: SALES } }],
    (client) => {
      if (state === "error" || state === "refusal")
        reject(
          client,
          readingMetricQuery(SALES.dataset, SALES.metric).queryKey,
          new ApiError(
            state === "refusal" ? 403 : 500,
            "catalog.failed",
            "Catalog unavailable",
          ),
        );
    },
  );
  expect(
    block(name).querySelector(
      state === "empty"
        ? "[data-empty-state]"
        : state === "loading"
          ? "[data-loading]"
          : state === "refusal"
            ? name === "equation"
              ? "[data-not-visible]"
              : "[data-refusal]"
            : "[data-block-unavailable]",
    ),
  ).not.toBeNull();
});

it("shows tiles and trends refused when the viewer's profile cannot load", async () => {
  fetched(() =>
    Response.json(
      {
        error: "demo_rate_limited",
        message: "The public demo is busy.",
      },
      { status: 429 },
    ),
  );
  await show(
    [{ kpi_tiles: { metrics: [SALES] } }, { trend: { metrics: [ORDERS] } }],
    (client) => {
      client.removeQueries({ queryKey: meQuery.queryKey });
      client.setQueryDefaults(meQuery.queryKey, { retry: false });
      reject(
        client,
        meQuery.queryKey,
        new ApiError(429, "demo_rate_limited", "The public demo is busy."),
      );
    },
  );
  for (const name of ["kpi_tiles", "trend"])
    await vi.waitFor(() => {
      expect(block(name).querySelector("[data-loading]")).toBeNull();
      expect(
        block(name).querySelector("[data-block-unavailable]"),
      ).not.toBeNull();
      expect(document.querySelectorAll("[data-page-failure]")).toHaveLength(1);
      expect(
        document.querySelector("[data-page-failure]")?.textContent,
      ).toContain("Demo temporarily busy");
    });
});

it("shows a notice refused when the viewer's profile cannot load", async () => {
  fetched(() =>
    Response.json(
      {
        error: "demo_rate_limited",
        message: "The public demo is busy.",
      },
      { status: 429 },
    ),
  );
  await show([{ notice: NOTICE }], (client) => {
    client.removeQueries({ queryKey: meQuery.queryKey });
    client.setQueryDefaults(meQuery.queryKey, { retry: false });
    reject(
      client,
      meQuery.queryKey,
      new ApiError(429, "demo_rate_limited", "The public demo is busy."),
    );
  });
  await vi.waitFor(() => {
    expect(block("notice").querySelector("[data-loading]")).toBeNull();
    expect(
      block("notice").querySelector("[data-block-unavailable]"),
    ).not.toBeNull();
    expect(
      document.querySelector("[data-page-failure]")?.textContent,
    ).toContain("Demo temporarily busy");
  });
});

const BRAND = { locale: "en-GB", currency: "EUR" };

it("links a tile to its metric page and marks only its name for the morph", async () => {
  await show([{ kpi_tiles: { metrics: [SALES] } }], (client) => {
    client.setQueryData(tileQuery(SALES, FILTERS, null, false).queryKey, TILE);
  });
  const link = block("kpi_tiles").querySelector("a[data-kpi-link]");
  expect(link?.getAttribute("href")).toBe("/catalog/metrics/shop/net_sales");
  expect(link?.querySelector("[data-morph=name]")?.textContent).toBe(
    "Net sales",
  );
  expect(link?.querySelector("[data-morph=value]")).toBeNull();
  expect(
    block("kpi_tiles")
      .querySelector("[data-kpi-tile]")
      ?.hasAttribute("data-hero"),
  ).toBe(false);
});

it("leaves a tile that cannot load as a plain tile with no link", async () => {
  await show([{ kpi_tiles: { metrics: [SALES] } }], (client) => {
    reject(
      client,
      tileQuery(SALES, FILTERS, null, false).queryKey,
      new ApiError(403, "forbidden", "No access to net_sales"),
    );
  });
  await vi.waitFor(() => {
    expect(block("kpi_tiles").querySelector("[data-refusal]")).not.toBeNull();
  });
  expect(block("kpi_tiles").querySelector("a")).toBeNull();
});

it("draws a north-star tile as a hero and a large value compact with the full value in its title", async () => {
  await show([{ kpi_tiles: { metrics: [SALES] } }], (client) => {
    client.setQueryData(tileQuery(SALES, FILTERS, null, false).queryKey, {
      ...TILE,
      hero: true,
      value: 1_234_567,
    });
  });
  const tile = block("kpi_tiles").querySelector("[data-kpi-tile]");
  expect(tile?.hasAttribute("data-hero")).toBe(true);
  const value = tile?.querySelector("[data-kpi-value]");
  expect(value?.getAttribute("title")).toBe("1,234,567");
  expect(value?.querySelector("[data-value-full]")?.textContent).toBe(
    "1,234,567",
  );
  // The stylesheet sizes the value by its length.
  expect(
    value instanceof HTMLElement
      ? value.style.getPropertyValue("--value-length")
      : null,
  ).toBe("9");
  const compact = value?.querySelector("[data-value-compact]");
  expect(compact?.textContent).toBe("1.2m");
  expect(compact?.getAttribute("aria-hidden")).toBe("true");
  expect(compactValue(9_999, "#,##0", BRAND)).toBeNull();
});

it("explains a tile's change in one sentence, with the biggest gap only when both periods have points", async () => {
  expect(
    changeHint({
      value: 980_176,
      comparison: 840_335,
      compare: "prior_year",
      format: "[$€]#,##0",
      brand: BRAND,
    }),
  ).toBe("Up €139,841 on €840,335 in the same period last year.");
  expect(
    changeHint({
      value: 800,
      comparison: 1000,
      compare: "prior_period",
      format: "#,##0",
      brand: BRAND,
      spark: [
        { date: "2026-11-02", value: 300 },
        { date: "2026-11-09", value: 500 },
      ],
      previousSpark: [
        { date: "2026-10-05", value: 320 },
        { date: "2026-10-12", value: 680 },
      ],
    }),
  ).toBe(
    "Down 200 on 1,000 in the previous period. The biggest gap was the week of 9 Nov 2026, -180.",
  );
  await show([{ kpi_tiles: { metrics: [SALES] } }], (client) => {
    client.setQueryData(tileQuery(SALES, FILTERS, null, false).queryKey, TILE);
  });
  const link = block("kpi_tiles").querySelector("[data-kpi-link]");
  const hint = block("kpi_tiles").querySelector("[data-kpi-hint]");
  expect(hint?.textContent).toBe("Up 200 on 1,000 in the previous period.");
  expect(hint?.getAttribute("role")).toBe("tooltip");
  expect(hint?.getAttribute("aria-hidden")).toBe("true");
  expect(link?.getAttribute("aria-describedby")).toBe(
    hint?.querySelector("[data-kpi-said]")?.id,
  );
});

const WEEKLY = {
  ...TILE,
  spark: [
    { date: "2026-11-02", value: 300 },
    { date: "2026-11-09", value: 900 },
  ],
  previousSpark: [
    { date: "2026-10-05", value: 400 },
    { date: "2026-10-12", value: 600 },
  ],
};

it("shows a tile at the trend's hovered point when its weekly series has the same range, and restores it on leave", async () => {
  await show(
    [{ kpi_tiles: { metrics: [SALES], sparkline: true } }],
    (client) => {
      client.setQueryData(
        tileQuery(SALES, FILTERS, null, true).queryKey,
        WEEKLY,
      );
    },
  );
  const tile = () => block("kpi_tiles").querySelector("[data-kpi-tile]");
  try {
    act(() => {
      publishHover({ grain: "week", range: FILTERS.range, date: "2026-11-09" });
    });
    expect(tile()?.hasAttribute("data-at")).toBe(true);
    expect(tile()?.querySelector("[data-kpi-value]")?.textContent).toBe("900");
    expect(tile()?.querySelector("[data-kpi-change]")?.textContent).toBe(
      "↑ 300 (50.0%) better",
    );
    expect(tile()?.querySelector("[data-kpi-at]")?.textContent).toBe(
      "Week of 9 Nov 2026",
    );
  } finally {
    act(() => {
      publishHover(null);
    });
  }
  expect(tile()?.hasAttribute("data-at")).toBe(false);
  expect(tile()?.querySelector("[data-kpi-value]")?.textContent).toBe("1,200");
  expect(tile()?.querySelector("[data-kpi-at]")).toBeNull();
});

it("names the week on a tile with one week so far", async () => {
  await show(
    [{ kpi_tiles: { metrics: [SALES], sparkline: true } }],
    (client) => {
      client.setQueryData(tileQuery(SALES, FILTERS, null, true).queryKey, {
        ...WEEKLY,
        spark: WEEKLY.spark.slice(0, 1),
      });
    },
  );
  try {
    act(() => {
      publishHover({ grain: "week", range: FILTERS.range, date: "2026-11-02" });
    });
    expect(block("kpi_tiles").querySelector("[data-kpi-at]")?.textContent).toBe(
      "Week of 2 Nov 2026",
    );
  } finally {
    act(() => {
      publishHover(null);
    });
  }
});

it("leaves a tile as it is when the hovered series has another grain or range", async () => {
  await show(
    [{ kpi_tiles: { metrics: [SALES], sparkline: true } }],
    (client) => {
      client.setQueryData(
        tileQuery(SALES, FILTERS, null, true).queryKey,
        WEEKLY,
      );
    },
  );
  const tile = () => block("kpi_tiles").querySelector("[data-kpi-tile]");
  try {
    act(() => {
      publishHover({ grain: "day", range: FILTERS.range, date: "2026-11-09" });
    });
    expect(tile()?.hasAttribute("data-at")).toBe(false);
    act(() => {
      publishHover({
        grain: "week",
        range: { start: "2026-01-01", end: FILTERS.range.end },
        date: "2026-11-09",
      });
    });
    expect(tile()?.hasAttribute("data-at")).toBe(false);
    expect(tile()?.querySelector("[data-kpi-value]")?.textContent).toBe(
      "1,200",
    );
  } finally {
    act(() => {
      publishHover(null);
    });
  }
});

it("draws the trend zoomable with its comparison and scope, and switches to a table of value, comparison and change", async () => {
  const { router } = await show(
    [{ trend: { metrics: [SALES], grain: "week", annotations: false } }],
    (client) => {
      client.setQueryData(
        trendQuery(SALES, FILTERS, null, "week", true).queryKey,
        {
          ...TREND,
          direction: "higher",
          current: [
            { date: "2026-11-02", value: 1200 },
            { date: "2026-11-09", value: 800 },
          ],
          previous: [
            { date: "2026-10-05", value: 1000 },
            { date: "2026-10-12", value: 1000 },
          ],
        },
      );
    },
  );
  const line = block("trend").querySelector("[data-line]");
  expect(line?.getAttribute("data-zoom")).toBe("yes");
  expect(line?.getAttribute("data-comparison-label")).toBe("Previous period");
  expect(line?.getAttribute("data-better")).toBe("higher");
  expect(JSON.parse(line?.getAttribute("data-scope") ?? "null")).toEqual({
    grain: "week",
    range: FILTERS.range,
  });
  const buttons = [
    ...block("trend").querySelectorAll("[data-trend-view] button"),
  ];
  expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
    "Chart",
    "Table",
  ]);
  expect(buttons[0]?.getAttribute("aria-pressed")).toBe("true");
  const table = buttons[1];
  if (!(table instanceof HTMLButtonElement)) throw new Error("no Table button");
  const jump = vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
  await act(async () => {
    table.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  // The reader stays where the trend is.
  expect(jump).not.toHaveBeenCalled();
  jump.mockRestore();
  expect(block("trend").querySelector("[data-line]")).toBeNull();
  expect(router.state.location.search).toEqual({
    "trend.0.0.view": "table",
  });
  expect(
    block("trend")
      .querySelectorAll("[data-trend-view] button")[1]
      ?.getAttribute("aria-pressed"),
  ).toBe("true");
  const heads = [...block("trend").querySelectorAll("thead th")].map(
    (cell) => cell.textContent,
  );
  expect(heads).toEqual(["Date", "Net sales", "Previous period", "Change"]);
  const rows = [...block("trend").querySelectorAll("tbody tr")].map((row) =>
    [...row.querySelectorAll("th, td")].map((cell) => cell.textContent),
  );
  expect(rows).toEqual([
    ["2 Nov 2026", "1,200", "1,000", "+20.0% better"],
    ["9 Nov 2026", "800", "1,000", "-20.0% worse"],
  ]);
});

it("scopes each trend's Chart or Table choice to its own block, even over one metric", async () => {
  const { router } = await openAt("/pages/sales/overview", (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      sections: [
        { blocks: [{ trend: { metrics: [SALES], annotations: false } }] },
        {
          blocks: [
            { prose: "x" },
            { trend: { metrics: [SALES], annotations: false } },
            { trend: { annotations: false } },
          ],
        },
      ],
    });
    client.setQueryData(
      trendQuery(SALES, FILTERS, null, "day", true).queryKey,
      TREND,
    );
  });
  const trends = [...document.querySelectorAll("[data-block=trend]")];
  const tableButton = (index: number) =>
    trends[index]?.querySelectorAll<HTMLButtonElement>(
      "[data-trend-view] button",
    )[1];
  act(() => {
    tableButton(1)?.click();
  });
  expect(router.state.location.search).toEqual({ "trend.1.1.view": "table" });
  expect(tableButton(0)?.getAttribute("aria-pressed")).toBe("false");
  expect(tableButton(1)?.getAttribute("aria-pressed")).toBe("true");
});

it("opens the trend as a table from the link, and leaves the chart out of the URL", async () => {
  const { router } = await openAt(
    "/pages/sales/overview?trend.0.0.view=table",
    (client) => {
      client.setQueryData(pageQuery(PAGE.path).queryKey, {
        ...PAGE,
        sections: [
          {
            blocks: [
              {
                trend: { metrics: [SALES], grain: "week", annotations: false },
              },
            ],
          },
        ],
      });
      client.setQueryData(
        trendQuery(SALES, FILTERS, null, "week", true).queryKey,
        {
          ...TREND,
          current: [{ date: "2026-11-02", value: 1200 }],
          previous: [],
        },
      );
    },
  );
  expect(block("trend").querySelector("[data-line]")).toBeNull();
  expect(block("trend").querySelector("table")).not.toBeNull();
  const chart = block("trend").querySelector("[data-trend-view] button");
  if (!(chart instanceof HTMLButtonElement)) throw new Error("no Chart button");
  act(() => {
    chart.click();
  });
  expect(router.state.location.search).toEqual({});
  expect(block("trend").querySelector("[data-line]")).not.toBeNull();
});

const BY_KIND = { by: "places.kind", order: ["hotel", "gym"] };
const BREAKDOWN = {
  metrics: [
    { ...SALES, breakdown: BY_KIND },
    { ...ORDERS, breakdown: BY_KIND },
  ],
};

const seedBreakdown = (client: QueryClient, unsplit = false) => {
  client.setQueryData(tileQuery(SALES, FILTERS, null, false).queryKey, {
    ...TILE,
    tags: ["unit:count", "rollup:sum"],
  });
  client.setQueryData(tileQuery(ORDERS, FILTERS, null, false).queryKey, {
    ...TILE,
    label: "Fill rate",
    format: "0%",
    value: 0.42,
    comparison: 0.45,
    tags: ["unit:rate", "rollup:ratio"],
  });
  client.setQueryData(
    breakdownRead(
      BREAKDOWN,
      { dataset: "shop", by: "places.kind" },
      FILTERS,
      null,
      "person:viewer",
    ).queryKey,
    new Map([
      [
        0,
        {
          values: new Map([
            ["beach_club", 200],
            ["gym", 400],
            ["hotel", 600],
          ]),
          splits: !unsplit,
          cut: false,
        },
      ],
      [1, { values: new Map([["gym", 0.5]]), splits: true, cut: false }],
    ]),
  );
};

const toggleOf = () => {
  const [toggle, ...more] = document.querySelectorAll<HTMLButtonElement>(
    "[data-breakdown-toggle]",
  );
  if (toggle === undefined || more.length > 0)
    throw new Error("a section draws one toggle");
  return toggle;
};

it("draws a breakdown part's description to read and a state in its tone", async () => {
  await show([{ kpi_tiles: BREAKDOWN }], (client) => {
    seedBreakdown(client);
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      sections: [{ blocks: [{ kpi_tiles: BREAKDOWN }] }],
      value_names: {
        "places.kind": {
          descriptions: { gym: "A fitness club." },
          tones: { gym: "watch" },
        },
      },
    });
  });
  act(() => {
    toggleOf().click();
  });
  try {
    const [sales] = document.querySelectorAll(".kpi-parts");
    const described = [...(sales?.querySelectorAll(".explained") ?? [])];
    expect(described.map((each) => each.textContent)).toEqual(["Gym"]);
    // The tone wins the colour, the order keeps the place, and one mark is enough.
    expect(
      [...(sales?.querySelectorAll<HTMLElement>(".kpi-part-swatch") ?? [])].map(
        (each) => each.style.background,
      ),
    ).toEqual([
      "var(--mb-cat-1)",
      "var(--mb-tone-watch, var(--mb-cat-4))",
      "var(--mb-cat-3)",
    ]);
    expect(sales?.querySelector(".value-tone")).toBeNull();
  } finally {
    // The choice is kept for the page: fold it again for the next test.
    act(() => {
      toggleOf().click();
    });
  }
});

it("unfolds every tile of a section from one toggle, in one order and the form each metric asks for", async () => {
  await show([{ kpi_tiles: BREAKDOWN }], (client) => {
    seedBreakdown(client);
  });
  const toggle = toggleOf();
  expect(toggle.textContent).toBe("Show breakdowns");
  expect(document.querySelectorAll("[data-kpi-breakdown][inert]").length).toBe(
    2,
  );
  act(() => {
    toggle.click();
  });
  expect(toggle.textContent).toBe("Hide breakdowns");
  expect(document.querySelectorAll("[data-kpi-breakdown][inert]").length).toBe(
    0,
  );
  const [sales, rate] = document.querySelectorAll(".kpi-parts");
  expect(sales?.getAttribute("aria-label")).toBe("Net sales by kind");
  expect(sales?.getAttribute("data-form")).toBe("stack");
  const rows = (list: Element | undefined) =>
    [...(list?.querySelectorAll("li") ?? [])].map((row) => row.textContent);
  expect(rows(sales)).toEqual([
    "Hotel600 · 50%",
    "Gym400 · 33%",
    "Beach Club200 · 17%",
  ]);
  // The rate has gyms only; the other rows stay, so the tiles line up.
  expect(rate?.getAttribute("data-form")).toBe("meter");
  expect(rows(rate)).toEqual([
    "Hotel-No value",
    "Gym50%",
    "Beach Club-No value",
  ]);
  // The file keeps the stored value, as a table's does.
  expect(await csvWritten()).toContain("Net sales: beach_club,200");
  act(() => {
    toggle.click();
  });
  expect(toggle.textContent).toBe("Show breakdowns");
});

it("asks for a breakdown only once it is shown, and gives every row of the answer its own name", async () => {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (input: Request) => {
    const { pathname } = new URL(input.url);
    if (pathname === "/api/auth/impersonation/context")
      return Response.json(null);
    if (pathname === "/api/v1/me/recents")
      return Response.json({ recorded: true });
    if (pathname.startsWith("/api/v1/metrics/"))
      return Response.json({ values: { date: "days.day" } });
    if (pathname !== "/api/v1/query")
      return new Response(null, { status: 404 });
    asked.push(((await input.json()) as { aql: string }).aql);
    return Response.json({
      result: {
        fields: ["category", "value_0", "value_1"],
        records: [
          [null, "500", "0.4"],
          [null, null, null],
          ["", "100", "0.4"],
          ["hotel", "600", "0.4"],
        ],
      },
      columns: [],
      has_more: false,
      warnings: [
        { code: "warnings_incomplete", suggestion: "" },
        {
          code: "repeated_total",
          field: "fill_rate",
          value: "0.4",
          message: "",
          rule: "",
          suggestion: "",
        },
      ],
    });
  });
  const rate = { metric: "fill_rate", dataset: "shop" };
  const metrics = [SALES, rate].map((ref) => ({ ...ref, breakdown: BY_KIND }));
  await show([{ kpi_tiles: { metrics } }], (client) => {
    client.setQueryData(tileQuery(SALES, FILTERS, null, false).queryKey, {
      ...TILE,
      tags: ["unit:count", "rollup:sum"],
    });
    client.setQueryData(tileQuery(rate, FILTERS, null, false).queryKey, TILE);
  });
  if (toggleOf().hasAttribute("data-shown"))
    act(() => {
      toggleOf().click();
    });
  expect(asked).toEqual([]);
  act(() => {
    toggleOf().click();
  });
  await vi.waitFor(() => {
    expect(document.querySelector(".kpi-parts")).not.toBeNull();
  });
  expect(asked).toHaveLength(1);
  expect(asked[0]).toContain(
    "category: places.kind } measures { value_0: net_sales, value_1: fill_rate }",
  );
  const [sales, filled] = document.querySelectorAll("[data-kpi-breakdown]");
  // A missing kind and an empty one are two rows, and neither eats the other.
  expect(
    [...(sales?.querySelectorAll("li") ?? [])].map((row) => row.textContent),
  ).toEqual(["Hotel600 · 50%", "Blank100 · 8%", "No value500 · 42%"]);
  // The api could not check this one yet and it repeats one number.
  expect(filled?.textContent).toBe("This number is not split by kind.");
  act(() => {
    toggleOf().click();
  });
});

it("says a number is not split by the dimension instead of repeating its total", async () => {
  await show([{ kpi_tiles: BREAKDOWN }], (client) => {
    seedBreakdown(client, true);
  });
  if (!toggleOf().hasAttribute("data-shown"))
    act(() => {
      toggleOf().click();
    });
  expect(document.querySelector("[data-kpi-breakdown]")?.textContent).toBe(
    "This number is not split by kind.",
  );
  act(() => {
    toggleOf().click();
  });
});

it("draws no toggle for tiles without a breakdown", async () => {
  await show([{ kpi_tiles: { metrics: [SALES] } }], (client) => {
    client.setQueryData(tileQuery(SALES, FILTERS, null, false).queryKey, TILE);
  });
  expect(document.querySelector("[data-breakdown-toggle]")).toBeNull();
});

describe("a figure limited by where", () => {
  const LIMITED = {
    ...SALES,
    label: "Web sales",
    where: [{ field: "orders.channel", label: "Channel", values: ["web"] }],
  };
  const FIGURE = metricRef(LIMITED);
  if (FIGURE === undefined) throw new Error("Expected a figure");
  const ABOUT = "Net sales, filtered to Channel: Web.";

  it("has its own number, title and filter on a tile beside the whole metric", async () => {
    await show([{ kpi_tiles: { metrics: [SALES, LIMITED] } }], (client) => {
      client.setQueryData(
        tileQuery(SALES, FILTERS, null, false).queryKey,
        TILE,
      );
      client.setQueryData(tileQuery(FIGURE, FILTERS, null, false).queryKey, {
        ...TILE,
        label: "Web sales",
        governed: "Net sales",
        value: 7,
        comparison: null,
      });
    });
    const tiles = [
      ...block("kpi_tiles").querySelectorAll<HTMLElement>("[data-kpi-tile]"),
    ];
    expect(
      tiles.map((tile) => [
        tile.querySelector("[data-kpi-label]")?.textContent,
        tile.querySelector("[data-kpi-value]")?.textContent,
      ]),
    ).toEqual([
      ["Net sales", "1,200"],
      ["Web sales", "7"],
    ]);
    const [whole, limited] = tiles;
    expect(whole?.querySelector("[data-figure-about]")).toBeNull();
    const about = limited?.querySelector("[data-figure-about]");
    expect(about?.textContent).toBe(ABOUT);
    const link = limited?.querySelector("[data-kpi-link]");
    expect(link?.getAttribute("href")).toContain(
      "/catalog/metrics/shop/net_sales",
    );
  });

  it("says its filter behind the (?) of the tile, and on the tile where there is no (?)", async () => {
    const css = document.createElement("style");
    css.textContent = ["tiles.css", "../../rows/rows.css"]
      .map((sheet) => readFileSync(join(import.meta.dirname, sheet), "utf8"))
      .join("\n");
    document.head.append(css);
    try {
      await show([{ kpi_tiles: { metrics: [LIMITED] } }], (client) => {
        client.setQueryData(tileQuery(FIGURE, FILTERS, null, false).queryKey, {
          ...TILE,
          label: "Web sales",
          governed: "Net sales",
        });
      });
      const tile = block("kpi_tiles").querySelector("[data-kpi-tile]");
      const inView = (element: Element | null | undefined) => {
        if (element == null) return false;
        for (let at: Element | null = element; at; at = at.parentElement)
          if (
            getComputedStyle(at).display === "none" ||
            at.matches("[hidden], [aria-hidden=true], .sr-only")
          )
            return false;
        return true;
      };
      // The change's sentence stays folded, so the sheet is read here.
      const hint = tile?.querySelector("[data-kpi-hint]");
      expect(hint?.textContent).toBe("Up 200 on 1,000 in the previous period.");
      expect(inView(hint)).toBe(false);
      const about = tile?.querySelector("[data-figure-about]");
      expect(about?.textContent).toBe(ABOUT);
      expect(about?.hasAttribute("data-behind-hint")).toBe(true);
      const button = tile?.querySelector<HTMLElement>(".tile-hint button");
      expect(button?.getAttribute("aria-label")).toBe("About Web sales");
      act(() => {
        button?.click();
      });
      expect(tile?.querySelector("[data-hint-text]")?.textContent).toBe(ABOUT);
      // An export draws no (?), so the sentence is in view.
      about?.removeAttribute("data-behind-hint");
      expect(inView(about)).toBe(true);
    } finally {
      css.remove();
    }
  });

  it("has its own line on a trend, with the filter in words above it", async () => {
    await show(
      [{ trend: { metrics: [SALES, LIMITED], compare: false } }],
      (client) => {
        client.setQueryData(
          trendQuery(SALES, FILTERS, null, "day", false).queryKey,
          { ...TREND, previous: [] },
        );
        client.setQueryData(
          trendQuery(FIGURE, FILTERS, null, "day", false).queryKey,
          { ...TREND, label: "Web sales", governed: "Net sales", previous: [] },
        );
      },
    );
    const tabs = [
      ...block("trend").querySelectorAll<HTMLButtonElement>("[role=tab]"),
    ];
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      "Net sales",
      "Web sales",
    ]);
    expect(tabs.map((tab) => tab.title)).toEqual(["net_sales", ABOUT]);
    expect(block("trend").querySelector("[data-figure-about]")).toBeNull();
    act(() => {
      tabs[1]?.click();
    });
    expect(
      block("trend").querySelector("[data-line]")?.getAttribute("data-lines"),
    ).toBe("Web sales");
    expect(
      block("trend").querySelector("[data-figure-about]")?.textContent,
    ).toBe(`Web sales: ${ABOUT}`);
  });
});
