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
import { bakedProject, brandJson } from "../../test/brand.js";
import { roleUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/auth.js";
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

// Each passes every palette rule and is what mb build would write for it
// (apps/cli/tests/palettes/hostile_palette_security_test.py). blank-grounds
// sets `ink` to `surface-raised` and `warning-soft`; blank-on-page also sets
// `worse` and `accent` to `page`, and `ink` to `sunken`. With each, its `ink`.
const HOSTILE_PALETTES = [
  ["blank-grounds", { light: "#767676", dark: "#767676" }],
  ["blank-on-page", { light: "#000000", dark: "#ffffff" }],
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
    "Ask your admin to give access in People or with mb access.",
    "Admins manage sign-in access in People or",
    "Need help?",
    "intranet.acme.example/data-help",
    "Development sign-in",
    "Sign in as this person",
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
    "Know who you are",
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
    // look.css with a token only: the sign-in page links it, the device
    // page must not.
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
      "/rendered/device": deviceEntryPage(person, shown),
      "/rendered/device-review": deviceReviewPage(
        {
          ...access,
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
      const answered = await app.fetch(request, env);
      const add = REFUSED[searchParams.get("add") ?? ""];
      if (pathname !== "/sign-in" || add === undefined) return answered;
      const headers = new Headers(answered.headers);
      if (searchParams.has("no-policy"))
        headers.delete("content-security-policy");
      return new Response(add(await answered.text()), { headers });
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
      column: getComputedStyle(document.querySelector("main")).maxWidth,
    })`);

  const PAGES = [
    "/sign-in",
    "/rendered/consent",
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

  it.each(Object.keys(REFUSED))("refuses %s", async (what) => {
    const address = `/sign-in?add=${encodeURIComponent(what)}`;
    const refused = await open(address);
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
        .locator('input:not([type="hidden"])')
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

  it("signs a person in through the dev form with no script, onto a device page styled and unframeable", async () => {
    const { page, errors } = await open("/sign-in");
    expect(errors).toEqual([]);
    // The sign-in page alone draws in the brand's look.css and fonts.
    expect(await page.locator('link[href="/brand/look.css"]').count()).toBe(1);
    await page.fill('input[name="dev_email"]', DEV_EMAIL);
    await Promise.all([
      page.waitForURL(`${base}/`),
      page.click('button:has-text("Sign in as this person")'),
    ]);
    const cookies = await page.context().cookies();
    expect(
      cookies.some(({ name }) => name === "better-auth.session_token"),
    ).toBe(true);
    const device = await page.goto(`${base}/device`);
    expect(page.url()).toBe(`${base}/device`);
    expect(device?.headers()["x-frame-options"]).toBe("DENY");
    expect(device?.headers()["content-security-policy"]).toContain(
      "frame-ancestors 'none'",
    );
    // A person grants a client access here: system type, no project fonts.
    expect(device?.headers()["content-security-policy"]).not.toMatch(
      /font-src [^,]*\/brand\/fonts\/|look\.css/,
    );
    expect(await page.locator('link[href="/brand/look.css"]').count()).toBe(0);
    expect((await styled(page)).ground).toBe(PAGE_COLOUR.light);
  });
});
