import { chromium, type Browser, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { expect, it } from "vitest";
import { startTestVite } from "../../../test-vite-server";
import { loadDespiteNetworkChanges } from "../../../test-network";
import { KIT } from "./look.fixture";
import { lookHead, parseLook } from "./look";

// A sample block written as an agent would, only in --mb- tokens.
const SAMPLE = `const style = document.createElement("style");
style.textContent = \`
body { background: var(--mb-page); padding: var(--mb-space-4); }
.card { background: var(--mb-surface); color: var(--mb-ink); border: 1px solid var(--mb-border);
  border-radius: var(--mb-radius-card); box-shadow: var(--mb-shadow-card); padding: var(--mb-space-4);
  font-family: var(--mb-font-text); font-size: var(--mb-type-ui); line-height: var(--mb-leading-ui); max-width: 320px; }
.card h2 { font-size: var(--mb-type-heading); margin: 0 0 var(--mb-space-2); }
.figure { font-size: var(--mb-type-display); line-height: 1.1; margin: var(--mb-space-2) 0; }
.delta { color: var(--mb-better); }
.muted { color: var(--mb-ink-secondary); }
button { background: var(--mb-accent); color: var(--mb-accent-ink); border: 0; font: inherit;
  border-radius: var(--mb-radius-control); padding: var(--mb-space-2) var(--mb-space-4); margin-top: var(--mb-space-4); }\`;
document.head.append(style);
const card = document.createElement("section");
card.className = "card";
card.innerHTML = '<h2>Net sales</h2><div class="muted">Last 28 days</div><div class="figure">EUR 412,880</div><div class="delta">+6.2% on the 28 days before</div><button>Open report</button>';
document.body.append(card);
document.body.dataset.drawn = "yes";`;

type Mounted = { mounted: { setTheme: (theme: string) => void } };

async function measure(page: Page) {
  const drawing = page.frameLocator("iframe");
  await drawing.locator('body[data-drawn="yes"]').waitFor();
  return drawing.locator(".card").evaluate((card) => {
    const style = getComputedStyle(card);
    return {
      dark: document.documentElement.classList.contains("dark"),
      radius: style.borderTopLeftRadius,
      size: style.fontSize,
      ground: style.backgroundColor,
      shadow: style.boxShadow,
      motion: getComputedStyle(document.documentElement)
        .getPropertyValue("--mb-motion-short")
        .trim(),
    };
  });
}

it("resolves a block's --mb- tokens to the project's values in light and dark inside the frame", async () => {
  const shots = process.env.MB_CUSTOM_LOOK_SHOTS;
  const vite = await startTestVite({
    name: "custom-look-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url !== "/custom-look-test") {
          next();
          return;
        }
        response.setHeader("content-type", "text/html");
        const html = `<!doctype html><body><script type="module">
        import {mountReport} from "/src/reports/host.ts";
        import {blockDefinition} from "/src/pages/blocks/custom/index.tsx";
        import {blockPlugin} from "/src/pages/blocks/custom/bridge.ts";
        import {KIT} from "/src/pages/blocks/custom/look.fixture.ts";
        const brand = ${JSON.stringify(DEFAULT_NUMBER_BRAND)};
        const script = ${JSON.stringify(SAMPLE).replaceAll("<", "\\u003c")};
        window.mounted = mountReport(document.body, blockDefinition(script, KIT), {}, "light", "Look", false, brand, {plugins:[blockPlugin({filters:{}, parameter:null, width:"half"}, [], [])]});
        window.mounted.frame.style.cssText = "width:420px;height:300px;border:0";
      </script>`;
        void server
          .transformIndexHtml("/custom-look-test", html)
          .then((html) => {
            response.end(html);
          }, next);
      });
    },
  });
  let browser: Browser | undefined;
  try {
    const launched = await chromium.launch();
    browser = launched;
    const { page } = await loadDespiteNetworkChanges(
      async () => {
        const opened = await launched.newPage();
        // Offline unless shooting: the pinned font falls back to system-ui.
        if (!shots)
          await opened.route("https://cdn.jsdelivr.net/**", (route) =>
            route.abort(),
          );
        return opened;
      },
      async (opened) => {
        await opened.goto(`${vite.origin}/custom-look-test`);
        await opened
          .frameLocator("iframe")
          .locator('body[data-drawn="yes"]')
          .waitFor();
      },
    );
    expect(await measure(page)).toEqual({
      dark: false,
      radius: "6px",
      size: "13px",
      ground: "rgb(255, 255, 255)",
      shadow: "rgba(0, 0, 0, 0.16) 0px 4px 12px 0px",
      motion: "200ms",
    });
    if (shots) {
      mkdirSync(shots, { recursive: true });
      await page.locator("iframe").screenshot({ path: `${shots}/light.png` });
    }
    // The theme toggle reaches the frame only through the bridge's apply.
    await page.evaluate(() => {
      (window as unknown as Mounted).mounted.setTheme("dark");
    });
    await page.frameLocator("iframe").locator("html.dark").waitFor();
    expect(await measure(page)).toEqual({
      dark: true,
      radius: "6px",
      size: "13px",
      ground: "rgb(25, 30, 34)",
      shadow: "rgba(0, 0, 0, 0.5) 0px 4px 12px 0px",
      motion: "200ms",
    });
    if (shots)
      await page.locator("iframe").screenshot({ path: `${shots}/dark.png` });
    await page.evaluate(() => {
      (window as unknown as Mounted).mounted.setTheme("light");
    });
    await page.frameLocator("iframe").locator("html:not(.dark)").waitFor();
    await page.emulateMedia({ reducedMotion: "reduce" });
    expect(await measure(page)).toMatchObject({
      dark: false,
      ground: "rgb(255, 255, 255)",
      motion: "0ms",
    });
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 30_000);

it("writes the first mode on :root, only what dark changes under .dark, and motion stilled", () => {
  const head = lookHead(KIT);
  expect(head).toContain("--mb-surface: #ffffff;");
  const dark = /\.dark\{([^}]*)\}/u.exec(head)?.[1] ?? "";
  expect(dark).toContain("--mb-surface: #191e22;");
  expect(dark).not.toContain("--mb-radius-card");
  expect(head).toContain(
    "@media (prefers-reduced-motion: reduce){:root{--mb-motion-short: 0ms;--mb-motion-medium: 0ms;}}",
  );
  const onlyDark = lookHead({ tokens: { dark: KIT.tokens.dark }, fonts: [] });
  expect(onlyDark).toContain(":root{\n--mb-page: #111416;");
  expect(onlyDark).not.toContain(".dark");
  expect(parseLook(undefined)).toEqual({ tokens: {}, fonts: [] });
  expect(lookHead(parseLook(undefined))).toBe("");
  expect(parseLook(KIT)).toEqual(KIT);
});
