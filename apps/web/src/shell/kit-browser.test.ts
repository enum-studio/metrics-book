// @vitest-environment node
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "@playwright/test";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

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
  browser = await chromium.launch();
}, 180_000);

afterAll(async () => {
  await browser?.close();
  if (out) await rm(out, { recursive: true, force: true });
});

/** A page at origin: the app's built document or a report's, holding body. */
async function open(kind: "app" | "kit", body: string): Promise<Page> {
  if (!browser) throw new Error("No browser");
  const tab = await browser.newPage({ viewport: { width: 1280, height: 800 } });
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
      await route.fulfill({ contentType: "text/css", body: palette });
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

async function shot(kind: "app" | "kit", body: string): Promise<Buffer> {
  const tab = await open(
    kind,
    `<div id="it" style="box-sizing:border-box;padding:8px;width:720px;background:var(--mb-surface)">${body}</div>`,
  );
  try {
    return await tab.locator("#it").screenshot();
  } finally {
    await tab.close();
  }
}

const tile = (label: string, value: string, change: string) => ({
  app: `<div data-kpi-tile class="relative flex min-w-0 flex-col gap-1"><a class="kpi-link flex min-w-0 flex-col gap-1 self-stretch" href="#"><p class="text-meta text-ink-secondary">${label}</p><p class="text-title look-numbers tabular-nums">${value}</p><p class="text-meta tabular-nums text-better">${change}</p></a></div>`,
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

/** Each component the app draws today, in its markup and in the kit's. */
const PAIRS: Record<string, { app: string; kit: string }> = {
  kpi: {
    app: `<div class="kpi-tiles grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-[repeat(auto-fit,minmax(14rem,1fr))]">${tiles.map((t) => t.app).join("")}</div>`,
    kit: `<div class="mb-kpi-row">${tiles.map((t) => t.kit).join("")}</div>`,
  },
  button: {
    app: `<button class="button" type="button">Copy link</button> <button class="button button-primary" type="button">Download CSV</button>`,
    kit: `<button class="mb-button" type="button">Copy link</button> <button class="mb-button primary" type="button">Download CSV</button>`,
  },
  segmented: {
    app: `<div class="segmented"><button type="button" aria-pressed="true">Week</button><button type="button" aria-pressed="false">Month</button><button type="button" aria-pressed="false">Quarter</button></div>`,
    kit: `<div class="mb-segmented"><button type="button" aria-pressed="true">Week</button><button type="button" aria-pressed="false">Month</button><button type="button" aria-pressed="false">Quarter</button></div>`,
  },
  notice: {
    app: `<p data-notice class="rounded border border-border bg-sunken p-3 text-ink">November is not final until 5 December.</p>`,
    kit: `<p class="mb-notice">November is not final until 5 December.</p>`,
  },
  table: {
    app: `<div class="table-frame"><table class="table"><thead><tr><th>Channel</th><th class="text-right">Net sales</th></tr></thead><tbody>${rows.map(([name, value]) => `<tr><td class="primary-cell">${name}</td><td class="text-right tabular-nums">${value}</td></tr>`).join("")}</tbody></table></div>`,
    kit: `<div class="mb-table"><table><thead><tr><th>Channel</th><th class="mb-table-num">Net sales</th></tr></thead><tbody>${rows.map(([name, value]) => `<tr><td>${name}</td><td class="mb-table-num" data-label="Net sales">${value}</td></tr>`).join("")}</tbody></table></div>`,
  },
};

/**
 * The differences measured when the kit landed (step 5a), which step 5b
 * brings to zero component by component; a change that widens one fails.
 * KPI and table: the kit sets K1's line heights (title 36, ui 18, meta 16)
 * where the app inherits 1.5 (42, 19.5, 18), so its rows are 2 to 10 px
 * shorter; with the app's 1.5 the KPI tile measures 0, so line height is
 * all of its difference. Notice: the kit's is K3's warning on
 * warning-soft, the app's block today is ink on sunken. Button and
 * segmented: glyph edges only.
 */
const MEASURED: Record<string, number> = {
  kpi: 0.15,
  button: 0.03,
  segmented: 0.02,
  notice: 0.74,
  table: 0.07,
};

describe("kit.css beside the app", () => {
  for (const [name, pair] of Object.entries(PAIRS)) {
    it(`draws ${name} as the app does, within the recorded difference`, async () => {
      const [before, after] = [
        await shot("app", pair.app),
        await shot("kit", pair.kit),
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
