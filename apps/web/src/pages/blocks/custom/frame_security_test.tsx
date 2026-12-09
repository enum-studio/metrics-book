import { chromium, type Browser } from "@playwright/test";
import { createServer } from "node:http";
import { once } from "node:events";
import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { startTestVite } from "../../../test-vite-server";
import { loadDespiteNetworkChanges } from "../../../test-network";
import { mountReport } from "../../../reports/host";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import CustomBlock, { blockDefinition } from ".";
import { blockPlugin } from "./bridge";
import { pageFilters } from "../../filters";
import { brandQuery, parseBrand } from "../../../shell/brand";
import { KIT, token } from "./look.fixture";
import { kitHead, lookHead, parseLook, type FrameLook } from "./look";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

function reportPolicy(): string {
  const literal = /"default-src 'none';[^"\n]+"/.exec(
    readFileSync("../api/src/spa/report-frame.ts", "utf8"),
  )?.[0];
  if (literal === undefined) throw new Error("Report frame policy missing");
  const policy: unknown = JSON.parse(literal);
  if (typeof policy !== "string")
    throw new Error("Report frame policy malformed");
  return policy;
}

it("writes the look with no script but the block's own and no external URL but the pinned fonts, in the same sandbox", async () => {
  const pinned = KIT.fonts.map((font) => font.href);
  const block = "document.body.dataset.probe = 'passed';";
  const written = blockDefinition(block, KIT);
  const parsed = new DOMParser().parseFromString(written, "text/html");
  const scripts = [...parsed.querySelectorAll("script")];
  expect(scripts).toHaveLength(1);
  expect(scripts[0]?.textContent).toContain(JSON.stringify(block));
  expect(scripts[0]?.getAttribute("src")).toBeNull();
  expect(
    [...parsed.querySelectorAll("link")].map((link) => ({
      rel: link.getAttribute("rel"),
      href: link.getAttribute("href"),
      integrity: link.getAttribute("integrity"),
      crossorigin: link.getAttribute("crossorigin"),
    })),
  ).toEqual(
    KIT.fonts.map((font) => ({
      rel: "stylesheet",
      ...font,
      crossorigin: "anonymous",
    })),
  );
  expect(
    [...parsed.querySelectorAll("*")].filter(
      (element) =>
        !["HTML", "HEAD", "META", "STYLE", "LINK", "BODY", "SCRIPT"].includes(
          element.tagName,
        ),
    ),
  ).toEqual([]);
  for (const found of written.matchAll(/(?:https?:)?\/\/[^\s"'`)]+/gu))
    expect(pinned).toContain(found[0]);
  expect(written).not.toMatch(/url\(|@import|image\(|expression\(/iu);

  const mount = mountReport(
    document.body,
    written,
    {},
    "dark",
    "Custom",
    false,
    DEFAULT_NUMBER_BRAND,
    {
      plugins: [
        blockPlugin(
          {
            filters: pageFilters(
              [],
              {},
              { today: "2026-12-07", weekStarts: "monday" },
            ),
            parameter: null,
            width: "half",
          },
          [],
          [],
        ),
      ],
    },
  );
  const policy = reportPolicy();
  const server = createServer((request, response) => {
    response.setHeader("content-type", "text/html");
    if (request.url === "/report-frame")
      response.setHeader("content-security-policy", policy);
    response.end("<!doctype html><title>Report</title><body></body>");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("No test listener");
  let browser: Browser | undefined;
  try {
    expect(mount.frame.getAttribute("sandbox")).toBe("allow-scripts");
    browser = await chromium.launch();
    const page = await browser.newPage();
    const origin = `http://127.0.0.1:${String(address.port)}`;
    const outside: string[] = [];
    page.on("request", (request) => {
      if (!request.url().startsWith(`${origin}/`)) outside.push(request.url());
    });
    // Answered here, so the test stays offline; the integrity check then
    // refuses the empty sheet, as it would any sheet but the pinned one.
    await page.route("https://cdn.jsdelivr.net/**", (route) =>
      route.fulfill({
        contentType: "text/css",
        headers: { "access-control-allow-origin": "*" },
        body: "",
      }),
    );
    await page.goto(`${origin}/report-frame`);
    const attached = page.waitForEvent("frameattached");
    await page.evaluate((source) => {
      const frame = document.createElement("iframe");
      frame.setAttribute("sandbox", "allow-scripts");
      frame.srcdoc = source;
      document.body.append(frame);
    }, mount.frame.srcdoc);
    const drawing = await attached;
    await drawing.waitForFunction(
      () => document.body.dataset.probe === "passed",
    );
    expect(
      await drawing.evaluate(() => ({
        origin: window.origin,
        surface: getComputedStyle(document.documentElement)
          .getPropertyValue("--mb-surface")
          .trim(),
      })),
    ).toEqual({ origin: "null", surface: token("light", "--mb-surface") });
    expect(outside).toEqual(pinned);
  } finally {
    mount.unmount();
    await browser?.close();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      }),
    );
  }
}, 30_000);

it("writes the kit block after the look, with no script but the block's own and no external URL but the pinned fonts, and its classes draw in the same sandbox", async () => {
  const kit = readFileSync("../../packages/kit/kit.css", "utf8");
  const pinned = KIT.fonts.map((font) => font.href);
  const block = `document.body.innerHTML = '<button class="mb-button primary">Go</button><i style="background: var(--mb-accent)"></i>'; document.body.dataset.probe = 'passed';`;
  const written = blockDefinition(block, KIT);
  const parsed = new DOMParser().parseFromString(written, "text/html");
  // The SPA's base, the look, then the kit: the core's kit.css byte for byte.
  const styles = [...parsed.querySelectorAll("style")];
  expect(styles).toHaveLength(3);
  expect(styles[1]?.textContent).toBe(
    lookHead(KIT).split("<style>")[1]?.split("</style>")[0],
  );
  expect(styles[2]?.textContent).toBe(`\n${kit}\n`);
  expect(styles.every((style) => style.parentElement?.tagName === "HEAD")).toBe(
    true,
  );
  const scripts = [...parsed.querySelectorAll("script")];
  expect(scripts).toHaveLength(1);
  expect(scripts[0]?.textContent).toContain(
    JSON.stringify(block).replaceAll("<", "\\u003c"),
  );
  expect(scripts[0]?.getAttribute("src")).toBeNull();
  expect([...parsed.querySelectorAll("link")].map((link) => link.href)).toEqual(
    pinned,
  );
  for (const found of written.matchAll(/(?:https?:)?\/\/[^\s"'`)]+/gu))
    expect(pinned).toContain(found[0]);
  expect(written).not.toMatch(
    /url\(|src\(|@import|@font-face|image\(|expression\(/iu,
  );
  // Without a look there is nothing for the kit to draw in, and no kit block.
  expect(blockDefinition(block)).not.toContain(".mb-button");

  // kitHead holds any text to the rule, so a changed kit.css that could end
  // the style or load anything fails the block instead of reaching the frame.
  for (const hostile of [
    ".a{}</style><script>parent.postMessage('owned','*')</script>",
    ".a{}</STYLE ><img src=x onerror=alert(1)>",
    ".a{background:url(https://attacker.example/leak)}",
    ".a{background:URL( 'https://attacker.example/leak' )}",
    ".a{background:image('https://attacker.example/x')}",
    ".a{background:image-set('https://attacker.example/x' 1x)}",
    ".a{background:-webkit-image-set('https://attacker.example/x' 1x)}",
    ".a{background:src('https://attacker.example/x')}",
    "@import 'https://attacker.example/x.css';",
    "@IMPORT 'x';",
    "@font-face{font-family:x;src:local(x)}",
    "@namespace x 'https://attacker.example/';",
    "@ſupports (display:grid){.a{}}",
    ".a{content:'\\3c/style\\3e'}",
    ".a{width:expression(alert(1))}",
  ])
    expect(() => kitHead(hostile), hostile).toThrow();

  const mount = mountReport(
    document.body,
    written,
    {},
    "light",
    "Custom",
    false,
    DEFAULT_NUMBER_BRAND,
    {
      plugins: [
        blockPlugin(
          {
            filters: pageFilters(
              [],
              {},
              { today: "2026-12-07", weekStarts: "monday" },
            ),
            parameter: null,
            width: "half",
          },
          [],
          [],
        ),
      ],
    },
  );
  const policy = reportPolicy();
  const server = createServer((request, response) => {
    response.setHeader("content-type", "text/html");
    if (request.url === "/report-frame")
      response.setHeader("content-security-policy", policy);
    response.end("<!doctype html><title>Report</title><body></body>");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("No test listener");
  let browser: Browser | undefined;
  try {
    expect(mount.frame.getAttribute("sandbox")).toBe("allow-scripts");
    browser = await chromium.launch();
    const page = await browser.newPage();
    const origin = `http://127.0.0.1:${String(address.port)}`;
    const outside: string[] = [];
    page.on("request", (request) => {
      if (!request.url().startsWith(`${origin}/`)) outside.push(request.url());
    });
    await page.route("https://cdn.jsdelivr.net/**", (route) =>
      route.fulfill({
        contentType: "text/css",
        headers: { "access-control-allow-origin": "*" },
        body: "",
      }),
    );
    await page.goto(`${origin}/report-frame`);
    const attached = page.waitForEvent("frameattached");
    await page.evaluate((source) => {
      const frame = document.createElement("iframe");
      frame.setAttribute("sandbox", "allow-scripts");
      frame.srcdoc = source;
      document.body.append(frame);
    }, mount.frame.srcdoc);
    const drawing = await attached;
    await drawing.waitForFunction(
      () => document.body.dataset.probe === "passed",
    );
    // The primary button fills with the accent: the kit's class draws there.
    const drawn = await drawing.evaluate(() => {
      const button = document.querySelector("button");
      const accent = document.querySelector("i");
      if (button === null || accent === null) throw new Error("Not drawn");
      return {
        origin: window.origin,
        button: getComputedStyle(button).backgroundColor,
        accent: getComputedStyle(accent).backgroundColor,
        sheets: document.styleSheets.length,
      };
    });
    expect(drawn.origin).toBe("null");
    expect(drawn.button).toBe(drawn.accent);
    // An opaque accent, not a transparent ground.
    expect(drawn.button.startsWith("rgba")).toBe(false);
    expect(outside).toEqual(pinned);
  } finally {
    mount.unmount();
    await browser?.close();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      }),
    );
  }
}, 30_000);

it("refuses a brand value or font link that could end the style, inject markup or load anything", () => {
  const escape =
    "inherit;}</style><script>parent.postMessage('owned','*')</script>";
  const hostile: [string, string][] = [
    ["--mb-surface", escape],
    ["--mb-surface", "</STYLE ><img src=x onerror=alert(1)>"],
    ["--mb-surface", "url(https://attacker.example/leak)"],
    ["--mb-surface", "image-set('https://attacker.example/x' 1x)"],
    ["--mb-surface", "expression(alert(1))"],
    ["--mb-surface", "inherit} body{background:inherit"],
    ["--mb-surface", "inherit /* swallow"],
    ["--mb-surface", "\\3c/style\\3e"],
    ["--mb-surface", "@import 'x'"],
    ["--mb-surface", "inherit\n}"],
    ["--mb-surface:inherit;}</style><script>x</script><style>", "inherit"],
    ["--surface", "inherit"],
    // A fallback can hold any function, and only a kit token may be read.
    ["--mb-surface", "var(--x, url(//x.example.com))"],
    ["--mb-surface", "var(--mb-a, red)"],
    ["--mb-surface", "var(--x)"],
    ["--mb-surface", "VAR(--mb-ink)"],
    ["--mb-surface", "ſrc(x)"],
    ["--mb-surface", "-webkit-image-set(x)"],
    ["--mb-surface", '"Inter Variable, system-ui'],
    ["--mb-surface", "'Inter Variable\", system-ui"],
    ["--mb-surface", "calc(1px + 2px"],
    ["--mb-surface", "calc(1px))"],
    // An unpaired bracket would swallow every declaration after it.
    ["--mb-surface", "red ["],
    ["--mb-surface", "]"],
    ["--mb-surface", "xvar(--mb-a)"],
  ];
  for (const [name, value] of hostile) {
    const look: FrameLook = { tokens: { light: { [name]: value } }, fonts: [] };
    expect(() => parseLook(look), `${name}: ${value}`).toThrow();
    // The writer holds every value to the same rule, so nothing that skipped
    // brand.json's parse reaches the document either.
    expect(() => lookHead(look), `${name}: ${value}`).toThrow();
    expect(() => blockDefinition("", look)).toThrow();
  }
  const fonts = [
    {
      href: "https://attacker.example/inter.css",
      integrity: KIT.fonts[0]?.integrity ?? "",
    },
    {
      href: 'https://cdn.jsdelivr.net/npm/@fontsource/inter@5.2.5/index.css" onload="alert(1)',
      integrity: KIT.fonts[0]?.integrity ?? "",
    },
    {
      href: "https://cdn.jsdelivr.net/npm/@fontsource/inter@5.2.5/../../x/index.css",
      integrity: KIT.fonts[0]?.integrity ?? "",
    },
    { href: KIT.fonts[0]?.href ?? "", integrity: 'sha256-abc" onload="x' },
  ];
  for (const font of fonts) {
    const look: FrameLook = { tokens: KIT.tokens, fonts: [font] };
    expect(() => parseLook(look), font.href).toThrow();
    expect(() => lookHead(look), font.href).toThrow();
  }
  // A project's own font file: a checked name under /brand/fonts/ and nothing
  // else, so a face can neither load another address nor end its rule.
  const face = {
    family: '"Acme Sans"',
    src: "/brand/fonts/acme-sans-regular.woff2",
    weight: "400",
    style: "normal",
  };
  const faces = [
    {
      ...face,
      src: "https://attacker.example/brand/fonts/acme-sans-400.woff2",
    },
    { ...face, src: "//attacker.example/brand/fonts/acme-sans-400.woff2" },
    { ...face, src: "/brand/fonts/../brand.json" },
    { ...face, src: "/brand/palette.css" },
    { ...face, src: "/brand/fonts/acme-sans-400.svg" },
    { ...face, src: "/brand/fonts/acme-sans-400.woff2?x=1" },
    { ...face, src: "/brand/fonts/acme%2Dsans-400.woff2" },
    { ...face, src: '/brand/fonts/acme-sans-400.woff2");}body{x:url("y' },
    { ...face, src: "/api/v1/datasets" },
    { ...face, family: "Acme Sans" },
    { ...face, family: '"Acme";}</style><script>x</script>"' },
    { ...face, family: `"${"A".repeat(65)}"` },
    { ...face, weight: "400;src:url(x)" },
    { ...face, weight: "bold" },
    { ...face, style: "oblique 10deg" },
  ];
  for (const hostile of faces) {
    const look: FrameLook = { tokens: KIT.tokens, fonts: [], faces: [hostile] };
    const shown = JSON.stringify(hostile);
    expect(() => parseLook(look), shown).toThrow();
    expect(() => lookHead(look), shown).toThrow();
    expect(() => blockDefinition("", look), shown).toThrow();
  }
  expect(() =>
    parseLook({ tokens: KIT.tokens, fonts: [], faces: Array(17).fill(face) }),
  ).toThrow();
  expect(() =>
    parseLook({ tokens: KIT.tokens, fonts: [], faces: [{ ...face, src: 1 }] }),
  ).toThrow();
  // A mode named __proto__ is an own key once JSON parses it, and is refused.
  const proto: unknown = JSON.parse(
    `{"tokens":{"__proto__":{"--mb-surface":"inherit"}},"fonts":[]}`,
  );
  expect(() => parseLook(proto)).toThrow();
  // An accepted calc() stays inside its declaration: the frame's sheet holds
  // the look's own selectors and nothing else.
  const calc: FrameLook = {
    tokens: { light: { "--mb-space-9": "calc(var(--mb-space-4) * 2 + 1px)" } },
    fonts: [],
  };
  expect(parseLook(calc)).toEqual(calc);
  const style = document.head.appendChild(document.createElement("style"));
  try {
    style.textContent =
      new DOMParser()
        .parseFromString(blockDefinition("", calc), "text/html")
        .querySelectorAll("style")[1]?.textContent ?? "";
    expect(
      [...(style.sheet?.cssRules ?? [])].map((rule) =>
        rule instanceof CSSStyleRule
          ? [rule.selectorText, rule.style.length]
          : rule.cssText,
      ),
    ).toEqual([[":root", 1]]);
  } finally {
    style.remove();
  }
});

it("fails only the custom block, drawing nothing, when brand.json's kit breaks the rule", async () => {
  const escape =
    "inherit;}</style><script>parent.postMessage('owned','*')</script>";
  const brand = (kit: unknown) =>
    parseBrand({
      name: "Acme",
      paths: {},
      locale: "en-GB",
      currency: "EUR",
      modes: ["light", "dark"],
      default_mode: "system",
      week_starts: "monday",
      density: "comfortable",
      components: {
        rail: { style: "light" },
        page: { inset: "normal" },
        kpi_tiles: { layout: "cards" },
        segmented: { style: "joined" },
        section_titles: { numbered: false },
      },
      kit,
    });
  const hostile = { tokens: { light: { "--mb-surface": escape } }, fonts: [] };
  // brand.json reads, so the rest of the SPA still draws.
  expect(brand(hostile).kit).toEqual(hostile);
  const client = new QueryClient({
    defaultOptions: { queries: { enabled: false } },
  });
  const element = document.body.appendChild(document.createElement("div"));
  const root = createRoot(element);
  const render = (kit: unknown) =>
    act(async () => {
      client.setQueryData(brandQuery.queryKey, brand(kit));
      root.render(
        <QueryClientProvider client={client}>
          <CustomBlock
            inputs={{
              code: { text: "document.body.dataset.probe = 'drawn';" },
            }}
            filters={pageFilters(
              [],
              {},
              { today: "2026-12-07", weekStarts: "monday" },
            )}
            parameter={null}
            width="half"
            theme="light"
          />
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });
  try {
    // The project's own kit passes and the block goes on to read its data.
    await render(KIT);
    expect(element.querySelector("[role=alert]")).toBeNull();
    expect(element.querySelector("[data-loading]")).not.toBeNull();
    // A kit that breaks the rule fails the block, which draws no frame.
    await render(hostile);
    expect(element.querySelector("[role=alert]")).not.toBeNull();
    expect(element.querySelector("[data-loading]")).toBeNull();
    expect(element.querySelector("iframe")).toBeNull();
    expect(element.innerHTML).not.toContain("owned");
  } finally {
    act(() => {
      root.unmount();
    });
    element.remove();
    client.clear();
  }
  expect(blockDefinition("", KIT)).not.toContain("</style><script>");
});

it("keeps the report sandbox, opaque origin and credential-free provision with the page policy unchanged", async () => {
  document.cookie = "session=host_only";
  const mount = mountReport(
    document.body,
    blockDefinition(
      "document.body.textContent = 'Custom'; document.body.dataset.width = Anfra.block.width; document.body.dataset.probe = 'passed';",
    ),
    {},
    "light",
    "Custom",
    false,
    DEFAULT_NUMBER_BRAND,
    {
      plugins: [
        blockPlugin(
          {
            filters: pageFilters(
              [],
              {},
              { today: "2026-11-24", weekStarts: "monday" },
            ),
            parameter: null,
            width: "half",
          },
          [],
          [],
        ),
      ],
    },
  );
  try {
    expect(mount.frame.getAttribute("sandbox")).toBe("allow-scripts");
    const literal = /"default-src 'none';[^"\n]+"/.exec(
      readFileSync("../api/src/spa/report-frame.ts", "utf8"),
    )?.[0];
    if (literal === undefined) throw new Error("Report frame policy missing");
    const policy: unknown = JSON.parse(literal);
    if (typeof policy !== "string")
      throw new Error("Report frame policy malformed");
    let outsideRequests = 0;
    const server = createServer((request, response) => {
      if (request.url === "/outside") {
        outsideRequests += 1;
        response.setHeader("access-control-allow-origin", "*");
      }
      response.setHeader("content-type", "text/html");
      if (request.url === "/report-frame")
        response.setHeader("content-security-policy", policy);
      response.end("<!doctype html><title>Report</title><body></body>");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error("No test listener");
    let browser: Browser | undefined;
    try {
      browser = await chromium.launch();
      const page = await browser.newPage();
      await page.context().addCookies([
        {
          name: "session",
          value: "host_only",
          url: `http://127.0.0.1:${String(address.port)}`,
        },
      ]);
      await page.goto(`http://127.0.0.1:${String(address.port)}/report-frame`);
      const attached = page.waitForEvent("frameattached");
      await page.evaluate((source) => {
        const frame = document.createElement("iframe");
        frame.name = "drawing";
        frame.setAttribute("sandbox", "allow-scripts");
        frame.srcdoc = source;
        document.body.append(frame);
      }, mount.frame.srcdoc);
      const drawing = await attached;
      await drawing.waitForFunction(
        () => document.body.dataset.probe === "passed",
      );
      expect(await drawing.evaluate(() => document.body.dataset.width)).toBe(
        "half",
      );
      expect(
        await drawing.evaluate(
          async (url) => {
            try {
              await fetch(url);
              return "sent";
            } catch (error) {
              if (!(error instanceof TypeError)) throw error;
              return "refused";
            }
          },
          `http://127.0.0.1:${String(address.port)}/outside`,
        ),
      ).toBe("refused");
      expect(outsideRequests).toBe(0);
      expect(
        await drawing.evaluate(() => {
          let cookieReadable = false;
          try {
            cookieReadable = document.cookie.includes("host_only");
          } catch (error) {
            if (
              !(error instanceof DOMException) ||
              error.name !== "SecurityError"
            )
              throw error;
          }
          return { origin: window.origin, cookieReadable };
        }),
      ).toEqual({ origin: "null", cookieReadable: false });
    } finally {
      await browser?.close();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        }),
      );
    }
    expect(mount.frame.srcdoc).not.toContain("host_only");
    expect(mount.frame.srcdoc).not.toContain('"canViewGeneratedSql":true');
    expect(mount.frame.srcdoc).not.toMatch(/"(?:cookie|token|credential)":/);
    const host = readFileSync("src/reports/host.ts", "utf8");
    expect(host).not.toMatch(/allowOrigins|allow-same-origin/);
    const component = readFileSync("src/pages/blocks/custom/index.tsx", "utf8");
    expect(component).toContain("src={framePath}");
    expect(component).not.toContain("srcDoc=");
  } finally {
    mount.unmount();
    document.cookie = "session=;max-age=0";
  }
}, 30_000);

it("requires a real click before the frame may run a declared action", async () => {
  const posted: string[] = [];
  const vite = await startTestVite({
    name: "activation-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        if (request.url === "/api/v1/actions/add_note") {
          posted.push(request.method ?? "");
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({ record_id: "note" }));
        } else if (request.url === "/activation-test") {
          response.setHeader("content-type", "text/html");
          const html = `<!doctype html><body><script type="module">
        const brand = ${JSON.stringify(DEFAULT_NUMBER_BRAND)};
        import {mountReport} from "/src/reports/host.ts";
        import {blockDefinition} from "/src/pages/blocks/custom/index.tsx";
        import {blockPlugin} from "/src/pages/blocks/custom/bridge.ts";
        const script = 'const button = document.createElement("button"); button.textContent = "Add note"; document.body.append(button); const run = async () => {try {await Anfra.block.action("add_note", {entity_key:"P-1", fields:{}}); document.body.dataset.result="posted";} catch(error) {document.body.dataset.result=error.message;} console.log("block result: " + document.body.dataset.result);}; button.onclick=async () => {const first = run(); try {await Anfra.block.action("add_note", {entity_key:"P-1", fields:{}}); document.body.dataset.second="posted";} catch(error) {document.body.dataset.second=error.message;} await first; try {await Anfra.block.action("add_note", {entity_key:"P-1", fields:{}}); document.body.dataset.third="posted";} catch(error) {document.body.dataset.third=error.message;}}; run();';
        mountReport(document.body, blockDefinition(script), {}, "light", "Actions", false, brand, {plugins:[blockPlugin({filters:{}, parameter:null, width:"full"}, [], ["add_note"])]});
      </script>`;
          void server
            .transformIndexHtml("/activation-test", html)
            .then((html) => {
              response.end(html);
            }, next);
        } else next();
      });
    },
  });
  let browser: Browser | undefined;
  try {
    const launched = await chromium.launch();
    browser = launched;
    // Every action request Chromium sends, on every attempt, counts, so an
    // action that ran on a load a network change then aborted is not lost.
    const context = await launched.newContext();
    const issued: string[] = [];
    context.on("request", (request) => {
      if (request.url().endsWith("/api/v1/actions/add_note"))
        issued.push(request.method());
    });
    const { page } = await loadDespiteNetworkChanges(
      () => context.newPage(),
      async (opened) => {
        // The block reports its first call on the console, so nothing runs in
        // the page before it: Playwright's own calls carry a user gesture.
        const result = opened.waitForEvent("console", {
          predicate: (message) => message.text().startsWith("block result: "),
        });
        await opened.goto(`${vite.origin}/activation-test`);
        return (await result).text();
      },
    );
    const frame = page.frameLocator("iframe");
    expect(await frame.locator("body").getAttribute("data-result")).toContain(
      "user activation",
    );
    expect(issued).toEqual([]);
    expect(posted).toEqual([]);
    await frame.getByRole("button", { name: "Add note" }).click();
    await frame.locator('body[data-result="posted"]').waitFor();
    await frame.locator("body[data-third]").waitFor();
    expect(await frame.locator("body").getAttribute("data-second")).toContain(
      "user activation",
    );
    expect(await frame.locator("body").getAttribute("data-third")).toContain(
      "user activation",
    );
    expect(issued).toEqual(["POST"]);
    expect(posted).toEqual(["POST"]);
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 30_000);

it("draws a report and a custom block in a frame Chromium sandboxes to allow-scripts alone, which cannot reach the page", async () => {
  // mb kit preview (stack/runner/src/metrics_book_runner/jobs/kit_preview.py)
  // takes every element of the page's main frame by where it sits, and every
  // console line of the main frame as the core's. That holds only while the
  // project's own script runs in an opaque-origin frame that cannot write
  // into the page or the host frame: allow-same-origin would let a report
  // plant its text, or its console lines, where the core's are read.
  const attempt = `document.body.dataset.probe = 'drawn';
    for (const [name, reach] of [["parent", () => parent.document.body], ["top", () => top.document.body]]) {
      try { reach().dataset.planted = "yes"; document.body.dataset[name] = "reached"; }
      catch (error) { document.body.dataset[name] = error.name; }
    }`;
  const vite = await startTestVite({
    name: "kit-preview-basis-test",
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const send = (html: string) => {
          response.setHeader("content-type", "text/html");
          void server
            .transformIndexHtml(request.url ?? "/", html)
            .then((transformed) => {
              response.end(transformed);
            }, next);
        };
        if (request.url === "/kit-basis") {
          send(
            `<!doctype html><body><iframe name="report" src="/kit-basis/report"></iframe><iframe name="block" src="/kit-basis/block"></iframe></body>`,
          );
        } else if (request.url?.startsWith("/kit-basis/")) {
          const block = request.url.endsWith("/block");
          send(`<!doctype html><body><script type="module">
        import {mountReport} from "/src/reports/host.ts";
        import {blockDefinition} from "/src/pages/blocks/custom/index.tsx";
        import {blockPlugin} from "/src/pages/blocks/custom/bridge.ts";
        const brand = ${JSON.stringify(DEFAULT_NUMBER_BRAND)};
        const attempt = ${JSON.stringify(attempt)};
        ${
          block
            ? `mountReport(document.body, blockDefinition(attempt), {}, "light", "Custom block", false, brand, {plugins:[blockPlugin({filters:{}, parameter:null, width:"full"}, [], [])]});`
            : `mountReport(document.body, "<h1>Sample</h1><script>" + attempt + "</scr" + "ipt>", {}, "light", "Sample report", false, brand);`
        }
      </script>`);
        } else next();
      });
    },
  });
  let browser: Browser | undefined;
  try {
    const launched = await chromium.launch();
    browser = launched;
    const { page } = await loadDespiteNetworkChanges(
      () => launched.newPage(),
      async (opened) => {
        await opened.goto(`${vite.origin}/kit-basis`);
        return "";
      },
    );
    for (const host of ["report", "block"]) {
      const hostFrame = page.frame({ name: host });
      if (hostFrame === null) throw new Error(`No ${host} host frame`);
      await hostFrame.waitForFunction(
        () => document.querySelectorAll("iframe").length > 0,
      );
      // The tokens Chromium parsed on every frame the core created.
      expect(
        await hostFrame.evaluate(() =>
          [...document.querySelectorAll("iframe")].map((frame) => [
            ...frame.sandbox,
          ]),
        ),
        host,
      ).toEqual([["allow-scripts"]]);
      const [project] = hostFrame.childFrames();
      if (project === undefined) throw new Error(`No ${host} frame`);
      await project.waitForFunction(() => document.body.dataset.top);
      expect(
        await project.evaluate(() => ({
          probe: document.body.dataset.probe,
          parent: document.body.dataset.parent,
          top: document.body.dataset.top,
          origin: window.origin,
        })),
        host,
      ).toEqual({
        probe: "drawn",
        parent: "SecurityError",
        top: "SecurityError",
        origin: "null",
      });
      expect(
        await hostFrame.evaluate(() => document.body.dataset.planted),
        host,
      ).toBeUndefined();
    }
    expect(await page.locator("body").getAttribute("data-planted")).toBeNull();
  } finally {
    await browser?.close();
    await vite.close();
  }
}, 30_000);
