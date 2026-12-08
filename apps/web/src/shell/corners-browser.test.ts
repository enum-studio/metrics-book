// @vitest-environment node
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "@playwright/test";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The real build, loaded as index.html loads it: /brand/look.css first, the
// bundle's stylesheet after. A project's radii must win over the round
// defaults whatever that order is, and the attributes a brand sets on <html>
// must not restyle the whole app.
const root = fileURLToPath(new URL("../..", import.meta.url));
const origin = "http://corners.test";
const RADII = ["control", "card", "chip"] as const;
const px = (value: number) => `${String(value)}px`;
/** A look.css as look_css.py writes it, with the radii a project sets. */
const lookCss = (radii: Readonly<Record<string, number>>) =>
  `:root {\n${Object.entries(radii)
    .map(([name, value]) => `  --radius-${name}: ${px(value)};`)
    .join("\n")}\n}\n`;

let out = "";
let browser: Browser | undefined;
let page = "";

beforeAll(async () => {
  out = await mkdtemp(join(tmpdir(), "mb-corners-"));
  await build({
    root,
    configFile: join(root, "vite.config.ts"),
    logLevel: "error",
    build: { outDir: out, emptyOutDir: true },
  });
  // The built index.html with its scripts left out: only the stylesheets, in
  // the order the app loads them, then the lazily loaded pages' sheets.
  const sheets = (await readdir(join(out, "assets"))).filter((name) =>
    name.endsWith(".css"),
  );
  page = (await readFile(join(out, "index.html"), "utf8"))
    .replace(/<script[\s\S]*?<\/script>/g, "")
    .replace(/<link rel="modulepreload"[^>]*>/g, "")
    .replace(
      "</head>",
      `${sheets.map((name) => `<link rel="stylesheet" href="/assets/${name}">`).join("")}</head>`,
    );
  browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
  await browser?.close();
  if (out) await rm(out, { recursive: true, force: true });
});

/** The built page with this look.css and body, handed to `read`. */
async function open<T>(
  look: string,
  read: (tab: Page) => Promise<T>,
  body = "",
): Promise<T> {
  if (!browser) throw new Error("No browser");
  const tab: Page = await browser.newPage();
  try {
    await tab.route(`${origin}/**`, async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/") {
        await route.fulfill({
          contentType: "text/html",
          body: page.replace('<div id="root"></div>', body),
        });
      } else if (path === "/brand/look.css") {
        await route.fulfill({ contentType: "text/css", body: look });
      } else if (path.startsWith("/assets/") && path.endsWith(".css")) {
        await route.fulfill({
          contentType: "text/css",
          body: await readFile(join(out, path)),
        });
      } else {
        await route.fulfill({ status: 404, body: "" });
      }
    });
    await tab.goto(`${origin}/`);
    return await read(tab);
  } finally {
    await tab.close();
  }
}

async function radii(
  look: string,
  corners: "round" | null,
): Promise<Record<string, string>> {
  return open(look, (tab) =>
    tab.evaluate(
      ({ names, corners }) => {
        if (corners) document.documentElement.dataset.corners = corners;
        const style = getComputedStyle(document.documentElement);
        return Object.fromEntries(
          names.map((name) => [
            name,
            style.getPropertyValue(`--radius-${name}`).trim(),
          ]),
        );
      },
      { names: [...RADII], corners },
    ),
  );
}

/** Every attribute applyBrand sets on <html>, read from its source. */
async function brandAttributes(): Promise<string[]> {
  const source = await readFile(join(root, "src/shell/brand.ts"), "utf8");
  return [...source.matchAll(/root\.setAttribute\(\s*"([^"]+)"/g)].map(
    (match) => match[1] ?? "",
  );
}

// The app's tile markup: the kit's classes beside the data attributes.
const TILE =
  '<div data-kpi-tile class="mb-kpi"><a class="kpi-link"><p data-kpi-label class="mb-kpi-label">Orders</p><p data-kpi-value class="mb-kpi-value">120</p><p data-kpi-change class="mb-change">+4</p></a></div>';

/** The cursor and font features of <html> and of a tile's change. */
async function rootAndTile(
  attributes: Record<string, string>,
): Promise<Record<string, string>> {
  return open(
    "",
    (tab) =>
      tab.evaluate((attributes) => {
        for (const [name, value] of Object.entries(attributes))
          document.documentElement.setAttribute(name, value);
        const html = getComputedStyle(document.documentElement);
        const change = document.querySelector("[data-kpi-change]");
        if (!change) throw new Error("No tile");
        const tile = getComputedStyle(change);
        return {
          htmlCursor: html.cursor,
          htmlFeatures: html.fontFeatureSettings,
          tileCursor: tile.cursor,
          tileFeatures: tile.fontFeatureSettings,
        };
      }, attributes),
    TILE,
  );
}

/** The rail search row's and a text field's corners under this look.css. */
async function searchCorners(look: string): Promise<Record<string, string>> {
  return open(
    look,
    (tab) =>
      tab.evaluate(() => {
        document.documentElement.dataset.corners = "round";
        const corner = (selector: string) => {
          const element = document.querySelector(selector);
          if (!element) throw new Error(`No ${selector}`);
          return getComputedStyle(element).borderTopLeftRadius;
        };
        return { search: corner(".nav-search"), field: corner(".field") };
      }),
    '<aside class="navigation-sidebar"><a class="nav-item nav-search" href="/search">Search</a><input class="field"></aside>',
  );
}

describe("corners in the built app", () => {
  it("applies the round defaults when look.css sets no radius", async () => {
    expect(await radii(lookCss({}), "round")).toEqual({
      control: px(10),
      card: px(14),
      chip: px(9999),
    });
  });

  it("lets a project's look.css radii win over round", async () => {
    expect(await radii(lookCss({ card: 4, chip: 6 }), "round")).toEqual({
      control: px(10),
      card: px(4),
      chip: px(6),
    });
  });

  it("lets a project's look.css radii win over square too", async () => {
    expect(await radii(lookCss({ card: 4, chip: 6 }), null)).toEqual({
      control: px(5),
      card: px(4),
      chip: px(6),
    });
  });
});

describe("brand attributes on html in the built app", () => {
  it("leave html's cursor and font features as a bare page has them", async () => {
    const names = await brandAttributes();
    expect(names).toContain("data-kpi-change-style");
    // A project with no house style keys: every attribute at some value. A
    // presence selector would match whatever the value is.
    const set = await rootAndTile(
      Object.fromEntries(names.map((name) => [name, "default"])),
    );
    const bare = await rootAndTile({});
    expect(set).toEqual(bare);
    expect(set).toEqual({
      htmlCursor: "auto",
      htmlFeatures: "normal",
      tileCursor: "help",
      tileFeatures: '"ss01", "tnum"',
    });
  });
});

describe("the rail's search row in the built app", () => {
  it("keeps the nav item's pill when a brand sets no field radius", async () => {
    expect(await searchCorners(lookCss({ "nav-item": 9999 }))).toEqual({
      search: px(9999),
      field: px(10),
    });
  });

  it("takes the field radius once a brand sets one", async () => {
    expect(
      await searchCorners(lookCss({ "nav-item": 9999, field: 20 })),
    ).toEqual({ search: px(20), field: px(20) });
  });

  it("keeps the control radius on both without a brand", async () => {
    expect(await searchCorners(lookCss({}))).toEqual({
      search: px(10),
      field: px(10),
    });
  });
});
