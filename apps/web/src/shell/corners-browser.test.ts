// @vitest-environment node
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "@playwright/test";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The real build, loaded as index.html loads it: /brand/look.css first, the
// bundle's stylesheet after. A project's radii must win over the round
// defaults whatever that order is.
const root = fileURLToPath(new URL("../..", import.meta.url));
const origin = "http://corners.test";
const RADII = ["control", "card", "chip"] as const;
const px = (value: number) => `${String(value)}px`;
/** A look.css as look_css.py writes it, with the radii a project sets. */
const lookCss = (radii: Partial<Record<(typeof RADII)[number], number>>) =>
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
  // the order the app loads them.
  page = (await readFile(join(out, "index.html"), "utf8"))
    .replace(/<script[\s\S]*?<\/script>/g, "")
    .replace(/<link rel="modulepreload"[^>]*>/g, "");
  browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
  await browser?.close();
  if (out) await rm(out, { recursive: true, force: true });
});

async function radii(
  look: string,
  corners: "round" | null,
): Promise<Record<string, string>> {
  if (!browser) throw new Error("No browser");
  const tab: Page = await browser.newPage();
  try {
    await tab.route(`${origin}/**`, async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/") {
        await route.fulfill({ contentType: "text/html", body: page });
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
    return await tab.evaluate(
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
    );
  } finally {
    await tab.close();
  }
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
