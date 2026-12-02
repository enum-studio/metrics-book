import { SAMPLE_DAY } from "./records-sample.ts";
// Screenshots every route of the spec's table at 1920, 1280, 768 and 375 px
// (wide monitor, laptop, tablet, phone), in light and
// dark, into test-results/check-ui/. It starts the api from this checkout's
// source on throwaway Postgres, Cerbos and anfra (check-ui-stack.ts), serving
// the built SPA (run `build` first) under the api's own headers, and signs in
// through the dev sign-in. Fails where the router and the spec's table differ,
// on a console error (a refused script or style among them), a failed request,
// a page that ends on another path, an error, empty or loading state, a sideways
// scroll, or text under its contrast floor. Handled preview 503s may stand;
// CANNOT_LOAD and MAY_BE_EMPTY name the other
// exceptions. `--grep <pattern>` shoots only the routes whose path or sample
// address matches.
import api from "../../api/openapi.json" with { type: "json" };
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium } from "@playwright/test";
import type {
  Page,
  Request,
  Response as BrowserResponse,
} from "@playwright/test";
import { QueryClient } from "@tanstack/react-query";
import { tsImport } from "tsx/esm/api";
import { createServer } from "vite";
import { queryLimitWaitMs, watchFailures } from "./check-ui-errors.ts";
import {
  cardOverflows,
  declaredDimensions,
  shotFileProblems,
} from "./check-ui-shots.ts";
import type * as StackModule from "./check-ui-stack.ts";
import {
  CANNOT_LOAD,
  MAY_BE_EMPTY,
  mayBeEmpty,
  unexpectedEmptySelector,
  routePaths,
  routeTableProblems,
  shotName,
  SPEC_ROUTES,
} from "./spec-routes.ts";

const WEB = fileURLToPath(new URL("..", import.meta.url));
const OUT = join(WEB, "test-results/check-ui");
const SIZES = [
  { width: 1920, height: 1080 },
  { width: 1280, height: 800 },
  { width: 768, height: 1024 },
  { width: 375, height: 812 },
] as const;
const SCHEMES = ["light", "dark"] as const;
/**
 * How long the network stays silent before a page counts as settled. Longer
 * than the longest gap between TanStack Query's retries (4 s), so a late
 * failure or an error state after the last retry is seen.
 */
const QUIET_MS = 5_000;
/** How long a page has to settle, and any one browser step to finish, on a loaded machine. */
const STEP_MS = 60_000;
/** How long one shot may take. page.evaluate has no timeout, so a stuck page would otherwise stop the run. */
const SHOT_MS = 3 * STEP_MS;
const NOT_DONE = `not done in ${String(SHOT_MS / 1000)} s`;
/** Pages open at once, since each mostly waits out QUIET_MS. Few, to stay under the api's limit of 60 queries a minute per person. */
const AT_ONCE = 3;

/** The address each route is shot at: a sample from the template wherever the route takes a parameter. */
const SAMPLES: Readonly<Record<string, string>> = {
  "/catalog/metrics/$dataset/$metric":
    "/catalog/metrics/ecommerce_sales/total_net_sales_excl_vat",
  "/catalog/metrics/$dataset/$metric/values":
    "/catalog/metrics/ecommerce_sales/total_net_sales_excl_vat/values",
  "/catalog/metrics/$dataset/$metric/budget":
    "/catalog/metrics/ecommerce_sales/total_net_sales_excl_vat/budget",
  "/catalog/data-sources/$source":
    "/catalog/data-sources/source%3Asample_ecommerce",
  "/catalog/reverse-etl/$sync":
    "/catalog/reverse-etl/customer_marketing_preferences",
  "/catalog/datasets/$name": "/catalog/datasets/ecommerce_sales",
  "/catalog/reports/$":
    "/catalog/reports/fixtures/ecommerce/executive/flash.html",
  "/catalog/lineage/$node":
    "/catalog/lineage/stg_orders_base__sample_ecommerce_order_lines",
  "/catalog/terms/$name": "/catalog/terms/attribution",
  "/questions/$id": "/questions/00000000-0000-4000-8000-000000000000",
  "/search": "/search?q=net%20sales",
  "/reports/$": "/reports/fixtures/ecommerce/executive/flash.html",
  "/pages/$": "/pages/operations/orders",
  "/book/areas/$area": "/book/areas/sales",
};

