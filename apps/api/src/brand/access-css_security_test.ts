import { grantAccess } from "../../test/database-grants.js";
import { cerbosUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import { signInAudit } from "../../test/sign-in-audit.js";
import { randomUUID } from "node:crypto";
import { readFileSync, symlinkSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { serve, type ServerType } from "@hono/node-server";
import { type Browser, chromium, type Page } from "@playwright/test";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accessWith } from "../../test/access.js";
import {
  bakedProject,
  brandJson,
  SIGN_IN_JPEG,
  SIGN_IN_MP4,
} from "../../test/brand.js";
import { Hono } from "hono";
import { brandRoutes } from "./routes.js";
import { roleUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { createApp } from "../app.js";
import { createAuth, cookiePrefixFor } from "../auth/auth.js";
import { signInPage } from "../auth/sign-in-page.js";
import { consentPage } from "../auth/consent-page.js";
import {
  deviceAnsweredPage,
  deviceEntryPage,
  deviceReviewPage,
  DIFFERENT_NETWORK,
} from "../auth/device-page.js";
import { CONTENT_SECURITY_POLICY } from "../http/security-headers.js";
import { ACCESS_CSS } from "./access-css.js";
import { type Brand, DEFAULT_BRAND, loadBrand } from "./load.js";
import { pageBrand } from "./page.js";

const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
afterAll(() => pool.end());

const SECRET = "a-test-secret-of-at-least-32-characters";
const DEV_EMAIL = `${randomUUID()}@acme.example`;
beforeAll(() =>
  grantAccess([{ email: DEV_EMAIL, provider: "dev", roles: ["viewer"] }]),
);

function appOn(baseUrl: URL, brand?: Brand, devSignIn = true) {
  const auth = createAuth({
    authorizer: createAuthorizer(cerbosUrl()),
    audit: signInAudit,
    pool,
    deadlinePool: pool,
    rateLimitPool: pool,
    baseUrl,
    secret: SECRET,
    devSignIn,
    trustedProxies: [],
    logger,
    access: accessWith({
      email: DEV_EMAIL,
      provider: "dev",
      roles: ["viewer"],
    }),
    providers: {},
  });
  return createApp({
    pool,
    gitSha: "3b5aa24",
    logger,
    auth,
    ...(brand === undefined ? {} : { brand }),
  });
}

const LOCAL = new URL("http://localhost:3000");
const NOT_THE_CORE = "body { color: red; }";

describe("/brand/access.css", () => {
  const baked = appOn(LOCAL, loadBrand(bakedProject()));

  it.each([
    ["a brand folder", baked],
    ["no brand folder", appOn(LOCAL)],
  ])(
    "serves the exact bytes under the file headers with %s",
    async (_, app) => {
      const response = await app.request("/brand/access.css");
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(
        "text/css; charset=utf-8",
      );
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("cache-control")).toBe("public, max-age=300");
      expect(response.headers.get("content-security-policy")).toBe(
        `${CONTENT_SECURITY_POLICY}, default-src 'none'; sandbox`,
      );
      expect(await response.text()).toBe(ACCESS_CSS);
    },
  );

  it("is the core's whatever the project plants: a file, a link, a brand.json path or a hand-made map", async () => {
    const planted = loadBrand(bakedProject({ "access.css": NOT_THE_CORE }));
    expect(planted.files.has("access.css")).toBe(false);
    const linked = bakedProject();
    symlinkSync("/etc/hosts", join(linked, "brand", "access.css"));
    expect(loadBrand(linked).files.has("access.css")).toBe(false);
    expect(() =>
      loadBrand(
        bakedProject(
          { "access.css": NOT_THE_CORE },
          brandJson({ paths: { mark: "/brand/access.css" } }),
        ),
      ),
    ).toThrow(/paths\.mark/);
    const handMade: Brand = {
      ...DEFAULT_BRAND,
      files: new Map([
        [
          "access.css",
          {
            body: new Uint8Array(Buffer.from(NOT_THE_CORE)),
            type: "text/css; charset=utf-8",
          },
        ],
      ]),
    };
    for (const brand of [planted, handMade]) {
      const response = await appOn(LOCAL, brand).request("/brand/access.css");
      expect(await response.text()).toBe(ACCESS_CSS);
    }
  });

  it("holds the flush panel's rules: halves and square corners from 1024 px", () => {
    expect(ACCESS_CSS).toContain(
      ".split:has(> .brand-panel.flush) { grid-template-columns: 1fr 1fr; }",
    );
    expect(ACCESS_CSS).toContain(
      ".brand-panel.flush { margin: 0; border-radius: 0; }",
    );
    const flush = ACCESS_CSS.indexOf(".brand-panel.flush {");
    expect(flush).toBeGreaterThan(ACCESS_CSS.indexOf(".brand-panel {"));
    expect(
      ACCESS_CSS.lastIndexOf("@media (min-width: 1024px)", flush),
    ).toBeGreaterThan(ACCESS_CSS.indexOf(".brand-panel > .motion-toggle"));
  });

  it("scales the headline with the panel's width, 36 to 52 px", () => {
    const panel = ACCESS_CSS.slice(
      ACCESS_CSS.indexOf(".brand-panel {"),
      ACCESS_CSS.indexOf("}", ACCESS_CSS.indexOf(".brand-panel {")),
    );
    expect(panel).toContain("container-type: inline-size;");
    const headline = ACCESS_CSS.slice(
      ACCESS_CSS.indexOf(".brand-panel .headline {"),
      ACCESS_CSS.indexOf("}", ACCESS_CSS.indexOf(".brand-panel .headline {")),
    );
    expect(headline).toContain("font-size: clamp(36px, 7.2cqi, 52px);");
    expect(headline).not.toContain("font-size: 52px");
  });

  it("keeps the hero at the panel's foot and styles no panel logo or name", () => {
    expect(ACCESS_CSS).toContain(
      ".brand-panel .hero { max-width: 34rem; margin-top: auto; }",
    );
    expect(ACCESS_CSS).not.toMatch(/\.brand-panel \.(wordmark|name)/);
  });

  it("opens that one name and no neighbour of it", async () => {
    for (const path of [
      "/brand/access.css/",
      "/brand/Access.css",
      "/brand/access.css.map",
      "/brand/access.css.bak",
      "/brand/sub/access.css",
    ]) {
      const response = await baked.request(path);
      expect(response.status, path).toBeGreaterThanOrEqual(401);
      expect(await response.text(), path).not.toContain("--mb-");
    }
  });

  it("holds no project value, address or colour of its own, and only the palette's roles", async () => {
    const other = appOn(
      LOCAL,
      loadBrand(bakedProject({}, brandJson({ name: "Another Name" }))),
    );
    const first = await (await baked.request("/brand/access.css")).text();
    expect(await (await other.request("/brand/access.css")).text()).toBe(first);
    for (const value of ["Acme", "acme.example", "Another Name"])
      expect(first).not.toContain(value);
    expect(first).not.toMatch(
      /url\(|@import|https?:|#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|oklch|color-mix)\(/i,
    );
    // Every role it reads, the page's light mode hands back to :root's value.
    const read = new Set(
      [...first.matchAll(/var\(--mb-([a-z0-9-]+)\)/g)].map(([, role]) => role),
    );
    const handedBack = new Set(
      [...first.matchAll(/--mb-([a-z0-9-]+): inherit/g)].map(
        ([, role]) => role,
      ),
    );
    expect(read.size).toBeGreaterThan(5);
    expect(handedBack).toEqual(read);
  });
});

// The page's policy in a browser, on a real socket: the only thing here that
// is not the api is the wrapper that adds what a policy must refuse.
const PALETTE = `:root { --mb-page: rgb(1, 2, 3); --mb-ink: rgb(250, 250, 250); }
.dark { --mb-page: rgb(4, 5, 6); --mb-ink: rgb(240, 240, 240); }
`;
const PAGE_COLOUR = { light: "rgb(1, 2, 3)", dark: "rgb(4, 5, 6)" };
const REFUSED_COLOUR = "rgb(9, 9, 9)";
const PLANTED = `body { outline-color: ${REFUSED_COLOUR}; }`;
const PLANTED_PATHS = [
  "/planted.css",
  "/brand/planted.css",
  "/brand/access.css.map",
  "/brand/palette.css.map",
  "/brand/look.css.map",
  "/brand/fonts/planted.css",
];
const REFUSED: Record<string, (page: string) => string> = {
  "an inline <style>": (page) =>
    page.replace("</head>", `<style>${PLANTED}</style></head>`),
  'a style="" attribute': (page) =>
    page.replace("<body", `<body style="outline-color: ${REFUSED_COLOUR}"`),
  ...Object.fromEntries(
    PLANTED_PATHS.map((path) => [
      `a stylesheet at ${path}`,
      (page: string) =>
        page.replace(
          "</head>",
          `<link rel="stylesheet" href="${path}"></head>`,
        ),
    ]),
  ),
};
type Styled = { ground: string; outline: string; column: string };

// Each is what mb build would write for it
// (apps/cli/tests/palettes/hostile_palette_security_test.py). blank-grounds
// sets `ink` to `surface-raised` and `warning-soft`; blank-on-page also sets
// `worse` and `accent` to `page`, and `ink` to `sunken`. They pass every rule of
// project format 1; their -format-2 pair passes every rule of format 2, with
// dark grounds that grow lighter, so its dark page is black. With each, its `ink`.
const HOSTILE_PALETTES = [
  ["blank-grounds", { light: "#767676", dark: "#767676" }],
  ["blank-on-page", { light: "#000000", dark: "#ffffff" }],
  ["blank-grounds-format-2", { light: "#767676", dark: "#767676" }],
  ["blank-on-page-format-2", { light: "#000000", dark: "#ffffff" }],
] as const;
const hostilePalette = (name: string) =>
  readFileSync(
    new URL(`../../test/hostile-palettes/${name}.css`, import.meta.url),
    "utf8",
  );
const TEXT_CONTRAST = 4.5;
// What a person decides on, by page: each must be there, and at least 4.5:1.
const DECISIONS: Record<string, readonly string[]> = {
  "/rendered/sign-in": [
    "Continue with Google",
    "Continue with Acme SSO",
    DEV_EMAIL,
  ],
  "/sign-in?error=access_denied": [
    "Ask your admin to give you access.",
    "Need help?",
    "intranet.acme.example/data-help",
    "Email",
    "Sign in",
    "Development stack only: signs in by email, with no password.",
  ],
  [`/sign-in?return=${encodeURIComponent("/api/auth/oauth2/authorize?client_id=c1")}`]:
    ["An MCP client asks to connect as you."],
  "/rendered/consent": [
    "Claude",
    "(name not checked)",
    "wants to use",
    "Know who you are",
    "Change or delete a definition",
    "nobody has checked who runs it",
    "Not owned or operated by",
    "/api/mcp",
    "Allow",
    "Deny",
    "Answering will redirect to",
    "claude.example",
    "https://claude.example/callback",
  ],
  "/rendered/consent-checked": ["Claude", "claude.ai", "is checked"],
  "/rendered/consent-apps": [
    "It can read what you can read",
    "Your apps",
    "Orders",
    "Off",
    "Look and ask",
    "Look also sends what the assistant types to Stock.",
    "nobody has checked who runs it",
    "All the details",
    "Answering will redirect to",
  ],
  "/rendered/device": [
    "mb login",
    "ABCDEFGH",
    "The code your terminal shows",
    "You are signed in as",
    "Continue",
  ],
  "/rendered/device-review": [
    "Metrics Book CLI",
    "BCDFGHJK",
    "Requested from 10.0.0.1",
    "Anyone who sent you this code gets your access.",
    DIFFERENT_NETWORK,
    "Read the metrics, dimensions and data that your roles let you read",
    "If you are an admin, also read who has access",
    "Stay signed in without asking you again",
    "Change or delete a definition",
    "Its client ID is",
    "Deny",
    "Approve",
  ],
  "/rendered/device-done": ["The command line is signed in"],
};
type Measured = { text: string; ratio: number; style: string; width: string };
// Every element's own text, by the WCAG ratio on the background it sits on. A
// string, because the api's types have no DOM.
const measuredText = (
  focus = false,
) => `[...document.body.querySelectorAll("${focus ? ":focus-visible" : "*"}")].flatMap((element) => {
  if (element.matches('input[type="hidden"]')) return [];
  const text = element.matches("input") ? element.value || element.placeholder : [...element.childNodes]
    .filter((node) => node.nodeType === Node.TEXT_NODE)
    .map((node) => node.textContent)
    .join(" ")
    .replace(/\\s+/g, " ")
    .trim();
  if (text === "") return [];
  const channels = (colour) => colour.match(/[0-9.]+/g).map(Number);
  const backgroundOf = (at) => getComputedStyle(at).backgroundColor;
  let ground = ${focus ? "element.parentElement" : "element"};
  while (channels(backgroundOf(ground))[3] === 0) ground = ground.parentElement;
  const luminance = (colour) => {
    const [r, g, b] = channels(colour).map((channel) => {
      const value = channel / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const style = getComputedStyle(element);
  const foreground = ${focus ? "style.outlineColor" : 'getComputedStyle(element, element.matches("input:placeholder-shown") ? "::placeholder" : null).color'};
  const [light, dark] = [foreground, backgroundOf(ground)]
    .map(luminance)
    .sort((a, b) => b - a);
  return [{ text, ratio: (light + 0.05) / (dark + 0.05), style: style.outlineStyle, width: style.outlineWidth }];
})`;

describe("the access pages in Chromium", () => {
  let browser: Browser;
  let server: ServerType;
  let base: string;
  // The server answers a failed check with an empty 500, so each case reads
  // the page server's own failures here.
  const servedFailures: unknown[] = [];

  beforeAll(async () => {
    let answer: (
      request: Request,
      env: unknown,
    ) => Promise<Response> | Response = () =>
      new Response(null, { status: 503 });
    server = serve({
      fetch: (request, env) => answer(request, env),
      port: 0,
      hostname: "127.0.0.1",
    });
    await new Promise((resolve) => server.once("listening", resolve));
    base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    const baseUrl = new URL(base);
    // look.css with a token only: every access page links it last.
    const brand = loadBrand(
      bakedProject({
        "palette.css": PALETTE,
        "look.css": ":root { --logo-height: 20px; }\n",
      }),
    );
    const app = appOn(baseUrl, brand);
    const shown = pageBrand(brand, baseUrl);
    const person = { name: "Ada", email: DEV_EMAIL };
    const access = { scopes: ["openid"], resources: [`${base}/api/mcp`] };
    const rendered: Record<string, ReturnType<typeof consentPage>> = {
      "/rendered/sign-in": signInPage(
        [
          { id: "google", name: "Google" },
          { id: "oidc", name: "Acme SSO" },
        ],
        shown,
        { devSignIn: true, devEmail: DEV_EMAIL },
      ),
      "/rendered/consent": consentPage(
        {
          ...access,
          person,
          client: { id: "c1", name: "Claude", registeredBy: "self" },
          redirectUri: "https://claude.example/callback",
          oauthQuery: "a=b",
        },
        shown,
      ),
      "/rendered/consent-checked": consentPage(
        {
          ...access,
          person,
          client: {
            id: "https://claude.ai/client.json",
            name: "Claude",
            registeredBy: "metadata",
          },
          redirectUri: "https://claude.example/callback",
          oauthQuery: "a=b",
        },
        shown,
      ),
      "/rendered/consent-apps": consentPage(
        {
          ...access,
          scopes: ["openid", "metrics:read", "apps:use"],
          person,
          client: { id: "c1", name: "Claude", registeredBy: "self" },
          redirectUri: "https://claude.example/callback",
          oauthQuery: "a=b",
          apps: [
            { name: "orders", label: "Orders", asks: true, level: "off" },
            {
              name: "stock",
              label: "Stock",
              asks: false,
              sends_out: true,
              level: "look",
            },
          ],
        },
        shown,
      ),
      "/rendered/device": deviceEntryPage(person, shown),
      "/rendered/device-review": deviceReviewPage(
        {
          ...access,
          scopes: ["metrics:read", "offline_access"],
          person,
          client: { id: "cli", name: "Metrics Book CLI" },
          userCode: "BCDFGHJK",
          requestedFrom: "10.0.0.1",
          requestedAt: new Date(),
          approvingFrom: "10.0.0.2",
        },
        shown,
      ),
      "/rendered/device-done": deviceAnsweredPage("approve", shown),
    };
    answer = async (request, env) => {
      const { pathname, searchParams } = new URL(request.url);
      if (PLANTED_PATHS.includes(pathname))
        return new Response(PLANTED, {
          headers: { "content-type": "text/css" },
        });
      const page = rendered[pathname];
      if (page !== undefined)
        return new Response(String(await page), {
          headers: {
            "content-type": "text/html",
            "content-security-policy": `${CONTENT_SECURITY_POLICY}, ${shown.contentSecurityPolicy}`,
          },
        });
      const add = REFUSED[searchParams.get("add") ?? ""];
      if (pathname !== "/sign-in" || add === undefined)
        return app.fetch(request, env);
      // The page is rewritten as text, so it is asked for uncompressed: a
      // compressed page would reach Chromium with nothing planted in it and
      // a body its content coding no longer describes.
      const plain = new Headers(request.headers);
      plain.delete("accept-encoding");
      try {
        const answered = await app.fetch(
          new Request(request, { headers: plain }),
          env,
        );
        expect(answered.headers.get("content-encoding")).toBeNull();
        const headers = new Headers(answered.headers);
        headers.delete("content-length");
        if (searchParams.has("no-policy"))
          headers.delete("content-security-policy");
        const original = await answered.text();
        const planted = add(original);
        // A rewrite that finds no </head> or <body would prove nothing.
        expect(planted).not.toBe(original);
        return new Response(planted, { headers });
      } catch (error) {
        servedFailures.push(error);
        throw error;
      }
    };
    browser = await chromium.launch();
  });

  afterAll(async () => {
    await browser.close();
    server.close();
  });

  /** Opens path, with every console error it causes, under palette if one is given. */
  async function open(
    path: string,
    colorScheme: "light" | "dark" = "light",
    palette?: string,
  ): Promise<{ page: Page; errors: string[] }> {
    const context = await browser.newContext({ colorScheme });
    if (palette !== undefined)
      await context.route("**/brand/palette.css", (route) =>
        route.fulfill({ contentType: "text/css", body: palette }),
      );
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    await page.goto(`${base}${path}`);
    await page.waitForLoadState("networkidle");
    return { page, errors };
  }
  // A string, because the api's types have no DOM.
  const styled = (page: Page) =>
    page.evaluate<Styled>(`({
      ground: getComputedStyle(document.body).backgroundColor,
      outline: getComputedStyle(document.body).outlineColor,
      column: getComputedStyle(document.querySelector(".column") ?? document.querySelector("main")).maxWidth,
    })`);

  const PAGES = [
    "/sign-in",
    "/rendered/consent",
    "/rendered/consent-apps",
    "/rendered/device",
    "/rendered/device-review",
    "/rendered/device-done",
  ];

  it.each(
    PAGES.flatMap(
      (path) =>
        [
          [path, "light"],
          [path, "dark"],
        ] as const,
    ),
  )(
    "%s takes the core's stylesheet and the palette in %s, with no refusal and no script",
    async (path, scheme) => {
      const { page, errors } = await open(path, scheme);
      const seen = await styled(page);
      expect(seen.ground).toBe(PAGE_COLOUR[scheme]);
      expect(seen.column).not.toBe("none");
      expect(errors).toEqual([]);
      expect(await page.locator("script").count()).toBe(0);
    },
  );

  // The refusals below plant into an uncompressed page; a browser gets it
  // compressed, under the same policy.
  it("sends /sign-in's policy compressed as it sends it plain", async () => {
    const policy = async (coding: string) => {
      const answer = await fetch(`${base}/sign-in`, {
        headers: { "accept-encoding": coding },
      });
      expect(answer.status).toBe(200);
      await answer.body?.cancel();
      return {
        coding: answer.headers.get("content-encoding"),
        policy: answer.headers.get("content-security-policy"),
      };
    };
    const compressed = await policy("br");
    const plain = await policy("identity");
    expect(compressed.coding).toBe("br");
    expect(plain.coding).toBeNull();
    expect(plain.policy).toContain("style-src");
    expect(compressed.policy).toBe(plain.policy);
  });

  it.each(Object.keys(REFUSED))("refuses %s", async (what) => {
    const address = `/sign-in?add=${encodeURIComponent(what)}`;
    const refused = await open(address);
    expect(servedFailures).toEqual([]);
    const seen = await styled(refused.page);
    expect(seen.outline).not.toBe(REFUSED_COLOUR);
    expect(refused.errors.join("\n")).toContain("Content Security Policy");
    // The page's own two still applied.
    expect(seen.ground).toBe(PAGE_COLOUR.light);
    expect(seen.column).not.toBe("none");
    // Without the policy the same page does apply it, so the refusal is the policy's.
    const unguarded = await open(`${address}&no-policy=1`);
    expect((await styled(unguarded.page)).outline).toBe(REFUSED_COLOUR);
  });

  it.each(
    HOSTILE_PALETTES.flatMap(([name, ink]) =>
      (["light", "dark"] as const).flatMap((scheme) =>
        Object.keys(DECISIONS).map(
          (path) => [name, scheme, path, ink[scheme]] as const,
        ),
      ),
    ),
  )(
    "%s in %s leaves every line of %s readable, under the pointer too",
    async (name, scheme, path, ink) => {
      const { page, errors } = await open(path, scheme, hostilePalette(name));
      expect(errors).toEqual([]);
      expect(
        await page.evaluate<string>(
          `getComputedStyle(document.body).getPropertyValue("--mb-ink").trim()`,
        ),
      ).toBe(ink);
      const measured = () => page.evaluate<Measured[]>(measuredText());
      const shown = (await measured()).map(({ text }) => text).join("\n");
      for (const line of DECISIONS[path] ?? [])
        expect(shown, path).toContain(line);
      const unreadable = async () =>
        (await measured()).filter(({ ratio }) => ratio < TEXT_CONTRAST);
      expect(await unreadable()).toEqual([]);
      for (const input of await page
        .locator('input:not([type="hidden"], [type="radio"])')
        .all()) {
        expect(shown).toContain(
          (await input.getAttribute("placeholder")) ??
            (await input.getAttribute("value")),
        );
        await input.fill("BCDFGHJK");
        expect(
          (await measured()).find(({ text }) => text === "BCDFGHJK")?.ratio,
        ).toBeGreaterThanOrEqual(TEXT_CONTRAST);
      }
      for (const button of await page.locator("button").all()) {
        await button.hover();
        expect(await unreadable()).toEqual([]);
      }
    },
  );

  it.each(
    (["light", "dark"] as const).flatMap(
      (scheme) =>
        [
          [scheme, "/rendered/consent", 'button[value="allow"]'],
          [scheme, "/rendered/consent", 'button[value="deny"]'],
          [scheme, "/rendered/device", 'input[name="user_code"]'],
        ] as const,
    ),
  )(
    "keeps keyboard focus visible in %s on %s %s when accent equals page",
    async (scheme, path, selector) => {
      const { page } = await open(
        path,
        scheme,
        hostilePalette("blank-on-page"),
      );
      await page.keyboard.press("Tab");
      await page.locator(selector).focus();
      const measured = await page.evaluate<Measured[]>(measuredText(true));
      expect(measured).toHaveLength(1);
      expect(measured[0]).toMatchObject({ style: "solid", width: "2px" });
      expect(measured[0]?.ratio).toBeGreaterThanOrEqual(3);
    },
  );

  it("switches an app by keyboard and by pointer, with no script", async () => {
    const { page, errors } = await open("/rendered/consent-apps");
    const chosen = () =>
      page.evaluate<string[]>(
        `[...new FormData(document.querySelector("form"))].filter(([name]) => name.startsWith("app:")).map((each) => each.join("="))`,
      );
    expect(await chosen()).toEqual(["app:orders=off", "app:stock=look"]);
    await page.locator('label:has-text("Look and ask")').click();
    await page.locator('input[name="app:stock"][value="look"]').focus();
    await page.keyboard.press("ArrowLeft");
    expect(await chosen()).toEqual(["app:orders=ask", "app:stock=off"]);
    const outlined = await page.evaluate<string>(
      `getComputedStyle(document.activeElement.parentElement).outlineStyle`,
    );
    expect(outlined).toBe("solid");
    expect(errors).toEqual([]);
  });

  it("signs a person in through the dev form with no script, onto a device page styled and unframeable", async () => {
    const { page, errors } = await open("/sign-in");
    expect(errors).toEqual([]);
    expect(await page.locator('link[href="/brand/look.css"]').count()).toBe(1);
    await page.fill('input[name="dev_email"]', DEV_EMAIL);
    await Promise.all([
      page.waitForURL(`${base}/`),
      page.click('button.primary:has-text("Sign in")'),
    ]);
    const cookies = await page.context().cookies();
    expect(
      cookies.some(
        ({ name }) =>
          name === `${cookiePrefixFor(new URL(base))}.session_token`,
      ),
    ).toBe(true);
    const device = await page.goto(`${base}/device`);
    expect(page.url()).toBe(`${base}/device`);
    expect(device?.headers()["x-frame-options"]).toBe("DENY");
    expect(device?.headers()["content-security-policy"]).toContain(
      "frame-ancestors 'none'",
    );
    // The device page takes the look and the fonts as sign-in does.
    expect(device?.headers()["content-security-policy"]).toContain(
      `font-src ${base}/brand/fonts/;`,
    );
    expect(await page.locator('link[href="/brand/look.css"]').count()).toBe(1);
    expect((await styled(page)).ground).toBe(PAGE_COLOUR.light);
  });
});

describe("the sign-in photo and video in Chromium", () => {
  let browser: Browser;
  let server: ServerType;
  let base: string;

  beforeAll(async () => {
    const app = new Hono();
    server = serve({
      fetch: (request) => app.fetch(request),
      port: 0,
      hostname: "127.0.0.1",
    });
    await new Promise((resolve) => server.once("listening", resolve));
    base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    const brand = loadBrand(
      bakedProject(
        {
          "palette.css": PALETTE,
          "look.css": ":root { --sign-in-position: 30% 60%; }\n",
          "sign-in.jpg": SIGN_IN_JPEG,
          "sign-in.mp4": SIGN_IN_MP4,
        },
        brandJson({
          components: {
            ...brandJson().components,
            sign_in: { eyebrow: "Acme", headline: "Numbers you trust." },
          },
          paths: {
            ...brandJson().paths,
            sign_in_image: "/brand/sign-in.jpg",
            sign_in_video: "/brand/sign-in.mp4",
          },
        }),
      ),
    );
    const shown = pageBrand(brand, new URL(base));
    app.route("/", brandRoutes(brand));
    app.get("/sign-in", async (c) =>
      c.html(
        String(
          await signInPage([{ id: "google", name: "Google" }], shown, {
            devSignIn: true,
            devEmail: DEV_EMAIL,
          }),
        ),
        200,
        {
          "Content-Security-Policy": `${CONTENT_SECURITY_POLICY}, ${shown.signInContentSecurityPolicy}`,
        },
      ),
    );
    browser = await chromium.launch();
  });

  afterAll(async () => {
    await browser.close();
    server.close();
  });

  /** Opens the sign-in page at width, with what it asked for under /brand/. */
  async function open(
    width: number,
    reducedMotion: "reduce" | "no-preference" = "no-preference",
  ) {
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      reducedMotion,
    });
    const page = await context.newPage();
    const errors: string[] = [];
    const asked: { path: string; status: number }[] = [];
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    page.on("response", (response) =>
      asked.push({
        path: new URL(response.url()).pathname,
        status: response.status(),
      }),
    );
    await page.goto(`${base}/sign-in`);
    await page.waitForLoadState("networkidle");
    const videoAsked = () => asked.filter(({ path }) => path.endsWith(".mp4"));
    return { page, errors, asked, videoAsked };
  }
  const canPlay = (page: Page) =>
    page.evaluate<boolean>(
      `document.createElement("video").canPlayType('video/mp4; codecs="avc1.42E01E"') !== ""`,
    );
  const video = (page: Page) =>
    page.evaluate<{
      paused: boolean;
      muted: boolean;
      loop: boolean;
      controls: boolean;
      time: number;
      visibility: string;
      display: string;
    }>(`(() => {
      const v = document.querySelector("video");
      return { paused: v.paused, muted: v.muted, loop: v.loop, controls: v.controls,
        time: v.currentTime, visibility: getComputedStyle(v).visibility,
        display: getComputedStyle(v).display };
    })()`);

  it("loads the photo from /brand/ under the page's policy and fills the panel at its focal point", async () => {
    const { page, errors, asked } = await open(1440);
    expect(errors).toEqual([]);
    expect(asked).toContainEqual({ path: "/brand/sign-in.jpg", status: 200 });
    const photo = await page.evaluate<{
      loaded: boolean;
      fit: string;
      position: string;
      alt: string | null;
      covers: boolean;
    }>(`(() => {
      const img = document.querySelector(".backdrop img");
      const panel = document.querySelector(".brand-panel").getBoundingClientRect();
      const box = img.getBoundingClientRect();
      return { loaded: img.complete && img.naturalWidth > 0,
        fit: getComputedStyle(img).objectFit, position: getComputedStyle(img).objectPosition,
        alt: img.getAttribute("alt"),
        covers: box.width === panel.width && box.height === panel.height };
    })()`);
    expect(photo).toEqual({
      loaded: true,
      fit: "cover",
      position: "30% 60%",
      alt: "",
      covers: true,
    });
    expect(await page.locator("script").count()).toBe(0);
    // The text sits on the overlay's darkest stop, the surface at the 0.85 mb
    // check measures it on (OVERLAY_DARKEST in the CLI's brand/check.py): below
    // the band's 160 px fade, and the band reaches the panel's foot.
    const band = await page.evaluate<{
      opacity: string;
      fade: number;
      foot: number;
    }>(`(() => {
      const hero = document.querySelector(".hero");
      const box = hero.getBoundingClientRect();
      const panel = document.querySelector(".brand-panel").getBoundingClientRect();
      return { opacity: getComputedStyle(hero, "::before").opacity,
        fade: document.querySelector(".eyebrow").getBoundingClientRect().top - box.top,
        foot: panel.bottom - box.bottom };
    })()`);
    expect(band.opacity).toBe("0.85");
    expect(band.fade).toBeGreaterThanOrEqual(160);
    expect(band.foot).toBe(0);
  });

  it("plays the video muted and looping, asked for in byte ranges", async () => {
    const { page, errors, videoAsked } = await open(1440);
    expect(errors).toEqual([]);
    expect(videoAsked().length).toBeGreaterThan(0);
    if (!(await canPlay(page))) return;
    await page.waitForFunction(
      `document.querySelector("video").currentTime > 0.3`,
    );
    expect(await video(page)).toMatchObject({
      paused: false,
      muted: true,
      loop: true,
      controls: false,
    });
    expect(videoAsked().every(({ status }) => status === 206)).toBe(true);
  });

  it("asks for no video under reduced motion and shows the still photo", async () => {
    const { page, errors, asked, videoAsked } = await open(1440, "reduce");
    expect(errors).toEqual([]);
    expect(videoAsked()).toEqual([]);
    expect(asked).toContainEqual({ path: "/brand/sign-in.jpg", status: 200 });
    expect((await video(page)).display).toBe("none");
    expect(await page.locator(".motion-toggle").isVisible()).toBe(false);
    expect(await page.locator(".backdrop img").isVisible()).toBe(true);
  });

  it("asks for no video below 1024 px, where the panel is hidden", async () => {
    const { page, videoAsked } = await open(1000);
    expect(videoAsked()).toEqual([]);
    expect(await page.locator(".brand-panel").isVisible()).toBe(false);
  });

  it("pauses to the still and plays again from the keyboard, with focus shown", async () => {
    const { page } = await open(1440);
    const toggle = page.locator("#brand-motion");
    const focused = () =>
      page.evaluate<boolean>(
        `document.activeElement === document.querySelector("#brand-motion")`,
      );
    for (let tab = 0; tab < 20 && !(await focused()); tab++)
      await page.keyboard.press("Tab");
    expect(await focused()).toBe(true);
    const label = page.locator(".motion-toggle");
    expect(await label.isVisible()).toBe(true);
    expect(
      await page.evaluate<string>(
        `getComputedStyle(document.querySelector(".motion-toggle")).outlineStyle`,
      ),
    ).toBe("solid");
    expect(await page.getByLabel("Pause the background video").count()).toBe(1);
    await page.keyboard.press("Space");
    expect(await toggle.isChecked()).toBe(true);
    expect((await video(page)).visibility).toBe("hidden");
    expect(await page.locator(".motion-toggle .play").isVisible()).toBe(true);
    expect(await page.locator(".backdrop img").isVisible()).toBe(true);
    await page.keyboard.press("Space");
    expect(await toggle.isChecked()).toBe(false);
    expect((await video(page)).visibility).toBe("visible");
    expect(await page.locator(".motion-toggle .pause").isVisible()).toBe(true);
  });
});

