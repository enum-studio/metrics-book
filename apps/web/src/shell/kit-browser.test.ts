// @vitest-environment node
import { execFileSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "@playwright/test";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { corePalettes } from "./test-palettes";

// Each component of packages/kit/kit.css beside the app's own drawing of the
// same thing, with the same project tokens (the default look on Harbor): the
// evidence step 5b needs before the built-in blocks move onto the kit. The
// app page is the real build's stylesheets; the kit page is a report's, the
// palette and look tokens and kit.css, with the app's font faces.
const root = fileURLToPath(new URL("../..", import.meta.url));
const repository = fileURLToPath(new URL("../../../..", import.meta.url));
const origin = "http://kit.test";

let out = "";
let browser: Browser | undefined;
let app = "";
let faces = "";
let palette = "";
let look = "";
let kit = "";
/** Links to the sheets the router loads with a route's chunk (dashboard.css,
    tiles.css), after the entry's, as the app loads them. */
let routeSheets = "";

/** The project's palette.css and look.css, as the api serves them. */
function brandCss(): { palette: string; look: string } {
  const script = [
    "import json",
    "from metrics_book.brand import look_css",
    "from metrics_book.palettes.render import stylesheet",
    "from metrics_book.palettes.resolve import resolve",
    "print(json.dumps({'palette': stylesheet(resolve('harbor')),",
    "  'look': look_css.stylesheet({}, {}, resolve('harbor'))}))",
  ].join("\n");
  const output = execFileSync("uv", ["run", "python", "-c", script], {
    cwd: repository,
    encoding: "utf8",
  });
  return JSON.parse(output) as { palette: string; look: string };
}

beforeAll(async () => {
  out = await mkdtemp(join(tmpdir(), "mb-kit-"));
  await build({
    root,
    configFile: join(root, "vite.config.ts"),
    logLevel: "error",
    build: { outDir: out, emptyOutDir: true },
  });
  app = (await readFile(join(out, "index.html"), "utf8"))
    .replace(/<script[\s\S]*?<\/script>/g, "")
    .replace(/<link rel="modulepreload"[^>]*>/g, "")
    .replace("<html", '<html data-corners="round"');
  // The app's font faces, from every stylesheet the build links, so the kit
  // page draws in the app's Inter and not a fallback face.
  const sheets = [...app.matchAll(/href="(\/assets\/[^"]+\.css)"/g)];
  const css = (
    await Promise.all(
      sheets.map(([, sheet]) => readFile(join(out, sheet ?? ""), "utf8")),
    )
  ).join("\n");
  faces = (css.match(/@font-face\s*\{[^}]*\}/g) ?? []).join("\n");
  expect(faces).toContain("Inter Variable");
  ({ palette, look } = brandCss());
  kit = await readFile(join(repository, "packages/kit/kit.css"), "utf8");
  const linked = new Set(sheets.map(([, sheet]) => sheet));
  routeSheets = (await readdir(join(out, "assets")))
    .map((file) => `/assets/${file}`)
    .filter((sheet) => sheet.endsWith(".css") && !linked.has(sheet))
    .map((sheet) => `<link rel="stylesheet" href="${sheet}">`)
    .join("");
  browser = await chromium.launch();
}, 180_000);

afterAll(async () => {
  await browser?.close();
  if (out) await rm(out, { recursive: true, force: true });
});

