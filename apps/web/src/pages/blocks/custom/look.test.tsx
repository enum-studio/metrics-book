import { chromium, type Browser, type Page } from "@playwright/test";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { expect, it } from "vitest";
import { startTestVite } from "../../../test-vite-server";
import { loadDespiteNetworkChanges } from "../../../test-network";
import emitted from "./look.emitted.json";
import { KIT, token } from "./look.fixture";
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

/**
 * The card's computed look, and whether its ground and shadow are the
 * project's values in mode: a probe in the frame is given the fixture's value
 * itself, so the test holds no colour literal.
 */
async function measure(page: Page, mode: "light" | "dark") {
  const drawing = page.frameLocator("iframe");
  await drawing.locator('body[data-drawn="yes"]').waitFor();
  return drawing.locator(".card").evaluate(
    (card, expected) => {
      const style = getComputedStyle(card);
      const probe = document.createElement("div");
      probe.style.backgroundColor = expected.ground;
      probe.style.boxShadow = expected.shadow;
      document.body.append(probe);
      const project = getComputedStyle(probe);
      const found = {
        dark: document.documentElement.classList.contains("dark"),
        radius: style.borderTopLeftRadius,
        size: style.fontSize,
        ground: style.backgroundColor === project.backgroundColor,
        shadow: style.boxShadow === project.boxShadow,
        motion: getComputedStyle(document.documentElement)
          .getPropertyValue("--mb-duration-short")
          .trim(),
      };
      probe.remove();
      return found;
    },
    {
      ground: token(mode, "--mb-surface"),
      shadow: token(mode, "--mb-shadow-card"),
    },
  );
}

it("resolves a block's --mb- tokens to the project's values in light and dark inside the frame", async () => {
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
        // Offline: the pinned font falls back to system-ui.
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
    expect(await measure(page, "light")).toEqual({
      dark: false,
      radius: "6px",
      size: "13px",
      ground: true,
      shadow: true,
      motion: "200ms",
    });
    // The theme toggle reaches the frame only through the bridge's apply.
    await page.evaluate(() => {
      (window as unknown as Mounted).mounted.setTheme("dark");
    });
    await page.frameLocator("iframe").locator("html.dark").waitFor();
    expect(await measure(page, "dark")).toEqual({
      dark: true,
      radius: "6px",
      size: "13px",
      ground: true,
      shadow: true,
      motion: "200ms",
    });
    await page.evaluate(() => {
      (window as unknown as Mounted).mounted.setTheme("light");
    });
    await page.frameLocator("iframe").locator("html:not(.dark)").waitFor();
    await page.emulateMedia({ reducedMotion: "reduce" });
    expect(await measure(page, "light")).toMatchObject({
      dark: false,
      ground: true,
      motion: "0ms",
    });
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 30_000);

it("writes the first mode on :root, only what dark changes under .dark, and motion stilled", () => {
  expect(token("light", "--mb-surface")).not.toBe(
    token("dark", "--mb-surface"),
  );
  expect(token("light", "--mb-shadow-card")).not.toBe(
    token("dark", "--mb-shadow-card"),
  );
  const head = lookHead(KIT);
  expect(head).toContain(`--mb-surface: ${token("light", "--mb-surface")};`);
  const dark = /\.dark\{([^}]*)\}/u.exec(head)?.[1] ?? "";
  expect(dark).toContain(`--mb-surface: ${token("dark", "--mb-surface")};`);
  expect(dark).not.toContain("--mb-radius-card");
  expect(head).toContain(
    "@media (prefers-reduced-motion: reduce){:root{--mb-duration-short: 0ms;--mb-duration-medium: 0ms;}}",
  );
  const onlyDark = lookHead({ tokens: { dark: KIT.tokens.dark }, fonts: [] });
  expect(onlyDark).toContain(
    `:root{\n--mb-page: ${token("dark", "--mb-page")};`,
  );
  expect(onlyDark).not.toContain(".dark");
  expect(parseLook(undefined)).toEqual({ tokens: {}, fonts: [] });
  expect(lookHead(parseLook(undefined))).toBe("");
  expect(parseLook(KIT)).toEqual(KIT);
});

it("lets a token read another kit token with var()", () => {
  const look = {
    tokens: {
      light: {
        "--mb-tooltip-ground": "var(--mb-ink)",
        "--mb-tooltip-ink":
          "color-mix(in srgb, var(--mb-surface) 90%, var(--mb-ink))",
      },
    },
    fonts: [],
  };
  expect(parseLook(look)).toEqual(look);
  expect(lookHead(look)).toContain("--mb-tooltip-ground: var(--mb-ink);");
});

it("accepts every name, value and font mb build can write into a frame", () => {
  // look.emitted.json is every value brand.tokens.frame() writes over every
  // pin, core palette and look choice; apps/cli/tests/dev/test_look_frame.py
  // keeps it current, so a new token shape look.ts refuses fails here.
  for (const [name, values] of Object.entries(emitted.tokens))
    for (const value of values)
      expect(() =>
        parseLook({ tokens: { light: { [name]: value } }, fonts: [] }),
      ).not.toThrow();
  expect(parseLook({ tokens: {}, fonts: emitted.fonts }).fonts).toHaveLength(
    emitted.fonts.length,
  );
  const own = parseLook({ tokens: {}, fonts: [], faces: emitted.faces });
  expect(own.faces).toHaveLength(emitted.faces.length);
  // The project's own display face, written exactly as the CLI emitted it.
  const face = emitted.faces.find(
    (face) => face.src === "/brand/fonts/acme-display-2-900-italic.otf",
  );
  if (face === undefined)
    throw new Error("No display face in look.emitted.json");
  expect(face.family).toBe('"Acme_Display-2"');
  expect(lookHead({ ...own, tokens: { light: {} } })).toContain(
    `@font-face{font-family:${face.family};src:url("${face.src}");font-weight:${face.weight};font-style:${face.style};font-display:swap}`,
  );
});