describe("the sign-in corner's logo in Chromium", () => {
  const wide = (fill: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 20"><rect width="240" height="20" fill="${fill}"/></svg>`;
  const stacked = (fill: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 94 20"><rect width="94" height="20" fill="${fill}"/></svg>`;
  let browser: Browser;
  const servers: ServerType[] = [];
  let base: string;
  let stackedBase: string;

  // One origin per look: a page and the brand files it links are the same app.
  const start = async (
    image: (fill: string) => string,
    look: Record<string, string>,
  ) => {
    const app = new Hono();
    const server = serve({
      fetch: (request) => app.fetch(request),
      port: 0,
      hostname: "127.0.0.1",
    });
    servers.push(server);
    await new Promise((resolve) => server.once("listening", resolve));
    const origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    const brand = loadBrand(
      bakedProject(
        {
          "palette.css": PALETTE,
          "logo.svg": image("#102030"),
          "logo-dark.svg": image("#f0e0d0"),
          ...look,
        },
        brandJson({
          own_logo: true,
          paths: {
            ...brandJson().paths,
            logo: "/brand/logo.svg",
            logo_dark: "/brand/logo-dark.svg",
          },
        }),
      ),
    );
    const shown = pageBrand(brand, new URL(origin));
    app.route("/", brandRoutes(brand));
    app.get("/sign-in", async (c) =>
      c.html(String(await signInPage([], shown)), 200, {
        "Content-Security-Policy": `${CONTENT_SECURITY_POLICY}, ${shown.signInContentSecurityPolicy}`,
      }),
    );
    return origin;
  };

  beforeAll(async () => {
    base = await start(wide, {});
    // A stacked logo, with the rail's logo height set in look.css.
    stackedBase = await start(stacked, {
      "look.css": ":root { --logo-height: 32px; }\n",
    });
    browser = await chromium.launch();
  });

  afterAll(async () => {
    await browser.close();
    servers.forEach((server) => server.close());
  });

  it.each(["light", "dark"] as const)(
    "shows the %s variant at 24 pixels high, 12 to 1, and no name text",
    async (colorScheme) => {
      const context = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        colorScheme,
      });
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("console", (m) => {
        if (m.type() === "error") errors.push(m.text());
      });
      await page.goto(`${base}/sign-in`);
      await page.waitForLoadState("networkidle");
      const seen = await page.evaluate<{
        src: string;
        w: number;
        h: number;
        text: string;
      }>(`(() => {
        const img = document.querySelector(".corner img");
        const box = img.getBoundingClientRect();
        return { src: img.currentSrc, w: box.width, h: box.height,
          text: document.querySelector(".corner").textContent.trim() };
      })()`);
      expect(errors).toEqual([]);
      expect(new URL(seen.src).pathname).toBe(
        colorScheme === "dark" ? "/brand/logo-dark.svg" : "/brand/logo.svg",
      );
      expect(seen.h).toBe(24);
      expect(seen.w).toBe(288);
      expect(seen.text).toBe("");
      await context.close();
    },
  );

  it("follows the rail's logo height: a 4.7 to 1 logo at 32 pixels is 150 wide", async () => {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
    });
    const page = await context.newPage();
    await page.goto(`${stackedBase}/sign-in`);
    await page.waitForLoadState("networkidle");
    const box = await page.evaluate<{ w: number; h: number }>(`(() => {
      const box = document.querySelector(".corner img").getBoundingClientRect();
      return { w: box.width, h: box.height };
    })()`);
    expect(box.h).toBe(32);
    expect(box.w).toBeCloseTo(150, 0);
    await context.close();
  });
});