function addressOf(route: string): string {
  const sample = SAMPLES[route];
  if (sample !== undefined) return sample;
  if (route.includes("$"))
    throw new Error(
      `Add a sample address for ${route} to SAMPLES in scripts/check-ui.ts`,
    );
  return route;
}

function isRouterFactory(
  value: unknown,
): value is (client: QueryClient) => unknown {
  return typeof value === "function";
}

/** The router's own route table, loaded as the app loads it. */
async function declaredRoutes(): Promise<string[]> {
  const vite = await createServer({
    root: WEB,
    logLevel: "error",
    server: { middlewareMode: true },
    appType: "custom",
  });
  try {
    const loaded: unknown = await vite.ssrLoadModule("/src/router.tsx");
    const startRouter: unknown =
      typeof loaded === "object" && loaded !== null
        ? Reflect.get(loaded, "createAppRouter")
        : undefined;
    if (!isRouterFactory(startRouter))
      throw new Error("src/router.tsx exports no createAppRouter");
    const router: unknown = Reflect.apply(startRouter, undefined, [
      new QueryClient(),
    ]);
    return routePaths(router);
  } finally {
    await vite.close();
  }
}

/**
 * Text whose contrast with its ground is under WCAG's floor: 4.5:1, or 3:1 for
 * large text. Reads SVG text's fill, a field's value or placeholder, and every
 * ancestor's opacity. AGENTS.md (Check) lists what it cannot see. Runs in the page.
 */
