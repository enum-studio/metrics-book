// @vitest-environment node
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "@playwright/test";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DataRow, DataTable } from "./data-table";
import { LINK_CARD_TARGET, LinkCard } from "./link-card";

// A list whose rows open as a whole (link-card.css), in the real build's
// stylesheets with the default look: a click anywhere on a row or card
// follows its title's link, a control inside keeps its own click, and the
// keyboard's ring goes around the whole card. jsdom lays nothing out, so
// only a browser can say what a click lands on. With MB_SHOTS_DIR set, each
// width is shot hovered and focused, in light and dark.
const root = fileURLToPath(new URL("../..", import.meta.url));
const repository = fileURLToPath(new URL("../../../..", import.meta.url));
const origin = "http://cards.test";
const SHOTS = process.env["MB_SHOTS_DIR"];
const WIDTHS = [1920, 1280, 768, 375] as const;

const DATASETS = [
  {
    name: "orders",
    label: "Orders",
    models: 18,
    metrics: 9,
    covers:
      "What was sold and to whom: orders, their lines and the customers who placed them.",
  },
  {
    name: "traffic",
    label: "Traffic",
    models: 10,
    metrics: 3,
    covers: "How people reach the shop: sessions, campaigns and channels.",
  },
];

const list = renderToStaticMarkup(
  <main className="mx-auto max-w-(--page-max) p-6">
    <h1 className="page-title">Datasets</h1>
    <div className="mt-4">
      <DataTable
        label="Datasets"
        head={["Dataset", "Models", "Metrics", "What it covers", ""]}
      >
        {DATASETS.map((dataset) => (
          <DataRow
            key={dataset.name}
            linked
            cells={[
              <a
                key="name"
                href={`/catalog/datasets/${dataset.name}`}
                className="row-link font-medium"
              >
                {dataset.label}
              </a>,
              dataset.models,
              dataset.metrics,
              <span key="covers" className="line-clamp-2">
                {dataset.covers}
              </span>,
            ]}
            actions={
              <button
                type="button"
                className="mb-button"
                data-follow={dataset.name}
              >
                Follow
              </button>
            }
          />
        ))}
      </DataTable>
    </div>
    <h2 className="section-title mt-8">Sources</h2>
    <ul className="mt-3 grid gap-4 md:grid-cols-2">
      {DATASETS.map((dataset) => (
        // A card that clips what overflows it, as a report's card does.
        <LinkCard
          as="li"
          key={dataset.name}
          className="grid gap-2 overflow-hidden rounded-card border border-border px-4 py-3"
          data-source={dataset.name}
        >
          <a
            href={`/catalog/data-sources/${dataset.name}`}
            className={`row-link font-semibold ${LINK_CARD_TARGET}`}
          >
            {dataset.label} source
          </a>
          <p className="text-ink-secondary">{dataset.covers}</p>
          <p className="text-meta">
            Feeds{" "}
            <a
              href={`/catalog/datasets/${dataset.name}`}
              className="link"
              data-feeds={dataset.name}
            >
              {dataset.label}
            </a>
          </p>
        </LinkCard>
      ))}
    </ul>
    <div className="mt-8 max-w-[300px]" data-matrix-list>
      <DataTable
        label="Brands"
        matrix
        head={["Brand", "Net sales", "Orders", "Average order value"]}
      >
        {["Nordlys", "Havn"].map((brand) => (
          <DataRow
            key={brand}
            linked
            cells={[
              <a
                key="name"
                href={`/catalog/brands/${brand}`}
                className={LINK_CARD_TARGET}
              >
                {brand}
              </a>,
              "€1,284,220.50",
              "10,422",
              "€123.22",
            ]}
          />
        ))}
      </DataTable>
    </div>
    <style>{"[data-matrix-tall] .table-frame { max-height: 140px; }"}</style>
    <div className="mt-8" data-matrix-tall>
      <DataTable label="Many brands" matrix head={["Brand", "Orders"]}>
        {Array.from(
          { length: 12 },
          (_, index) => `Brand ${String(index + 1)}`,
        ).map((brand) => (
          <DataRow
            key={brand}
            linked
            cells={[
              <a
                key="name"
                href={`/catalog/brands/${brand}`}
                className={LINK_CARD_TARGET}
              >
                {brand}
              </a>,
              "10,422",
            ]}
          />
        ))}
      </DataTable>
    </div>
  </main>,
);

