// @vitest-environment node
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser } from "@playwright/test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DetailColumns, Section } from "./page";

// The real stylesheet in a real browser: jsdom does not compute CSS counters.
// A sheet whose sections sit in a stack, beside a side column and inside a
// nested stack must still number 01, 02, 03 down the whole sheet.
const root = fileURLToPath(new URL("../..", import.meta.url));
const origin = "http://sections.test";
const SHOTS = process.env["MB_SHOTS_DIR"];

const TITLES = new Set(["First", "Second", "Third", "Fourth", "Fifth"]);
const section = (title: string) =>
  renderToStaticMarkup(
    createElement(Section, {
      title,
      children: createElement("p", null, "Body"),
    }),
  );

const stacked = renderToStaticMarkup(
  createElement(DetailColumns, {
    sideLabel: "Facts",
    side: createElement("p", null, "Side"),
    main: createElement("div", {
      dangerouslySetInnerHTML: {
        __html:
          section("Second") +
          `<div class="block-stack flex flex-col">${section("Third")}</div>` +
          section("Fourth"),
      },
    }),
  }),
);

const sheet = `<section class="page-sheet"><div class="mx-auto w-full max-w-(--page-max)">${section("First")}${stacked}${section("Fifth")}</div></section>`;

// The PDF and PPTX preview draws the page's sections in a block stack inside
// its own root, with no page sheet around it (pages/preview-page.tsx).
const preview = `<main class="preview-sheet min-h-screen bg-surface p-6 text-ink"><div class="block-stack flex flex-col">${section("First")}${section("Second")}<div class="block-stack flex flex-col">${section("Third")}${section("Fourth")}</div>${section("Fifth")}</div></main>`;

// A dashboard page's sections (pages/content.tsx): each is a size container
// for its tiles, which must not contain the count.
const dashboardSection = (title: string) =>
  `<section class="dashboard-section"><h2 class="mb-section-title dashboard-section-title" data-numbered="true">${title}</h2><div class="report-section-blocks grid"><p>Body</p></div></section>`;
const dashboard = `<section class="page-sheet"><div class="block-stack flex flex-col">${[...TITLES].map(dashboardSection).join("")}</div></section>`;
// A dashboard whose sections sit in two block stacks, one after the other:
// the second stack counts on from the first.
const stack = (titles: string[]) =>
  `<div class="block-stack flex flex-col">${titles.map(dashboardSection).join("")}</div>`;
const twoStacks = `<section class="page-sheet">${stack(["First", "Second"])}${stack(["Third", "Fourth", "Fifth"])}</section>`;

let out = "";
let browser: Browser | undefined;
let shell = "";

beforeAll(async () => {
  out = await mkdtemp(join(tmpdir(), "mb-sections-"));
  await build({
    root,
    configFile: join(root, "vite.config.ts"),
    logLevel: "error",
    build: { outDir: out, emptyOutDir: true },
  });
  shell = (await readFile(join(out, "index.html"), "utf8"))
    .replace(/<script[\s\S]*?<\/script>/g, "")
    .replace(/<link rel="modulepreload"[^>]*>/g, "")
    .replace(/<body[^>]*>[\s\S]*<\/body>/, "<body>__BODY__</body>");
  // Every stylesheet of the build, the lazily loaded pages' included.
  const sheets = (await readdir(join(out, "assets"))).filter((name) =>
    name.endsWith(".css"),
  );
  shell = shell.replace(
    "</head>",
    `${sheets.map((name) => `<link rel="stylesheet" href="/assets/${name}">`).join("")}</head>`,
  );
  browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
  await browser?.close();
  if (out) await rm(out, { recursive: true, force: true });
});

async function numbers(
  body: string,
  width: number,
  shot: string,
): Promise<string[]> {
  if (!browser) throw new Error("No browser");
  const tab = await browser.newPage({ viewport: { width, height: 900 } });
  try {
    await tab.route(`${origin}/**`, async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/") {
        await route.fulfill({
          contentType: "text/html",
          body: shell.replace("__BODY__", body),
        });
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
    await tab.evaluate(() => {
      document.documentElement.dataset["sectionNumbers"] = "true";
    });
    if (SHOTS) {
      await mkdir(SHOTS, { recursive: true });
      await tab.screenshot({ path: join(SHOTS, shot), fullPage: true });
    }
    // getComputedStyle leaves counter() unresolved. Chromium's layout
    // snapshot holds the generated text itself, in document order.
    const cdp = await tab.context().newCDPSession(tab);
    const snapshot = (await cdp.send("DOMSnapshot.captureSnapshot", {
      computedStyles: [],
    })) as {
      strings: string[];
      documents: { layout: { text: number[] } }[];
    };
    const texts = (snapshot.documents[0]?.layout.text ?? []).map(
      (index) => snapshot.strings[index] ?? "",
    );
    const rows: string[] = [];
    let mark = "";
    for (const text of texts) {
      if (/^\d\d$/.test(text)) mark = text;
      else if (mark && TITLES.has(text)) {
        rows.push(`${mark} ${text}`);
        mark = "";
      }
    }
    return rows;
  } finally {
    await tab.close();
  }
}

const COUNTED = ["01 First", "02 Second", "03 Third", "04 Fourth", "05 Fifth"];

describe("section numbers in the built app", () => {
  it.each([1280, 375])("count 01 to 05 down the sheet at %i", async (width) => {
    expect(
      await numbers(sheet, width, `sections-${String(width)}.png`),
    ).toEqual(COUNTED);
  });

  it("count 01 to 05 down a dashboard's sections", async () => {
    expect(await numbers(dashboard, 1280, "sections-dashboard.png")).toEqual(
      COUNTED,
    );
  });

  it("count 01 to 05 down a dashboard's two block stacks", async () => {
    expect(
      await numbers(twoStacks, 1280, "sections-dashboard-stacks.png"),
    ).toEqual(COUNTED);
  });

  it("count 01 to 05 down an export preview", async () => {
    expect(await numbers(preview, 1280, "sections-preview.png")).toEqual(
      COUNTED,
    );
  });
});