function lowContrast(): string[] {
  type Rgba = [number, number, number, number];
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (context === null)
    throw new Error("The page has no 2d canvas to read colours with");
  // The browser resolves any CSS colour (hex, oklch, color-mix) by painting it.
  const rgba = (color: string): Rgba => {
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    const [r = 0, g = 0, b = 0, a = 0] = context.getImageData(0, 0, 1, 1).data;
    return [r, g, b, a / 255];
  };
  const over = (top: Rgba, bottom: Rgba): Rgba => {
    const below = bottom[3] * (1 - top[3]);
    const alpha = top[3] + below;
    if (alpha === 0) return [0, 0, 0, 0];
    const mix = (i: 0 | 1 | 2) => (top[i] * top[3] + bottom[i] * below) / alpha;
    return [mix(0), mix(1), mix(2), alpha];
  };
  // Under a page that paints no background of its own (the api's own sign-in,
  // consent and device pages) lies the browser's canvas, in the root's colour
  // scheme: a probe in the root resolves it.
  const probe = document.createElement("div");
  probe.style.backgroundColor = "Canvas";
  document.documentElement.append(probe);
  const canvasColor = rgba(getComputedStyle(probe).backgroundColor);
  probe.remove();
  // The text's pixel and the pixel beside it, built outward from the element:
  // each ancestor paints its background under both, then fades both together.
  const composited = (element: Element, ink: Rgba): [Rgba, Rgba] => {
    let fore = ink;
    let back: Rgba = [0, 0, 0, 0];
    for (let at: Element | null = element; at !== null; at = at.parentElement) {
      const style = getComputedStyle(at);
      const fill = rgba(style.backgroundColor);
      const opacity = Number(style.opacity);
      fore = over(fore, fill);
      back = over(back, fill);
      fore[3] *= opacity;
      back[3] *= opacity;
    }
    return [over(fore, canvasColor), over(back, canvasColor)];
  };
  const faded = (element: Element): boolean => {
    for (let at: Element | null = element; at !== null; at = at.parentElement)
      if (Number(getComputedStyle(at).opacity) === 0) return true;
    return false;
  };
  const luminance = (color: Rgba) => {
    const linear = (channel: number) => {
      const value = channel / 255;
      return value <= 0.04045
        ? value / 12.92
        : ((value + 0.055) / 1.055) ** 2.4;
    };
    return (
      0.2126 * linear(color[0]) +
      0.7152 * linear(color[1]) +
      0.0722 * linear(color[2])
    );
  };
  // What the element shows, in what colour. A field draws no text node: its
  // value, or else its placeholder in that pseudo-element's colour.
  const noText = [
    "checkbox",
    "color",
    "file",
    "hidden",
    "image",
    "radio",
    "range",
  ];
  const shown = (element: Element, style: CSSStyleDeclaration) => {
    const paint = element instanceof SVGElement ? style.fill : style.color;
    if (element instanceof HTMLSelectElement)
      return { text: element.selectedOptions[0]?.text ?? "", paint };
    if (
      element instanceof HTMLTextAreaElement ||
      (element instanceof HTMLInputElement && !noText.includes(element.type))
    )
      return element.value !== ""
        ? { text: element.value, paint }
        : {
            text: element.placeholder,
            paint: getComputedStyle(element, "::placeholder").color,
          };
    const text = [...element.childNodes]
      .filter((node) => node.nodeType === Node.TEXT_NODE)
      .map((node) => node.textContent ?? "")
      .join("");
    return { text, paint };
  };
  const failures: string[] = [];
  for (const element of document.body.querySelectorAll("*")) {
    const style = getComputedStyle(element);
    const { text, paint } = shown(element, style);
    if (
      text.trim() === "" ||
      element.getClientRects().length === 0 ||
      style.visibility === "hidden" ||
      faded(element) ||
      // SVG text with no fill paints nothing, and a gradient has no one colour.
      paint === "none" ||
      paint.startsWith("url(")
    )
      continue;
    const [r, g, b, a] = rgba(paint);
    const ink: Rgba = [
      r,
      g,
      b,
      element instanceof SVGElement ? a * Number(style.fillOpacity) : a,
    ];
    const [fore, back] = composited(element, ink);
    const [light, dark] = [luminance(fore), luminance(back)].sort(
      (x, y) => y - x,
    );
    const ratio = ((light ?? 0) + 0.05) / ((dark ?? 0) + 0.05);
    const size = parseFloat(style.fontSize);
    const floor =
      size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700)
        ? 3
        : 4.5;
    if (ratio < floor)
      failures.push(
        `"${text.trim().slice(0, 40)}" is ${ratio.toFixed(2)}:1, under ${String(floor)}:1`,
      );
  }
  return failures;
}

/** The text of each element the selector matches that is on the page to see. Runs in the page. */
function visibleTexts(selector: string): string[] {
  return [...document.querySelectorAll(selector)]
    .filter(
      (element) =>
        element.getClientRects().length > 0 &&
        getComputedStyle(element).visibility !== "hidden",
    )
    .map((element) => element.textContent.trim().slice(0, 80));
}

/** Starts counting the page's requests; the function it returns waits for QUIET_MS without one, and throws after STEP_MS. */
function watchNetwork(page: Page): () => Promise<void> {
  const open = new Set<Request>();
  let last = Date.now();
  page.on("request", (request) => {
    open.add(request);
    last = Date.now();
  });
  const done = (request: Request) => {
    open.delete(request);
    last = Date.now();
  };
  // Headers close the wait: an unread body or a stream may never finish.
  // A visible Loading state still fails the shot.
  page.on("response", (response) => {
    done(response.request());
  });
  page.on("requestfinished", done);
  page.on("requestfailed", done);
  return async () => {
    const deadline = Date.now() + STEP_MS;
    while (open.size > 0 || Date.now() - last < QUIET_MS) {
      if (Date.now() > deadline)
        throw new Error(
          `the network did not go quiet in ${String(STEP_MS / 1000)} s: ${[...open].map((request) => new URL(request.url()).pathname).join(", ") || "requests keep starting"}`,
        );
      await page.waitForTimeout(100);
    }
  };
}

const USAGE = "usage: check:ui [--grep <pattern>] [--anonymous] [--help]";

/** Prints how it was used wrongly and exits 2, as every command does. */
function usageError(message: string): never {
  console.error(`${message}\n${USAGE}`);
  process.exit(2);
}