let out = "";
let browser: Browser | undefined;
// Headless Chromium hides scrollbars by default, which leaves a scrolling
// frame no room to give up; this one draws them as a person's browser does.
let classic: Browser | undefined;
let app = "";
let palette = "";
let look = "";

/** The default project's palette.css and look.css, as the api serves them. */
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
  out = await mkdtemp(join(tmpdir(), "mb-cards-"));
  await build({
    root,
    configFile: join(root, "vite.config.ts"),
    logLevel: "error",
    build: { outDir: out, emptyOutDir: true },
  });
  app = (await readFile(join(out, "index.html"), "utf8"))
    .replace(/<script[\s\S]*?<\/script>/g, "")
    .replace(/<link rel="modulepreload"[^>]*>/g, "");
  // The list's sheets load with a route's chunk, so link every one the build wrote.
  const linked = new Set(
    [...app.matchAll(/href="(\/assets\/[^"]+\.css)"/g)].map(
      ([, sheet]) => sheet,
    ),
  );
  const routeSheets = (await readdir(join(out, "assets")))
    .map((file) => `/assets/${file}`)
    .filter((sheet) => sheet.endsWith(".css") && !linked.has(sheet))
    .map((sheet) => `<link rel="stylesheet" href="${sheet}">`)
    .join("");
  app = app.replace("</head>", `${routeSheets}</head>`);
  ({ palette, look } = brandCss());
  browser = await chromium.launch();
  classic = await chromium.launch({ ignoreDefaultArgs: ["--hide-scrollbars"] });
}, 180_000);

afterAll(async () => {
  await browser?.close();
  await classic?.close();
  if (out) await rm(out, { recursive: true, force: true });
});

/** The list in the built app at `width`, in `theme`. */
async function open(
  width: number,
  theme: "light" | "dark" = "light",
  from = browser,
) {
  if (!from) throw new Error("No browser");
  const tab = await from.newPage({ viewport: { width, height: 700 } });
  const html = app
    .replace("<html", `<html data-theme="${theme}" class="${theme}"`)
    .replace(/<body[^>]*>[\s\S]*<\/body>/, `<body>${list}</body>`);
  await tab.route(`${origin}/**`, async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/") {
      await route.fulfill({ contentType: "text/html", body: html });
    } else if (path === "/brand/palette.css") {
      await route.fulfill({ contentType: "text/css", body: palette });
    } else if (path === "/brand/look.css") {
      await route.fulfill({ contentType: "text/css", body: look });
    } else if (path.startsWith("/catalog/")) {
      await route.fulfill({
        contentType: "text/html",
        body: `<title>${path}</title>`,
      });
    } else {
      try {
        await route.fulfill({ body: await readFile(join(out, path)) });
      } catch {
        await route.fulfill({ status: 404, body: "" });
      }
    }
  });
  await tab.goto(`${origin}/`);
  await tab.evaluate(() => document.fonts.ready);
  return tab;
}