/** A page at origin: the app's built document or a report's, holding body. */
async function open(
  kind: "app" | "kit",
  body: string,
  width = 1280,
  /** Another palette.css than Harbor's, for the app page. */
  sheet = palette,
): Promise<Page> {
  if (!browser) throw new Error("No browser");
  const tab = await browser.newPage({ viewport: { width, height: 800 } });
  const html =
    kind === "app"
      ? app.replace(/<body[^>]*>[\s\S]*<\/body>/, `<body>${body}</body>`)
      : `<!doctype html><html><head><meta charset="utf-8"><style>${faces}\n${palette}\n${look}\n${kit}
body{margin:0;background:var(--mb-page);font-family:var(--mb-font-text)}
</style></head><body>${body}</body></html>`;
  await tab.route(`${origin}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/") {
      await route.fulfill({ contentType: "text/html", body: html });
    } else if (path === "/brand/palette.css") {
      await route.fulfill({ contentType: "text/css", body: sheet });
    } else if (path === "/brand/look.css") {
      await route.fulfill({ contentType: "text/css", body: look });
    } else {
      try {
        const file = await readFile(join(out, path));
        await route.fulfill({ body: file });
      } catch {
        await route.fulfill({ status: 404, body: "" });
      }
    }
  });
  await tab.goto(`${origin}/`);
  await tab.evaluate(() => document.fonts.ready);
  return tab;
}

interface Difference {
  app: [number, number];
  kit: [number, number];
  /** The share of pixels over the larger box that differ by more than 16. */
  share: number;
}

/** The two shots compared pixel by pixel in the browser's own canvas. */
async function compare(a: Buffer, b: Buffer): Promise<Difference> {
  if (!browser) throw new Error("No browser");
  const tab = await browser.newPage();
  try {
    return await tab.evaluate(
      async ({ one, two }) => {
        const load = async (data: string) => {
          const image = new Image();
          image.src = `data:image/png;base64,${data}`;
          await image.decode();
          return image;
        };
        const [x, y] = await Promise.all([load(one), load(two)]);
        const width = Math.max(x.width, y.width);
        const height = Math.max(x.height, y.height);
        const pixels = (image: HTMLImageElement) => {
          const canvas = new OffscreenCanvas(width, height);
          const context = canvas.getContext("2d");
          if (!context) throw new Error("No canvas");
          context.drawImage(image, 0, 0);
          return context.getImageData(0, 0, width, height).data;
        };
        const [p, q] = [pixels(x), pixels(y)];
        let different = 0;
        for (let index = 0; index < p.length; index += 4) {
          let delta = 0;
          for (let channel = index; channel < index + 4; channel += 1)
            delta = Math.max(
              delta,
              Math.abs((p[channel] ?? 0) - (q[channel] ?? 0)),
            );
          if (delta > 16) different += 1;
        }
        return {
          app: [x.width, x.height] as [number, number],
          kit: [y.width, y.height] as [number, number],
          share: Math.round((different / (width * height)) * 1000) / 1000,
        };
      },
      { one: a.toString("base64"), two: b.toString("base64") },
    );
  } finally {
    await tab.close();
  }
}

async function shot(
  kind: "app" | "kit",
  body: string,
  routes = false,
  width = 720,
): Promise<Buffer> {
  const tab = await open(
    kind,
    // Smoothed on both pages, as the app's body and a report's pane are.
    `${routes ? routeSheets : ""}<div id="it" style="box-sizing:border-box;padding:8px;width:${String(width)}px;background:var(--mb-surface);-webkit-font-smoothing:antialiased">${body}</div>`,
  );
  try {
    return await tab.locator("#it").screenshot();
  } finally {
    await tab.close();
  }
}

const tile = (label: string, value: string, change: string) => ({
  app: `<div data-kpi-tile class="mb-kpi relative"><a class="kpi-link flex min-w-0 flex-col gap-1 self-stretch" href="#"><p data-kpi-label class="mb-kpi-label">${label}</p><p data-kpi-value class="mb-kpi-value">${value}</p><p data-kpi-change data-verdict="better" data-outcome="better" class="mb-change">${change}</p></a></div>`,
  kit: `<div class="mb-kpi"><p class="mb-kpi-label">${label}</p><p class="mb-kpi-value">${value}</p><p class="mb-change" data-outcome="better">${change}</p></div>`,
});
const tiles = [
  tile("Net sales", "1,204,330", "↑ 4.2%"),
  tile("Orders", "8,214", "↑ 2.1%"),
  tile("Average order", "146.62", "↑ 0.8%"),
];
const rows: [string, string][] = [
  ["Web", "812,400"],
  ["Stores", "391,930"],
];

/** DataTable's markup (data-table.tsx), the frame the kit's mb-table. */
const dataTable = `<div class="data-table"><div class="table-frame mb-table" tabindex="0" role="region" aria-label="Rows"><table role="table" aria-label="Rows" class="table"><thead role="rowgroup"><tr role="row"><th role="columnheader" scope="col">Channel</th><th role="columnheader" scope="col" class="mb-table-num">Net sales</th></tr></thead><tbody role="rowgroup">${rows.map(([name, value]) => `<tr role="row" class="data-row"><th role="rowheader" scope="row" class="data-title break-words">${name}</th><td role="cell" data-label="Net sales" class="data-cell break-words mb-table-num"><div class="data-value">${value}</div></td></tr>`).join("")}</tbody></table></div></div>`;
const kitTable = `<div class="mb-table"><table><thead><tr><th>Channel</th><th class="mb-table-num">Net sales</th></tr></thead><tbody>${rows.map(([name, value]) => `<tr><th scope="row">${name}</th><td class="mb-table-num" data-label="Net sales">${value}</td></tr>`).join("")}</tbody></table></div>`;

/** Each component the app draws today, in its markup and in the kit's. */
const PAIRS: Record<
  string,
  {
    app: string;
    kit: string;
    /** The app's page needs its routes' sheets (dashboard.css). */
    routes?: boolean;
    /** The box's width: a table needs 56rem for columns, not cards. */
    width?: number;
  }
> = {
  kpi: {
    app: `<div class="mb-kpi-row" data-layout="cards">${tiles.map((t) => t.app).join("")}</div>`,
    kit: `<div class="mb-kpi-row" data-layout="cards">${tiles.map((t) => t.kit).join("")}</div>`,
  },
  change: {
    app: `<div style="display:flex;flex-direction:column"><span data-kpi-change data-verdict="worse" data-outcome="worse" class="mb-change pill">↓ 1.48 (1.0%)</span></div>`,
    kit: `<div style="display:flex;flex-direction:column"><span class="mb-change pill" data-outcome="worse">↓ 1.48 (1.0%)</span></div>`,
  },
  // A report's own title is the kit's markup as it stands; the app draws
  // two titles of its own on top of it, each against the kit's.
  section: {
    app: `<section class="dashboard-section"><h2 class="mb-section-title dashboard-section-title" data-numbered="false">Web carried the month</h2></section>`,
    kit: `<section><h2 class="mb-section-title" data-numbered="false">Web carried the month</h2></section>`,
    routes: true,
  },
  "guide section": {
    app: `<section><h2 class="mb-section-title mb-type-heading" data-numbered="false">Web carried the month</h2></section>`,
    kit: `<section><h2 class="mb-section-title" data-numbered="false">Web carried the month</h2></section>`,
  },
  button: {
    app: `<div style="display:flex;gap:4px"><button class="mb-button" type="button">Copy link</button><button class="mb-button primary" type="button">Download CSV</button></div>`,
    kit: `<div style="display:flex;gap:4px"><button class="mb-button" type="button">Copy link</button><button class="mb-button primary" type="button">Download CSV</button></div>`,
  },
  segmented: {
    app: `<div class="mb-segmented"><button type="button" aria-pressed="true">Week</button><button type="button" aria-pressed="false">Month</button><button type="button" aria-pressed="false">Quarter</button></div>`,
    kit: `<div class="mb-segmented"><button type="button" aria-pressed="true">Week</button><button type="button" aria-pressed="false">Month</button><button type="button" aria-pressed="false">Quarter</button></div>`,
  },
  notice: {
    app: `<p data-notice class="mb-notice">November is not final until 5 December.</p>`,
    kit: `<p class="mb-notice">November is not final until 5 December.</p>`,
  },
  table: { app: dataTable, kit: kitTable, width: 960 },
};

/**
 * The differences measured when the kit landed (step 5a), which step 5b
 * brings to zero component by component; a change that widens one fails.
 * KPI tile, change and notice: the app's blocks render the kit's markup
 * (step 5b), so the two are the same drawing. Section titles: a report's
 * is the kit's; a dashboard's adds a rule to the right edge (dashboard.css),
 * the only pixels that differ, and a guide's takes the kit's heading size
 * (mb-type-heading), 6 px taller, as an article reads. Button, segmented
 * and table: the app renders the kit's markup (step 5b), so the two are the
 * same drawing; a table's card per row below 1024 is the app's own (below).
 */
const MEASURED: Record<string, number> = {
  kpi: 0,
  change: 0,
  section: 0.015,
  "guide section": 0.156,
  button: 0,
  segmented: 0,
  notice: 0,
  table: 0,
};

describe("kit.css beside the app", () => {
  for (const [name, pair] of Object.entries(PAIRS)) {
    it(`draws ${name} as the app does, within the recorded difference`, async () => {
      const [before, after] = [
        await shot("app", pair.app, pair.routes, pair.width),
        await shot("kit", pair.kit, false, pair.width),
      ];
      // KIT_SHOTS=<folder> keeps both shots, to look at what differs.
      const keep = process.env.KIT_SHOTS;
      if (keep) {
        await writeFile(join(keep, `${name}-app.png`), before);
        await writeFile(join(keep, `${name}-kit.png`), after);
      }
      const difference = await compare(before, after);
      console.info(`kit ${name}: ${JSON.stringify(difference)}`);
      expect(difference.share).toBeLessThanOrEqual(MEASURED[name] ?? 0);
    }, 60_000);
  }
});

describe("a disabled kit button", () => {
  const variants = ["", " primary", " destructive"];
  // The first of each variant is enabled, to prove hover and press land.
  const states = ["", "disabled", 'aria-disabled="true"'];

  it("keeps its look on hover and press, where an enabled one changes", async () => {
    const buttons = variants
      .flatMap((variant) =>
        states.map(
          (state) =>
            `<button class="mb-button${variant}" type="button" ${state}>Go</button>`,
        ),
      )
      .join(" ");
    const tab = await open("kit", `<div style="padding:8px">${buttons}</div>`);
    try {
      // The kit holds its transition still under reduced motion, so each
      // state reads at once.
      await tab.emulateMedia({ reducedMotion: "reduce" });
      const look = (index: number) =>
        tab.evaluate((at) => {
          const button = document.querySelectorAll("button")[at];
          if (!button) throw new Error("No button");
          const style = getComputedStyle(button);
          return `${style.backgroundColor} ${style.color} ${style.borderColor}`;
        }, index);
      for (let index = 0; index < variants.length * states.length; index += 1) {
        const box = await tab.locator("button").nth(index).boundingBox();
        if (!box) throw new Error("No box");
        await tab.mouse.move(0, 0);
        const rest = await look(index);
        await tab.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        const hovered = await look(index);
        await tab.mouse.down();
        const pressed = await look(index);
        await tab.mouse.up();
        const what = `button ${String(index)}`;
        if (index % states.length === 0) {
          expect(hovered, what).not.toBe(rest);
          expect(pressed, what).not.toBe(hovered);
        } else {
          expect(hovered, what).toBe(rest);
          expect(pressed, what).toBe(rest);
        }
      }
    } finally {
      await tab.close();
    }
  }, 60_000);
});

describe("a kit KPI row", () => {
  // In a report's pane and a phone's: every row ends at the row's edge, four
  // tiles are never three and one, an odd count leads with its first tile, and a change, pill or not, is as wide
  // as its text.
  const row = (count: number, width: number) =>
    `<div class="mb-kpi-row" style="width:${String(width)}px">${Array.from(
      { length: count },
      (_, index) =>
        `<div class="mb-kpi"><p class="mb-kpi-label">Net sales</p><p class="mb-kpi-value">${String(index)}</p><p class="mb-change${index % 2 ? " pill" : ""}" data-outcome="better">↑ 211,554.83 (7.1%)</p></div>`,
    ).join("")}</div>`;
  const cases: [number, number, number[]][] = [
    [3, 600, [1, 2]],
    [4, 600, [2, 2]],
    [4, 800, [2, 2]],
    [4, 960, [4]],
    [3, 343, [1, 1, 1]],
  ];

  it("fills every row and draws each change as wide as its text", async () => {
    for (const [count, width, perRow] of cases) {
      const tab = await open("kit", `<div>${row(count, width)}</div>`);
      try {
        const measured = await tab.evaluate(() => {
          const edge = document
            .querySelector(".mb-kpi-row")
            ?.getBoundingClientRect().right;
          if (edge === undefined) throw new Error("No row");
          const tiles = [...document.querySelectorAll(".mb-kpi")].map((tile) =>
            tile.getBoundingClientRect(),
          );
          const tops = [...new Set(tiles.map((box) => Math.round(box.top)))];
          const inRow = (top: number) =>
            tiles.filter((box) => Math.round(box.top) === top);
          const changes = [...document.querySelectorAll(".mb-change")].map(
            (change) => {
              const text = document.createRange();
              text.selectNodeContents(change);
              const style = getComputedStyle(change);
              return Math.abs(
                change.getBoundingClientRect().width -
                  text.getBoundingClientRect().width -
                  parseFloat(style.paddingLeft) -
                  parseFloat(style.paddingRight),
              );
            },
          );
          return {
            perRow: tops.map((top) => inRow(top).length),
            ends: tops.map((top) =>
              Math.round(
                edge - Math.max(...inRow(top).map((box) => box.right)),
              ),
            ),
            changes,
          };
        });
        const what = `${String(count)} tiles in ${String(width)}px`;
        expect(measured.perRow, what).toEqual(perRow);
        expect(measured.ends, what).toEqual(perRow.map(() => 0));
        expect(Math.max(...measured.changes), what).toBeLessThan(0.5);
      } finally {
        await tab.close();
      }
    }
  }, 60_000);
});

describe("an odd count of KPI tiles", () => {
  // Three and five tiles, on a dashboard and in a report, at the content
  // width of a 375, 768, 1024 and 1280 viewport: the first tile takes the
  // whole first row and every row after it ends at the row's edge.
  const tiles = (count: number) =>
    Array.from(
      { length: count },
      (_, index) =>
        `<div data-kpi-tile class="mb-kpi"><p class="mb-kpi-label">Net sales</p><p class="mb-kpi-value">${String(index)}</p><p class="mb-change pill" data-outcome="better">↑ 4.2%</p></div>`,
    ).join("");
  const row = (count: number) =>
    `<div class="mb-kpi-row" data-layout="cards">${tiles(count)}</div>`;
  const dashboard = (count: number, width: number) =>
    `<section class="dashboard-section" style="width:${String(width)}px"><div class="report-section-blocks grid grid-cols-1 gap-(--density-gap) lg:grid-cols-6"><div data-metric-count="${String(count)}" class="dashboard-metrics col-span-full"><div data-block="kpi_tiles" tabindex="-1" class="col-span-1 min-w-0">${row(count)}</div></div></div></section>`;
  // A report's tiles beside a status, as the fixtures draw them: the status
  // is not counted.
  const report = (count: number, width: number) =>
    `<section style="width:${String(width)}px"><div class="mb-kpi-row" data-layout="cards">${tiles(count)}<div class="status" hidden></div></div></section>`;
  const widths: [number, number, number][] = [
    [360, 328, 328],
    [375, 344, 343],
    [600, 560, 560],
    [768, 722, 688],
    [1024, 780, 944],
    [1280, 940, 1184],
  ];

  it("leads with the first tile, which takes the row, at every width", async () => {
    for (const count of [3, 5])
      for (const [viewport, onDashboard, inReport] of widths)
        for (const [page, body] of [
          ["dashboard", dashboard(count, onDashboard)],
          ["report", report(count, inReport)],
        ] as const) {
          const tab = await open(
            page === "dashboard" ? "app" : "kit",
            (page === "dashboard" ? routeSheets : "") + body,
            viewport,
          );
          try {
            const measured = await tab.evaluate(() => {
              const edge = document
                .querySelector("section")
                ?.getBoundingClientRect();
              if (edge === undefined) throw new Error("No section");
              const boxes = [...document.querySelectorAll(".mb-kpi")].map(
                (tile) => tile.getBoundingClientRect(),
              );
              const tops = [
                ...new Set(boxes.map((box) => Math.round(box.top))),
              ];
              const inRow = (top: number) =>
                boxes.filter((box) => Math.round(box.top) === top);
              return {
                first:
                  Math.round(boxes[0]?.width ?? 0) - Math.round(edge.width),
                firstRow: inRow(tops[0] ?? 0).length,
                rows: tops.map((top) => inRow(top).length),
                // The narrowest tile in a row it shares with another.
                narrowest: Math.min(
                  ...tops
                    .map(inRow)
                    .filter((row) => row.length > 1)
                    .flat()
                    .map((box) => Math.round(box.width)),
                ),
                ends: tops.map((top) =>
                  Math.round(
                    edge.right -
                      Math.max(...inRow(top).map((box) => box.right)),
                  ),
                ),
              };
            });
            const what = `${String(count)} tiles, ${page} at ${String(viewport)}`;
            expect(measured.firstRow, what).toBe(1);
            expect(measured.first, what).toBe(0);
            // Unless the tiles stack one to a row, none is left alone on
            // the last row.
            if (measured.rows.length < count)
              expect(measured.rows.at(-1), what).toBeGreaterThan(1);
            // A tile that shares its row is never under 10rem.
            expect(measured.narrowest, what).toBeGreaterThanOrEqual(160);
            expect(measured.ends, what).toEqual(measured.ends.map(() => 0));
          } finally {
            await tab.close();
          }
        }
  }, 120_000);
});

describe("four KPI tiles in the app", () => {
  // The app's built CSS, the kit's after the app's own. A dashboard's block
  // of four lays out by the dashboard's tile width, which the kit's four-tile
  // rule must not outrank; a report's four keep the kit's rule. The widths
  // are each page's content width at a 1280, 768 and 375 viewport. A
  // north-star tile among the four (data-hero) is one tile wide, so it never
  // pushes the fourth onto a row of its own.
  const tiles = (hero?: number) =>
    Array.from(
      { length: 4 },
      (_, index) =>
        `<div data-kpi-tile${index === hero ? " data-hero" : ""} class="mb-kpi"><p class="mb-kpi-label">Net sales</p><p class="mb-kpi-value">${String(index)}</p><p class="mb-change pill" data-outcome="better">↑ 4.2%</p></div>`,
    ).join("");
  const row = `<div class="mb-kpi-row" data-layout="cards">${tiles()}</div>`;
  const dashboard = (width: number, hero?: number) =>
    `<section class="dashboard-section" style="width:${String(width)}px"><div class="report-section-blocks grid grid-cols-1 gap-(--density-gap) lg:grid-cols-6"><div data-metric-count="4" class="dashboard-metrics col-span-full"><div data-block="kpi_tiles" tabindex="-1" class="col-span-1 min-w-0"><div class="mb-kpi-row" data-layout="cards">${tiles(hero)}</div></div></div></div></section>`;
  const report = (width: number) =>
    `<section style="width:${String(width)}px"><div class="report-section-blocks grid grid-cols-1 gap-(--density-gap) lg:grid-cols-6"><div data-block="kpi_tiles" tabindex="-1" class="col-span-full min-w-0">${row}</div></div></section>`;
  const cases: [string, number, string, number[]][] = [
    ["dashboard", 1280, dashboard(940), [4]],
    ["dashboard", 768, dashboard(722), [4]],
    ["dashboard", 375, dashboard(344), [2, 2]],
    ["dashboard with a hero", 1280, dashboard(940, 1), [4]],
    ["dashboard with a hero", 768, dashboard(722, 1), [4]],
    ["dashboard with a hero", 375, dashboard(344, 1), [2, 2]],
    ["report", 1280, report(608), [2, 2]],
    ["report", 768, report(608), [2, 2]],
    ["report", 375, report(343), [1, 1, 1, 1]],
  ];

  it("lay out by the page's rule and fill every row", async () => {
    for (const [page, viewport, body, perRow] of cases) {
      const tab = await open("app", routeSheets + body, viewport);
      try {
        const measured = await tab.evaluate(() => {
          const edge = document
            .querySelector("section")
            ?.getBoundingClientRect().right;
          if (edge === undefined) throw new Error("No section");
          const boxes = [...document.querySelectorAll(".mb-kpi")].map((tile) =>
            tile.getBoundingClientRect(),
          );
          const tops = [...new Set(boxes.map((box) => Math.round(box.top)))];
          const inRow = (top: number) =>
            boxes.filter((box) => Math.round(box.top) === top);
          return {
            perRow: tops.map((top) => inRow(top).length),
            ends: tops.map((top) =>
              Math.round(
                edge - Math.max(...inRow(top).map((box) => box.right)),
              ),
            ),
          };
        });
        const what = `${page} at ${String(viewport)}`;
        // KIT_SHOTS=<folder> keeps each layout, to look at.
        const keep = process.env.KIT_SHOTS;
        if (keep)
          await tab.locator("section").screenshot({
            path: join(keep, `four-${page}-${String(viewport)}.png`),
          });
        expect(measured.perRow, what).toEqual(perRow);
        expect(measured.ends, what).toEqual(perRow.map(() => 0));
      } finally {
        await tab.close();
      }
    }
  }, 60_000);
});

// A sortable column's heading: a button on the table, its label alone in a card.
const sortableTable = dataTable.replace(
  '<th role="columnheader" scope="col" class="mb-table-num">Net sales</th>',
  '<th role="columnheader" scope="col" class="mb-table-num"><span class="data-heading"><button>Net sales</button></span><span class="data-heading-text">Net sales</span></th>',
);

describe("a DataTable in the app", () => {
  // The kit draws the table where it has room; below 1024, and in a column
  // narrower than 56rem, the app's card per row draws over the kit's
  // divided list, so a phone and a tablet both show cards.
  const cases: [number, number, boolean][] = [
    [1280, 960, false],
    [1280, 600, true],
    [1000, 960, true],
    [768, 720, true],
    [375, 343, true],
  ];

  it("is the kit's table with room and a card per row without", async () => {
    for (const [viewport, width, cards] of cases) {
      const tab = await open(
        "app",
        `<div style="width:${String(width)}px">${sortableTable}</div>`,
        viewport,
      );
      try {
        const measured = await tab.evaluate(() => {
          const rows = [...document.querySelectorAll("tr.data-row")];
          const frame = document.querySelector(".table-frame");
          if (!frame || rows.length === 0) throw new Error("No table");
          return {
            rows: rows.map((row) => {
              const style = getComputedStyle(row);
              return `${style.display} ${style.borderTopWidth} ${style.borderTopLeftRadius === "0px" ? "square" : "round"}`;
            }),
            frame: getComputedStyle(frame).borderTopWidth,
            head: document.querySelector("thead")?.getBoundingClientRect()
              .height,
            // In card mode no control hides in the header to tab onto.
            sort: getComputedStyle(
              document.querySelector(".data-heading") ?? document.body,
            ).display,
            label: getComputedStyle(
              document.querySelector(".data-heading-text") ?? document.body,
            ).display,
          };
        });
        const what = `${String(width)} at ${String(viewport)}`;
        if (cards) {
          expect(measured.rows, what).toEqual(rows.map(() => "grid 1px round"));
          expect(measured.frame, what).toBe("0px");
          expect(measured.head, what).toBeLessThanOrEqual(1);
          expect([measured.sort, measured.label], what).toEqual([
            "none",
            "inline",
          ]);
        } else {
          expect(measured.rows, what).toEqual(
            rows.map(() => "table-row 0px square"),
          );
          expect(measured.frame, what).toBe("1px");
          expect(measured.head, what).toBeGreaterThan(20);
          expect(measured.label, what).toBe("none");
        }
      } finally {
        await tab.close();
      }
    }
  }, 60_000);
});

/** A matrix's markup (data-table.tsx with `matrix`), wider than a phone. */
const MATRIX_COLUMNS = ["Net sales", "Orders", "Return rate", "Markdown"];
const matrixTable = `<div class="data-matrix"><div class="table-frame mb-table" tabindex="0" role="region" aria-label="Rows"><table role="table" aria-label="Rows" class="table"><thead role="rowgroup"><tr role="row"><th role="columnheader" scope="col">Channel</th>${MATRIX_COLUMNS.map((name) => `<th role="columnheader" scope="col" class="mb-table-num"><span class="data-heading"><button>${name}</button></span></th>`).join("")}</tr></thead><tbody role="rowgroup">${rows.map(([name, value]) => `<tr role="row" class="data-row"><th role="rowheader" scope="row" class="data-title break-words"><div class="data-title-text">${name}</div></th>${MATRIX_COLUMNS.map(() => `<td role="cell" class="data-cell break-words mb-table-num"><div class="data-value">€${value}.00</div></td>`).join("")}</tr>`).join("")}</tbody></table></div></div>`;

describe("a matrix in the app", () => {
  it("stays a table at every width, its first column held while the rest scrolls", async () => {
    const cases: [viewport: number, width: number, scrolls: boolean][] = [
      [1920, 1400, false],
      [1280, 960, false],
      [1280, 300, true],
      [1000, 960, false],
      [768, 720, false],
      [375, 343, true],
    ];
    for (const [viewport, width, scrolls] of cases) {
      const tab = await open(
        "app",
        `${routeSheets}<div style="width:${String(width)}px">${matrixTable}</div>`,
        viewport,
      );
      try {
        const what = `${String(width)} at ${String(viewport)}`;
        const measured = await tab.evaluate(async () => {
          const frame = document.querySelector(".table-frame");
          const title = document.querySelector("tr.data-row .data-title");
          const last = document.querySelector("tr.data-row td:last-child");
          const corner = document.querySelector("thead th");
          if (!frame || !title || !last || !corner) throw new Error("No table");
          // The rule follows a scroll timeline, which starts with a frame.
          await new Promise(requestAnimationFrame);
          await new Promise(requestAnimationFrame);
          const rule = getComputedStyle(corner).borderInlineEndColor;
          const line = getComputedStyle(corner).borderBottomColor;
          frame.scrollLeft = frame.scrollWidth;
          await new Promise(requestAnimationFrame);
          const box = frame.getBoundingClientRect();
          const held = title.getBoundingClientRect();
          const row = title.closest("tr");
          return {
            row: row && getComputedStyle(row).display,
            lines: [...document.querySelectorAll("tr.data-row > *")].map(
              (cell) => Math.round(cell.getBoundingClientRect().top),
            ),
            head: corner.getBoundingClientRect().height,
            scrolled: frame.scrollLeft > 0,
            held: Math.abs(held.left - box.left) < 1,
            // At the end of the scroll the last column is whole.
            end: last.getBoundingClientRect().right <= box.right + 1,
            page:
              document.documentElement.scrollWidth <=
              document.documentElement.clientWidth,
            // The held column is ruled off in the rows' own line colour.
            rule: rule === line,
            tap: row?.getBoundingClientRect().height ?? 0,
          };
        });
        expect(measured.row, what).toBe("table-row");
        // Each row's cells share one line of the grid.
        expect(new Set(measured.lines).size, what).toBe(rows.length);
        expect(measured.head, what).toBeGreaterThan(20);
        expect(measured.scrolled, what).toBe(scrolls);
        expect(measured.held, what).toBe(true);
        expect(measured.end, what).toBe(true);
        expect(measured.page, what).toBe(true);
        expect(measured.rule, what).toBe(scrolls);
        if (viewport === 375)
          expect(measured.tap, what).toBeGreaterThanOrEqual(44);
      } finally {
        await tab.close();
      }
    }
  }, 60_000);
});

/** WCAG's contrast ratio of two `rgb(r, g, b)` colours. */
function contrast(one: string, two: string): number {
  const luminance = (colour: string) => {
    const [r = 0, g = 0, b = 0] = (colour.match(/[\d.]+/g) ?? [])
      .slice(0, 3)
      .map((part) => {
        const c = Number(part) / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [light, dark] = [luminance(one), luminance(two)].sort((a, b) => b - a);
  return ((light ?? 0) + 0.05) / ((dark ?? 0) + 0.05);
}

describe("a text field in the app", () => {
  it("draws its edge in the palette's input colour, at 3:1 on the surface", async () => {
    const palettes = corePalettes();
    expect(Object.keys(palettes)).toContain("harbor");
    for (const [name, sheet] of Object.entries(palettes)) {
      for (const scheme of ["light", "dark"] as const) {
        const tab = await open(
          "app",
          '<input class="field" type="search" aria-label="Search rows"><span id="input" style="color:var(--mb-input)"></span><span id="surface" style="color:var(--mb-surface)"></span>',
          1280,
          sheet,
        );
        try {
          const measured = await tab.evaluate((dark) => {
            document.documentElement.classList.toggle("dark", dark);
            const colour = (selector: string) =>
              getComputedStyle(
                document.querySelector(selector) ?? document.body,
              ).color;
            const field = document.querySelector("input.field");
            if (!field) throw new Error("No field");
            return {
              edge: getComputedStyle(field).borderTopColor,
              input: colour("#input"),
              surface: colour("#surface"),
            };
          }, scheme === "dark");
          const what = `${name} ${scheme}`;
          expect(measured.edge, what).toBe(measured.input);
          expect(
            contrast(measured.edge, measured.surface),
            what,
          ).toBeGreaterThanOrEqual(3);
        } finally {
          await tab.close();
        }
      }
    }
  }, 120_000);
});