function grepPattern(): RegExp | undefined {
  try {
    const { values } = parseArgs({
      // pnpm hands a script's own "--" on with its arguments.
      args: process.argv.slice(2).filter((argument) => argument !== "--"),
      options: {
        grep: { type: "string" },
        anonymous: { type: "boolean" },
        help: { type: "boolean" },
      },
    });
    if (values.help) {
      console.log(USAGE);
      process.exit(0);
    }
    return values.grep === undefined ? undefined : new RegExp(values.grep);
  } catch (error) {
    return usageError(String(error));
  }
}

/** The pattern's routes, the whole table without one; exits 2 when it matches none. */
function selectedRoutes(): readonly string[] {
  const grep = grepPattern();
  if (grep === undefined) return SPEC_ROUTES;
  const routes = SPEC_ROUTES.filter(
    (route) => grep.test(route) || grep.test(addressOf(route)),
  );
  if (routes.length === 0)
    usageError(
      `--grep ${grep.source} matches none of the spec's routes:\n${SPEC_ROUTES.join("\n")}`,
    );
  return routes;
}

const anonymous = process.argv.includes("--anonymous");
const routes = selectedRoutes().filter(
  (route) =>
    !anonymous ||
    route === "/settings" ||
    /^(?:\/catalog|\/search|\/reports)/.test(route),
);
// The helpers honor DATABASE_URL: never create or seed the UI database on
// a server outside this checkout's throwaway stack.
if (process.env.DATABASE_URL !== undefined) {
  console.error(
    "DATABASE_URL is set, so check:ui would use that server instead of its throwaway one: unset it and run again",
  );
  process.exit(1);
}
const tableProblems = routeTableProblems(await declaredRoutes());
if (tableProblems.length > 0) {
  console.error(tableProblems.join("\n"));
  process.exit(1);
}
if (!existsSync(join(WEB, "dist/index.html"))) {
  console.error(
    "dist/index.html is missing: run pnpm --filter @metrics-book/web build first",
  );
  process.exit(1);
}

// The stack imports the api's sources, whose .js paths only tsx resolves. Only
// it goes through tsx: tsx's renaming helper would break the functions this
// file hands page.evaluate.
const { startStack } = (await tsImport(
  "./check-ui-stack.ts",
  import.meta.url,
)) as typeof StackModule;
await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });
const browser = await chromium.launch({
  handleSIGINT: false,
  handleSIGTERM: false,
});
const failures: string[] = [];
const expectedFiles = new Set<string>();
const startingStack = startStack(
  join(WEB, "dist"),
  undefined,
  anonymous,
  routes.includes("/admin/ops"),
  "check_ui",
);
let closing: Promise<void> | undefined;
const close = () =>
  (closing ??= (async () => {
    try {
      await browser.close();
    } finally {
      await (await startingStack).close();
    }
  })());
// Stopped from outside, it still stops its anfra, which would hold 2 GB.
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    const exit = () => process.exit(130);
    close().then(exit, (error: unknown) => {
      console.error(error);
      process.exit(1);
    });
  });
const stack = await startingStack;
if (
  anonymous &&
  (await readFile(stack.apiLog, "utf8")).split(
    "Anonymous public demo access is enabled; viewer configuration and nonempty catalog with shipped sample template labels checked",
  ).length !== 2
)
  failures.push("The anonymous startup notice must appear once");

/**
 * The screens of a page that only open on a tap: the phone's navigation sheet and
 * a dimension list. The open list must not widen the page.
 */