/** The centre of the first row's cell under `column`, as a card's or a table's. */
async function centreOf(tab: Page, selector: string) {
  const box = await tab.locator(selector).first().boundingBox();
  if (!box) throw new Error(`No box for ${selector}`);
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** What a click at the point lands on: its tag and its text or name. */
async function hit(tab: Page, point: { x: number; y: number }) {
  return tab.evaluate(({ x, y }) => {
    const element = document.elementFromPoint(x, y);
    return {
      tag: element?.tagName.toLowerCase(),
      text: element?.textContent.trim(),
    };
  }, point);
}

describe("a list whose rows open as a whole", () => {
  it.each(WIDTHS)(
    "at %i px a click on any cell lands on the title's one link and follows it",
    async (width) => {
      const tab = await open(width);
      try {
        const covers = await centreOf(tab, "tr.data-row td:nth-of-type(3)");
        const models = await centreOf(tab, "tr.data-row td:nth-of-type(1)");
        expect(await hit(tab, covers)).toEqual({ tag: "a", text: "Orders" });
        expect(await hit(tab, models)).toEqual({ tag: "a", text: "Orders" });
        // One link per row, which a screen reader names by the title alone.
        const row = tab.locator("tr.data-row").first();
        expect(await row.getByRole("link").count()).toBe(1);
        expect(
          await row.getByRole("link", { name: "Orders", exact: true }).count(),
        ).toBe(1);
        await tab.mouse.click(covers.x, covers.y);
        await tab.waitForURL(`${origin}/catalog/datasets/orders`);
      } finally {
        await tab.close();
      }
    },
  );

  it.each(WIDTHS)(
    "at %i px a matrix scrolled to its end still opens by any cell, and rings what it shows of the row",
    async (width) => {
      const tab = await open(width);
      try {
        const frame = tab.locator("[data-matrix-list] .table-frame");
        await frame.scrollIntoViewIfNeeded();
        await frame.evaluate((element) => {
          element.scrollLeft = element.scrollWidth;
        });
        const last = await centreOf(
          tab,
          "[data-matrix-list] tr.data-row td:last-child",
        );
        expect(await hit(tab, last)).toEqual({ tag: "a", text: "Nordlys" });
        const spans = await frame.evaluate((element) => {
          const link = element.querySelector("a");
          if (!link) throw new Error("No link");
          return (
            Number.parseFloat(getComputedStyle(link, "::after").width) -
            element.clientWidth
          );
        });
        expect(Math.abs(spans)).toBeLessThanOrEqual(1);
        await tab.mouse.click(last.x, last.y);
        await tab.waitForURL(`${origin}/catalog/brands/Nordlys`);
      } finally {
        await tab.close();
      }
    },
  );

  it.each([1280, 375])(
    "at %i px a linked matrix with a vertical scrollbar does not scroll sideways, and its click area spans what the frame shows",
    async (width) => {
      const tab = await open(width, "light", classic);
      try {
        const frame = tab.locator("[data-matrix-tall] .table-frame");
        await frame.scrollIntoViewIfNeeded();
        const measured = await frame.evaluate((element) => {
          const link = element.querySelector("a");
          if (!link) throw new Error("No link");
          return {
            vertical: element.scrollHeight > element.clientHeight,
            gutter: (element as HTMLElement).offsetWidth - element.clientWidth,
            scroll: element.scrollWidth,
            client: element.clientWidth,
            area: Number.parseFloat(getComputedStyle(link, "::after").width),
          };
        });
        expect(measured.vertical).toBe(true);
        expect(measured.gutter).toBeGreaterThan(0);
        expect(measured.scroll).toBe(measured.client);
        expect(Math.abs(measured.area - measured.client)).toBeLessThanOrEqual(
          1,
        );
      } finally {
        await tab.close();
      }
    },
  );

  it.each([1280, 375])(
    "at %i px a control inside the row keeps its own click",
    async (width) => {
      const tab = await open(width);
      try {
        const follow = await centreOf(tab, '[data-follow="orders"]');
        expect(await hit(tab, follow)).toEqual({
          tag: "button",
          text: "Follow",
        });
      } finally {
        await tab.close();
      }
    },
  );

  it.each([
    [1280, "box"],
    [375, "row"],
  ] as const)(
    "at %i px the keyboard's ring goes around the whole row (on the %s), not the title",
    async (width, wearer) => {
      const tab = await open(width);
      try {
        // The table's frame scrolls, so the keyboard reaches it first.
        await tab.keyboard.press("Tab");
        await tab.keyboard.press("Tab");
        const ring = await tab.evaluate(() => {
          const link = document.activeElement;
          const row = link?.closest("tr");
          if (!(link instanceof HTMLElement) || !row) return null;
          const after = getComputedStyle(link, "::after");
          const drawn = (style: CSSStyleDeclaration) =>
            style.outlineStyle === "solid" && style.outlineWidth === "2px";
          return {
            focused: link.textContent,
            title: drawn(getComputedStyle(link)),
            row: drawn(getComputedStyle(row)),
            box: drawn(after),
            // The box fills the row inside its 1 px border.
            covers:
              after.position === "absolute" &&
              Math.abs(
                Number.parseFloat(after.width) -
                  row.getBoundingClientRect().width,
              ) <= 2,
          };
        });
        expect(ring).toEqual({
          focused: "Orders",
          title: false,
          row: wearer === "row",
          box: wearer === "box",
          covers: true,
        });
      } finally {
        await tab.close();
      }
    },
  );

  it.each([1280, 375])(
    "at %i px a card's text follows its one link, and a link inside keeps its own",
    async (width) => {
      const tab = await open(width);
      try {
        const card = '[data-source="orders"]';
        expect(await tab.locator(card).getByRole("link").count()).toBe(2);
        // A phone's 44 px rows put the card further down: bring it into view.
        await tab.locator(card).scrollIntoViewIfNeeded();
        const feeds = await centreOf(tab, `${card} [data-feeds]`);
        expect(await hit(tab, feeds)).toEqual({ tag: "a", text: "Orders" });
        const text = await centreOf(tab, `${card} p.text-ink-secondary`);
        expect(await hit(tab, text)).toEqual({
          tag: "a",
          text: "Orders source",
        });
        await tab.mouse.click(text.x, text.y);
        await tab.waitForURL(`${origin}/catalog/data-sources/orders`);
      } finally {
        await tab.close();
      }
    },
  );

  it("rings a card that clips what overflows it on the card itself", async () => {
    const tab = await open(1280);
    try {
      for (let step = 0; step < 12; step += 1) {
        await tab.keyboard.press("Tab");
        if (
          await tab.evaluate(() =>
            document.activeElement?.classList.contains("link-card-target"),
          )
        )
          break;
      }
      const ring = await tab.evaluate(() => {
        const link = document.activeElement;
        const card = link?.closest(".link-card");
        if (!(link instanceof HTMLElement) || !card) return null;
        return {
          focused: link.textContent,
          title: getComputedStyle(link).outlineStyle,
          card: getComputedStyle(card).outlineStyle,
        };
      });
      expect(ring).toEqual({
        focused: "Orders source",
        title: "none",
        card: "solid",
      });
    } finally {
      await tab.close();
    }
  });

  it.each(WIDTHS)(
    "at %i px a hovered row takes the hover layer and a pressed one the stronger pressed layer, in light and dark",
    async (width) => {
      if (SHOTS !== undefined) await mkdir(SHOTS, { recursive: true });
      for (const theme of ["light", "dark"] as const) {
        const tab = await open(width, theme);
        try {
          const ground = () =>
            tab.evaluate(() =>
              [...document.querySelectorAll("tr.data-row")].map(
                (row) => getComputedStyle(row).backgroundColor,
              ),
            );
          // The state layer's fade, however long a busy machine takes over it.
          const settled = () =>
            tab.evaluate(async () => {
              await new Promise(requestAnimationFrame);
              await Promise.all(
                document.getAnimations().map((each) => each.finished),
              );
            });
          const [resting] = await ground();
          // The second row hovered, past the state layer's fade.
          const second = await centreOf(
            tab,
            "tr.data-row:nth-of-type(2) td:nth-of-type(3)",
          );
          await tab.mouse.move(second.x, second.y);
          await settled();
          const [still, hovered] = await ground();
          expect(still).toBe(resting);
          expect(hovered).not.toBe(resting);
          if (SHOTS !== undefined) {
            await tab.screenshot({
              path: join(SHOTS, `link-card-${String(width)}-${theme}.png`),
              fullPage: true,
            });
            // And the first row reached by the keyboard.
            await tab.keyboard.press("Tab");
            await tab.keyboard.press("Tab");
            await tab.screenshot({
              path: join(
                SHOTS,
                `link-card-${String(width)}-${theme}-focus.png`,
              ),
              fullPage: true,
            });
          }
          // Held down, not released, so the press follows no link.
          await tab.mouse.down();
          await settled();
          const [, pressed] = await ground();
          expect(pressed).not.toBe(hovered);
          expect(pressed).not.toBe(resting);
        } finally {
          await tab.close();
        }
      }
    },
    60_000,
  );
});