async function phoneStates(
  page: Page,
  name: string,
  dimensions: readonly string[],
): Promise<string[]> {
  const failures: string[] = [];
  expectedFiles.add(`${name}-sheet.png`);
  await page.getByRole("button", { name: "Open the navigation" }).click();
  await page.getByRole("dialog", { name: "Navigation" }).waitFor();
  const sheet = join(OUT, `${name}-sheet.png`);
  await page.screenshot({ path: sheet });
  console.log(sheet);
  await page.keyboard.press("Escape");
  await page
    .getByRole("dialog", { name: "Navigation" })
    .waitFor({ state: "hidden" });
  if (dimensions.length === 0) return failures;
  expectedFiles.add(`${name}-dropdown.png`);
  const add = page.locator("[data-filter-add]");
  await add.click();
  for (const dimension of dimensions) {
    if ((await page.locator(`[data-filter-option=${dimension}]`).count()) === 0)
      failures.push(`${name}: missing declared dimension filter: ${dimension}`);
  }
  if (failures.length > 0) return failures;
  await page.locator(`[data-filter-option=${dimensions[0] ?? ""}]`).click();
  // On a phone the popover is a <dialog class="pop"> with no role attribute,
  // so the panel is found by its class, not by [role=dialog].
  await page.waitForFunction(
    () => document.querySelector(".pop [role=status]") === null,
  );
  if ((await page.locator(".pop input[type=checkbox]").count()) === 0)
    failures.push(`${name}: the open dimension list offers no values`);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  if (overflow > 0)
    failures.push(
      `${name}: the open dimension list scrolls sideways by ${String(overflow)}px`,
    );
  const list = join(OUT, `${name}-dropdown.png`);
  await page.screenshot({ path: list });
  console.log(list);
  return failures;
}

async function shoot(
  route: string,
  viewport: { width: number; height: number },
  colorScheme: (typeof SCHEMES)[number],
  sample?: string,
): Promise<string[]> {
  const failures: string[] = [];
  // Every shot starts with the test person's whole allowance, so a full run
  // stays inside the limits it checks without changing or exempting them; a
  // screen that alone spends more than one person's minute still gets its 429.
  await stack.freshAllowance();
  const baseName = `${shotName(route)}${sample === undefined ? "" : `_${shotName(sample).replace(/[^a-z0-9_]/gu, "_")}`}`;
  const name = `${baseName}-${String(viewport.width)}-${colorScheme}`;
  expectedFiles.add(`${name}.png`);
  const context = await browser.newContext({
    baseURL: stack.baseURL,
    viewport,
    colorScheme,
    storageState: stack.storageState,
  });
  context.setDefaultTimeout(STEP_MS);
  const page = await context.newPage();
  if (route === "/pages/$")
    await page.clock.setFixedTime(new Date(`${SAMPLE_DAY}T12:00:00Z`));
  const answers: { shell?: BrowserResponse; page?: BrowserResponse } = {};
  page.on("response", (response) => {
    const path = new URL(response.url()).pathname;
    if (path === "/api/v1/shell") answers.shell = response;
    if (path.startsWith("/api/v1/pages/")) answers.page = response;
  });
  const catalogRequests: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (/^\/api\/v1\/(?:catalog\/tree|terms\/|datasets\/)/.test(path))
      catalogRequests.push(path);
  });
  const settled = watchNetwork(page);
  const excusedFailures = watchFailures(page, route, name, failures);
  const stuck = setTimeout(() => {
    failures.push(`${name}: ${NOT_DONE}`);
    void context.close();
  }, SHOT_MS);
  try {
    const address =
      route === "/consent"
        ? await stack.consent()
        : (sample ?? addressOf(route));
    await page.goto(address);
    await settled();
    if (sample === `/pages/operations/${String(stack.orderKey)}`) {
      await page.locator("[data-record] summary").first().click();
      await page.getByText("Version 1", { exact: false }).waitFor();
    }
    if (route === "/pages/$" && sample === undefined && viewport.width < 1024) {
      const layout = await page
        .locator(".data-table .data-row")
        .first()
        .evaluate((row) => getComputedStyle(row).display);
      if (layout !== "grid")
        failures.push(`${name}: the table did not become cards`);
    }
    if (!anonymous && !["/sign-in", "/consent", "/device"].includes(route)) {
      // The workspace and settings rails differ; both sit in the signed-in shell.
      await page
        .locator('[data-shell="signed-in"]')
        .waitFor({ state: "attached" });
      if (viewport.width >= 1024)
        await page
          .locator('aside[aria-label="Navigation"]')
          .waitFor({ state: "visible" });
    }
    if (anonymous) {
      if (
        (await page
          .getByText("Public demo with sample data")
          .filter({ visible: true })
          .count()) !== 1
      )
        failures.push(`${name}: missing public demo notice`);
      if ((await page.locator('a[href="/sign-in"]').count()) !== 0)
        failures.push(`${name}: shows a Sign in link`);
      if (
        (await page
          .locator(
            'aside a[href^="/admin"], aside a[href^="/settings/"], dialog a[href^="/admin"], dialog a[href^="/settings/"]',
          )
          .count()) !== 0
      )
        failures.push(`${name}: shows a private navigation link`);
      // On a phone the toggle is in the drawer.
      const drawer = page.getByRole("button", { name: "Open the navigation" });
      if (await drawer.isVisible()) await drawer.click();
      await page.getByRole("button", { name: /Switch to .* mode/ }).click();
      if ((await page.getByRole("dialog").count()) !== 0)
        await page
          .getByRole("button", { name: "Close the navigation" })
          .click();
      if (!(await page.evaluate(() => localStorage.getItem("mb-demo-theme"))))
        failures.push(`${name}: theme was not kept in browser storage`);
      // Links and buttons fade between themes; end the fade so their colours land.
      await page.evaluate(() => {
        for (const each of document.getAnimations())
          if (each instanceof CSSTransition) each.finish();
      });
    }
    if ((await page.evaluate(visibleTexts, "h1")).every((text) => text === ""))
      failures.push(`${name}: no visible h1`);
    for (const loading of await page.evaluate(visibleTexts, "[data-loading]"))
      failures.push(
        `${name}: still shows Loading after settling: "${loading}"`,
      );
    if (route.startsWith("/catalog/terms")) {
      const expected = route === "/catalog/terms" ? 1 : 2;
      if (catalogRequests.length !== expected)
        failures.push(
          `${name}: expected ${String(expected)} catalog requests, got ${String(catalogRequests.length)}: ${catalogRequests.join(", ")}`,
        );
    }
    if (route === "/catalog/terms" && viewport.width === 375) {
      const stacked = await page.evaluate(() => {
        const cells = [
          ...document.querySelectorAll("main dl > div:first-child > *"),
        ]
          .map((cell) => cell.getBoundingClientRect())
          .filter((box) => box.height > 0);
        return (
          cells.length > 0 &&
          cells.every(
            (box, index) =>
              index === 0 || box.top >= (cells[index - 1]?.bottom ?? 0) - 1,
          )
        );
      });
      if (!stacked) failures.push(`${name}: term rows do not stack on a phone`);
    }
    const requested = new URL(address, stack.baseURL).pathname;
    const ended = new URL(page.url()).pathname;
    if (ended !== requested)
      failures.push(
        `${name}: asked for ${requested} and ended on ${ended}, so the screen itself was not shot`,
      );
    for (const alert of await page.evaluate(visibleTexts, "[role=alert]"))
      if (CANNOT_LOAD[route]?.allowErrorState !== true)
        failures.push(
          `${name}: shows an error state not allowed by CANNOT_LOAD: "${alert}"`,
        );
      else if (excusedFailures() === 0)
        failures.push(
          `${name}: shows an error state with no CANNOT_LOAD request behind it: "${alert}"`,
        );
    if (!mayBeEmpty(route, excusedFailures()))
      for (const empty of await page.evaluate(
        visibleTexts,
        unexpectedEmptySelector(route),
      ))
        failures.push(
          `${name}: shows an empty state on a route the seed has data for: "${empty}". Seed it, or list the route in MAY_BE_EMPTY in scripts/spec-routes.ts with the reason`,
        );
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    if (overflow > 0)
      failures.push(`${name}: scrolls sideways by ${String(overflow)}px`);
    if (route === "/book") {
      const book = await page.evaluate(() => ({
        cards: document.querySelectorAll("[data-area-card]").length,
        values: [
          ...document.querySelectorAll("[data-area-card] [data-guide-value]"),
        ].filter((value) => value.textContent.trim() !== "No value").length,
      }));
      if (book.cards === 0)
        failures.push(`${name}: renders no area card on the book`);
      else if (book.values === 0)
        failures.push(
          `${name}: renders no headline value on the book (every one reads "No value")`,
        );
    }
    if (route === "/book")
      for (const problem of cardOverflows(
        await page.evaluate(() =>
          [...document.querySelectorAll("[data-area-card]")].map((card) => ({
            name: card.getAttribute("data-area-card") ?? "",
            // The card's content box: its own padding and border do not count.
            right: (() => {
              const style = getComputedStyle(card);
              return (
                card.getBoundingClientRect().right -
                (Number.parseFloat(style.paddingRight) || 0) -
                (Number.parseFloat(style.borderRightWidth) || 0)
              );
            })(),
            inner: [...card.querySelectorAll("*")]
              .filter((item) => item.getBoundingClientRect().width > 0)
              .map((item) => ({
                text: item.textContent.trim().slice(0, 40),
                right: item.getBoundingClientRect().right,
              })),
          })),
        ),
      ))
        failures.push(`${name}: ${problem}`);
    for (const low of await page.evaluate(lowContrast))
      failures.push(`${name}: ${low}`);
    // Data tables are cards on a phone and table rows on a wide screen. The
    // orders page holds one; the guides no longer hold a reading list.
    if (
      route === "/pages/$" &&
      sample === undefined &&
      (viewport.width < 1024 || viewport.width === 1920)
    ) {
      const expected = viewport.width < 1024 ? "grid" : "table-row";
      const displays = await page
        .locator(".data-table .data-row")
        .evaluateAll((rows) =>
          rows.map((row) => getComputedStyle(row).display),
        );
      if (
        displays.length === 0 ||
        displays.some((display) => display !== expected)
      )
        failures.push(
          `${name}: data tables must use ${expected} layout, saw ${displays.join(", ")}`,
        );
    }
    const path = join(OUT, `${name}.png`);
    await page.screenshot({ path, fullPage: true });
    console.log(path);
    if (route === "/pages/$" && sample === undefined) {
      expectedFiles.add(`${name}-drawer.png`);
      await page
        .locator(".data-table")
        .getByRole("button", { name: "Add order note", exact: true })
        .first()
        .click();
      await page
        .getByRole("dialog", { name: "Add order note", exact: true })
        .waitFor();
      for (const low of await page.evaluate(lowContrast))
        failures.push(`${name}-drawer: ${low}`);
      if (
        await page.evaluate(
          () => document.documentElement.scrollWidth > window.innerWidth,
        )
      )
        failures.push(`${name}-drawer: scrolls sideways`);
      const drawer = join(OUT, `${name}-drawer.png`);
      await page.screenshot({ path: drawer });
      console.log(drawer);
      await page
        .getByRole("dialog", { name: "Add order note", exact: true })
        .getByRole("button", { name: "Close", exact: true })
        .click();
    }
    if (route === "/pages/$" && viewport.width === 375) {
      if (answers.shell === undefined || answers.page === undefined)
        throw new Error(
          "The screenshot did not receive the shell and page declarations",
        );
      const shell: unknown = await answers.shell.json();
      const declaration: unknown = await answers.page.json();
      failures.push(
        ...(await phoneStates(
          page,
          name,
          declaredDimensions(shell, declaration),
        )),
      );
    }
  } catch (error) {
    failures.push(`${name}: ${String(error)}`);
  } finally {
    clearTimeout(stuck);
    await context.close();
  }
  return failures;
}

const shots = routes.flatMap((route) =>
  [
    undefined,
    ...(route === "/catalog" ? ["/catalog?area=sales"] : []),
    ...(route === "/pages/$"
      ? [
          "/pages/management/overview",
          `/pages/operations/${String(stack.orderKey)}`,
          "/pages/guides/how-the-shop-makes-money",
        ]
      : []),
    ...(route === "/catalog/terms/$name"
      ? ["/catalog/terms/contribution_margin_ladder"]
      : route === "/catalog/metrics/$dataset/$metric"
        ? ["/catalog/metrics/ecommerce_sales/average_order_value_excl_vat"]
        : []),
    ...(route === "/catalog/metrics/$dataset/$metric/values"
      ? [
          "/catalog/metrics/ecommerce_sales/total_net_sales_excl_vat/values?period=7d&breakdown=none",
          "/catalog/metrics/ecommerce_sales/total_net_sales_excl_vat/values?period=28d&breakdown=channel&lines=true",
          "/catalog/metrics/ecommerce_returns/return_rate_items/values?period=28d&breakdown=none",
          "/catalog/metrics/ecommerce_customers/repeat_purchase_rate_within_365_days/values?period=90d&breakdown=none",
          "/catalog/metrics/ecommerce_customers/average_365_day_net_sales_per_new_customer_excl_vat/values?period=90d&breakdown=none",
        ]
      : []),
  ].flatMap((sample) =>
    SIZES.flatMap((viewport) =>
      SCHEMES.map((colorScheme) => ({ route, viewport, colorScheme, sample })),
    ),
  ),
);
const waiting = [...shots];
const failed: {
  shot: (typeof shots)[number];
  failures: string[];
  retryAt: number | undefined;
}[] = [];
try {
  if (anonymous) {
    const context = await browser.newContext({ baseURL: stack.baseURL });
    let checked = 0;
    try {
      for (const [path, operations] of Object.entries(api.paths)) {
        if (
          !path.startsWith("/api/v1/admin/") &&
          !path.startsWith("/api/v1/me/")
        )
          continue;
        for (const method of Object.keys(operations)) {
          if (!["get", "post", "put", "patch", "delete"].includes(method))
            continue;
          const response = await context.request.fetch(
            path.replace(/\{[^}]+\}/gu, "missing"),
            { method: method.toUpperCase() },
          );
          if (response.status() !== 401)
            failures.push(
              `${method} ${path}: anonymous answered ${String(response.status())}, expected 401`,
            );
          await response.dispose();
          checked += 1;
        }
      }
    } finally {
      await context.close();
    }
    console.log(`${String(checked)} private API operations checked as 401`);
  }
  await Promise.all(
    Array.from({ length: AT_ONCE }, async () => {
      for (
        let shot = waiting.shift();
        shot !== undefined;
        shot = waiting.shift()
      ) {
        const first = await shoot(
          shot.route,
          shot.viewport,
          shot.colorScheme,
          shot.sample,
        );
        if (first.some((line) => line.endsWith(NOT_DONE))) {
          failures.push(...first);
        } else if (first.length > 0) {
          const waitMs = queryLimitWaitMs(first, Date.now());
          failed.push({
            shot,
            failures: first,
            retryAt: waitMs === undefined ? undefined : Date.now() + waitMs,
          });
        }
      }
    }),
  );
  // A loaded host can miss the api's database deadline. Retry alone, keeping
  // the first failure visible even when the second attempt passes.
  for (const { shot, failures: first, retryAt } of failed) {
    const waitMs =
      retryAt === undefined ? 0 : Math.max(0, retryAt - Date.now());
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    const again = await shoot(
      shot.route,
      shot.viewport,
      shot.colorScheme,
      shot.sample,
    );
    if (again.length === 0)
      console.log(`passed on rerun; first run: ${first.join("\n")}`);
    else failures.push(...first, ...again.map((line) => `rerun: ${line}`));
  }
} finally {
  await close();
}
for (const route of routes.filter((route) => route in CANNOT_LOAD))
  console.log(
    `${route} may have an unavailable request: ${String(CANNOT_LOAD[route]?.reason)}`,
  );
for (const [route, reason] of Object.entries(MAY_BE_EMPTY))
  console.log(`${route} may be empty: ${reason}`);
const files = await readdir(OUT);
failures.push(...shotFileProblems(expectedFiles, files));
if (failures.length > 0) {
  console.error(`${failures.join("\n")}\nThe api's log: ${stack.apiLog}`);
  process.exit(1);
}
console.log(`${String(files.length)} screenshots, no failure`);
