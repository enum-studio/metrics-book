import { cerbosUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import { signInAudit } from "../../test/sign-in-audit.js";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { accessWith } from "../../test/access.js";
import {
  bakedProject,
  brandJson,
  SIGN_IN_JPEG,
  SIGN_IN_MP4,
  SVG,
} from "../../test/brand.js";
import { VIDEO_MEDIA } from "../auth/access-parts.js";
import { roleUrl } from "../../test/database.js";
import { createApp } from "../app.js";
import { DEFAULT_BRAND, loadBrand } from "./load.js";
import { pageBrand, pageContentSecurityPolicy } from "./page.js";
import { CONTENT_SECURITY_POLICY } from "../http/security-headers.js";
import { logger } from "../../test/log-sink.js";
import { createAuth } from "../auth/auth.js";
import { CONSENT_PAGE_HEADERS, consentPage } from "../auth/consent-page.js";
import {
  deviceAnsweredPage,
  deviceEntryPage,
  deviceReviewPage,
} from "../auth/device-page.js";
import { SIGN_IN_PAGE_HEADERS, signInPage } from "../auth/sign-in-page.js";

const BASE = new URL("https://metrics.acme.example");
const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
afterAll(() => pool.end());
const auth = createAuth({
  authorizer: createAuthorizer(cerbosUrl()),
  audit: signInAudit,
  pool,
  deadlinePool: pool,
  rateLimitPool: pool,
  baseUrl: BASE,
  secret: "a-test-secret-of-at-least-32-characters",
  devSignIn: true,
  trustedProxies: [],
  logger,
  access: accessWith(),
  providers: {},
});
const HOSTILE = `<script>alert(1)</script>"><img src=x onerror=alert(1)>`;
const brand = loadBrand(bakedProject());
const app = createApp({ pool, gitSha: "3b5aa24", logger, auth, brand });
const person = { name: "Ada", email: "ada@acme.example" };
const request = {
  person,
  client: { id: "c1", name: "Claude", registeredBy: "metadata" as const },
  redirectUri: "https://claude.example/callback",
  scopes: ["openid"],
  resources: [],
  oauthQuery: "a=b",
};

describe("the sign-in page with a brand", () => {
  it("carries the mark, the name, the line, the contact, the favicons and the Open Graph tags", async () => {
    const response = await app.request("/sign-in", {
      headers: { host: BASE.host },
    });
    const page = await response.text();
    expect(response.status).toBe(200);
    expect(page).toContain("<title>Sign in to Acme Metrics</title>");
    expect(page).toContain("Sign in with your Acme account.");
    expect(page).toMatch(
      /<a\s+href="https:\/\/intranet\.acme\.example\/data-help"/,
    );
    expect(page).toContain('src="/brand/mark.svg"');
    expect(page).toContain('srcset="/brand/mark-dark.svg"');
    expect(page).toMatch(/rel="icon"\s+href="\/brand\/favicon\.svg"/);
    expect(page).toMatch(/rel="icon"\s+href="\/brand\/favicon\.ico"/);
    // An address a crawler reads from another site is absolute.
    expect(page).toContain(
      'property="og:image" content="https://metrics.acme.example/brand/social.png"',
    );
    expect(page).toContain('property="og:site_name" content="Acme Metrics"');
  });

  it("sends the page's policy after the api's, which lets in images from this site's /brand/, the three stylesheets by their exact names and the brand's fonts", async () => {
    const response = await app.request("/sign-in");
    expect(response.headers.get("content-security-policy")).toBe(
      `${CONTENT_SECURITY_POLICY}, default-src 'none'; style-src https://metrics.acme.example/brand/access.css https://metrics.acme.example/brand/palette.css https://metrics.acme.example/brand/look.css; font-src https://metrics.acme.example/brand/fonts/; img-src https://metrics.acme.example/brand/; base-uri 'none'; frame-ancestors 'none'`,
    );
    // The origin as PUBLIC_BASE_URL gives it, port included, and no 'self'.
    expect(pageContentSecurityPolicy(new URL("http://localhost:3000"))).toBe(
      "default-src 'none'; style-src http://localhost:3000/brand/access.css http://localhost:3000/brand/palette.css http://localhost:3000/brand/look.css; font-src http://localhost:3000/brand/fonts/; img-src http://localhost:3000/brand/; base-uri 'none'; frame-ancestors 'none'",
    );
    expect(response.headers.get("x-frame-options")).toBe("DENY");
  });

  it("looks as it did with no brand", async () => {
    const plain = createApp({ pool, gitSha: "3b5aa24", logger, auth });
    const page = await (await plain.request("/sign-in")).text();
    expect(page).toContain("<title>Sign in to Metrics Book</title>");
    expect(page).not.toMatch(/<img|rel="icon"|og:image|Need help/);
  });
});

const brandless = brand;
/** What mb build writes for a project with no logo: the core's, not its own. */
const coreLogo = brandJson({
  own_logo: false,
  paths: {
    ...brandJson().paths,
    logo: "/brand/logo.svg",
    logo_dark: "/brand/logo-dark.svg",
  },
});

describe("the sign-in corner", () => {
  const WIDE = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 20"><rect width="240" height="20"/></svg>`;
  const withLogo = loadBrand(
    bakedProject(
      { "logo.svg": WIDE, "logo-dark.svg": WIDE },
      { ...coreLogo, own_logo: true },
    ),
  );
  const noLogo = loadBrand(
    bakedProject({ "logo.svg": WIDE, "logo-dark.svg": WIDE }, coreLogo),
  );
  const corner = (page: string) =>
    /<p class="corner[^"]*">[\s\S]*?<\/p>/.exec(page)?.[0] ?? "";
  const cornerOf = async (brand: ReturnType<typeof loadBrand>) =>
    corner(
      await (
        await createApp({
          pool,
          gitSha: "3b5aa24",
          logger,
          auth,
          brand,
        }).request("/sign-in")
      ).text(),
    );

  it("draws the logo alone, named for the brand, in both variants", async () => {
    const shown = await cornerOf(withLogo);
    expect(shown).toContain('<p class="corner logo">');
    expect(shown).toMatch(
      /<img\s+src="\/brand\/logo\.svg"\s+alt="Acme Metrics"/,
    );
    expect(shown).toMatch(
      /<source\s+media="\(prefers-color-scheme: dark\)"\s+srcset="\/brand\/logo-dark\.svg"/,
    );
    expect(shown).not.toContain("mark.svg");
    expect(shown).not.toContain("<span>");
    expect(shown).not.toContain("Acme Metrics</");
  });

  it("is the mark and the name, as it was, without a logo", async () => {
    expect(await cornerOf(noLogo)).toBe(
      [
        '<p class="corner">',
        "              <picture>",
        "        <source",
        '          media="(prefers-color-scheme: dark)"',
        '          srcset="/brand/mark-dark.svg"',
        "        />",
        '        <img src="/brand/mark.svg" alt="" width="40" height="40" />',
        "      </picture>",
        "              <span>Acme Metrics</span>",
        "            </p>",
      ].join("\n"),
    );
  });

  it("keeps the page's policy as it was", async () => {
    const policy = async (brand: ReturnType<typeof loadBrand>) =>
      (
        await createApp({
          pool,
          gitSha: "3b5aa24",
          logger,
          auth,
          brand,
        }).request("/sign-in")
      ).headers.get("content-security-policy");
    expect(await policy(withLogo)).toBe(await policy(brandless));
  });
});

describe("every access page draws in the brand's fonts", () => {
  const withLook = loadBrand(
    bakedProject({ "look.css": ':root { --font-text: "Acme Sans"; }\n' }),
  );
  const sheets = (page: string) =>
    [...page.matchAll(/rel="stylesheet" href="([^"]+)"/g)].map(([, at]) => at);

  it("links look.css last on sign-in, consent and device, under one policy that lets in /brand/fonts/ alone", async () => {
    const shown = pageBrand(withLook, BASE);
    expect(shown.contentSecurityPolicy).toBe(pageContentSecurityPolicy(BASE));
    expect(shown.contentSecurityPolicy).toContain(
      "font-src https://metrics.acme.example/brand/fonts/;",
    );
    const pages = [
      String(await signInPage([], shown)),
      String(await consentPage(request, shown)),
      String(await deviceEntryPage(person, shown)),
      String(await deviceAnsweredPage("approve", shown)),
      String(
        await deviceReviewPage(
          {
            person,
            client: { id: "c1", name: "Claude" },
            scopes: [],
            resources: [],
            userCode: "ABCD",
            requestedFrom: null,
            requestedAt: new Date(),
            approvingFrom: null,
          },
          shown,
        ),
      ),
    ];
    for (const page of pages)
      expect(sheets(page)).toEqual([
        "/brand/palette.css",
        "/brand/access.css",
        "/brand/look.css",
      ]);
  });
});

describe("the sign-in page with a brand panel", () => {
  const split = loadBrand(
    bakedProject(
      { "logo.svg": SVG, "logo-dark.svg": SVG },
      brandJson({
        components: {
          ...brandJson().components,
          strip: { style: "gradient" },
          sign_in: {
            eyebrow: "Acme Metrics",
            headline: "Numbers you trust.\nIn one place.",
            line: "For every team.",
          },
        },
        paths: {
          ...brandJson().paths,
          logo: "/brand/logo.svg",
          logo_dark: "/brand/logo-dark.svg",
        },
        // Whatever the dark logo's path, own_logo decides which logo the page uses
        // (the build itself needs a `logo` before it takes a `logo-dark`).
        own_logo: true,
      }),
    ),
  );
  const splitApp = createApp({
    pool,
    gitSha: "3b5aa24",
    logger,
    auth,
    brand: split,
  });

  it("draws the brand panel in the picture's place and keeps the development sign-in", async () => {
    const page = await (await splitApp.request("/sign-in")).text();
    // Main's split page, with the panel where the picture and agent were.
    expect(page).toContain('<div class="split">');
    expect(page).not.toContain('class="visual"');
    expect(page).not.toContain('class="agent"');
    // A decorative aside beside the one main landmark and the one h1.
    expect(page).toContain('<aside class="brand-panel dark night">');
    expect(page).not.toMatch(/<section[^>]*brand-panel/);
    expect(
      page.slice(page.indexOf("<aside"), page.indexOf("</aside>")),
    ).not.toMatch(/aria-label|role=/);
    expect(page.indexOf("</main>")).toBeLessThan(page.indexOf("<aside"));
    expect(page.match(/<main[\s>]/g)).toHaveLength(1);
    expect(page.match(/<h1[\s>]/g)).toHaveLength(1);
    expect(page).toContain('<div class="strip"></div>');
    const panel = page.slice(page.indexOf("<aside"), page.indexOf("</aside>"));
    expect(panel).not.toMatch(/wordmark|class="name"|<img/);
    // The logo stays in the form column's corner.
    expect(page).toContain('<p class="corner logo">');
    expect(page).toMatch(/<img\s+src="\/brand\/logo\.svg"/);
    expect(page.indexOf("/brand/logo")).toBeLessThan(page.indexOf("<aside"));
    expect(page).toContain('<p class="eyebrow">Acme Metrics</p>');
    expect(page).toMatch(/Numbers you trust\.\s*<br \/>\s*In one place\./);
    expect(page).toContain('<p class="tagline">For every team.</p>');
    // With no provider, the plain development form (#137) beside the panel.
    expect(page).toContain('name="dev_email"');
    expect(page).toContain(
      "Development stack only: signs in by email, with no password.",
    );
    // The sign-in line once, in the footer, as on every split page.
    expect(page.split("Sign in with your Acme account.").length).toBe(2);
  });

  it("draws the panel for an OAuth client's request too, beside the column that names whom it signs in for", async () => {
    const page = await (
      await splitApp.request(
        `/sign-in?return=${encodeURIComponent("/api/auth/oauth2/authorize?client_id=c1")}`,
      )
    ).text();
    expect(page).toContain('<aside class="brand-panel dark night">');
    expect(page).toContain("An MCP client asks to connect as you.");
  });

  it("keeps the picture and the agent for a brand with no panel", async () => {
    const page = await (await app.request("/sign-in")).text();
    expect(page).toContain('<div class="visual" aria-hidden="true">');
    expect(page).toContain('<figure class="agent">');
    expect(page).not.toContain("brand-panel");
  });

  it("draws a panel of one headline with no name in it when the brand has no dark logo", async () => {
    const page = String(
      await signInPage(
        [],
        pageBrand(
          {
            ...DEFAULT_BRAND,
            name: "Acme Metrics",
            signIn: {
              eyebrow: "",
              headline: ["One source."],
              line: "",
              image: null,
              video: null,
              pauseButton: true,
              inset: "normal",
            },
          },
          BASE,
        ),
      ),
    );
    expect(page).toContain('<aside class="brand-panel dark night">');
    expect(
      page.slice(page.indexOf("<aside"), page.indexOf("</aside>")),
    ).not.toContain('class="name"');
    expect(page).not.toMatch(/class="(eyebrow|tagline|strip|visual)"/);
  });

  it("draws no name and no core logo in the panel for a project with no logo of its own", async () => {
    // mb build names the core's logo in paths.logo and paths.logo_dark then.
    const coreLogoPanel = loadBrand(
      bakedProject(
        { "logo.svg": SVG, "logo-dark.svg": SVG },
        {
          ...coreLogo,
          components: {
            ...brandJson().components,
            sign_in: { eyebrow: "", headline: "One source.", line: "" },
          },
        },
      ),
    );
    const page = await (
      await createApp({
        pool,
        gitSha: "3b5aa24",
        logger,
        auth,
        brand: coreLogoPanel,
      }).request("/sign-in")
    ).text();
    const panel = page.slice(page.indexOf("<aside"), page.indexOf("</aside>"));
    expect(panel).not.toMatch(/<img|logo|class="name"|Acme Metrics/);
    // The corner shows the mark and the name.
    const corner = page.slice(
      page.indexOf('class="corner'),
      page.indexOf("<aside"),
    );
    expect(corner).toContain("<span>Acme Metrics</span>");
  });

  it("escapes the panel's text", async () => {
    const hostile = pageBrand(
      {
        ...DEFAULT_BRAND,
        signIn: {
          eyebrow: HOSTILE,
          headline: [HOSTILE, HOSTILE],
          line: HOSTILE,
          image: null,
          video: null,
          pauseButton: true,
          inset: "normal",
        },
      },
      BASE,
    );
    const page = String(await signInPage([], hostile));
    expect(page).not.toContain("<script>");
    expect(page).not.toContain("<img src=x");
  });
});

describe("the sign-in panel's photo and video", () => {
  const panel = (
    paths: Record<string, string>,
    signIn: Record<string, unknown> = {},
  ) =>
    loadBrand(
      bakedProject(
        { "sign-in.jpg": SIGN_IN_JPEG, "sign-in.mp4": SIGN_IN_MP4 },
        brandJson({
          components: {
            ...brandJson().components,
            sign_in: { headline: "Numbers you trust.", ...signIn },
          },
          paths: { ...brandJson().paths, ...paths },
        }),
      ),
    );
  const photo = panel({ sign_in_image: "/brand/sign-in.jpg" });
  const moving = panel({
    sign_in_image: "/brand/sign-in.jpg",
    sign_in_video: "/brand/sign-in.mp4",
  });
  const appWith = (brand: typeof photo) =>
    createApp({ pool, gitSha: "3b5aa24", logger, auth, brand });
  const POLICY = `${CONTENT_SECURITY_POLICY}, ${pageContentSecurityPolicy(BASE)}`;

  it("draws the photo behind the text, decorative, under the same policy as before", async () => {
    const response = await appWith(photo).request("/sign-in");
    const page = await response.text();
    expect(page).toContain('<aside class="brand-panel dark night photo">');
    expect(page).toMatch(
      /<div class="backdrop">\s*<img src="\/brand\/sign-in\.jpg" alt="" \/>/,
    );
    expect(page).toContain('<div class="scrim"></div>');
    expect(page).not.toMatch(/<video|class="motion|<script/);
    expect(response.headers.get("content-security-policy")).toBe(POLICY);
    expect(response.headers.get("content-security-policy")).not.toContain(
      "media-src",
    );
  });

  it("draws a panel for a photo alone, with no text", async () => {
    const page = String(
      await signInPage(
        [],
        pageBrand(
          {
            ...DEFAULT_BRAND,
            signIn: {
              ...DEFAULT_BRAND.signIn,
              image: "/brand/sign-in.jpg",
            },
          },
          BASE,
        ),
      ),
    );
    expect(page).toContain("brand-panel dark night photo");
    expect(page).not.toContain('class="visual"');
    expect(page).not.toContain('class="hero"');
  });

  it("loops the video muted with no controls, plays it only where it shows, and adds media from /brand/ alone to the policy", async () => {
    const response = await appWith(moving).request("/sign-in");
    const page = await response.text();
    const video = /<video[^>]*>/.exec(page)?.[0] ?? "";
    for (const attribute of [
      "muted",
      "autoplay",
      "loop",
      "playsinline",
      'preload="metadata"',
      'poster="/brand/sign-in.jpg"',
      'aria-hidden="true"',
      'tabindex="-1"',
    ])
      expect(video).toContain(attribute);
    expect(video).not.toMatch(/controls|src=/);
    expect(page).toContain(
      `<source src="/brand/sign-in.mp4" type="video/mp4" media="${VIDEO_MEDIA}" />`,
    );
    expect(VIDEO_MEDIA).toBe(
      "(min-width: 1024px) and (prefers-reduced-motion: no-preference)",
    );
    // The pause control: a labelled checkbox outside every form, no script.
    expect(page).toMatch(
      /<input\s+class="motion"\s+id="brand-motion"\s+type="checkbox"\s+autocomplete="off"\s*\/>/,
    );
    expect(page).toMatch(/<label class="motion-toggle" for="brand-motion"/);
    expect(page).toContain("Pause the background video");
    expect(page).not.toContain("<script");
    expect(response.headers.get("content-security-policy")).toBe(
      `${CONTENT_SECURITY_POLICY}, default-src 'none'; style-src https://metrics.acme.example/brand/access.css https://metrics.acme.example/brand/palette.css https://metrics.acme.example/brand/look.css; font-src https://metrics.acme.example/brand/fonts/; img-src https://metrics.acme.example/brand/; media-src https://metrics.acme.example/brand/; base-uri 'none'; frame-ancestors 'none'`,
    );
  });

  it("draws no pause control when the project leaves it out, and keeps the looping video", async () => {
    const without = panel(
      {
        sign_in_image: "/brand/sign-in.jpg",
        sign_in_video: "/brand/sign-in.mp4",
      },
      { pause_button: false },
    );
    const page = await (await appWith(without).request("/sign-in")).text();
    expect(page).toMatch(/<video[^>]*\bautoplay\b[^>]*\bloop\b[^>]*>/);
    expect(page).toMatch(/<video[^>]*\bmuted\b/);
    expect(page).toContain(`media="${VIDEO_MEDIA}"`);
    expect(page).not.toContain("motion-toggle");
    expect(page).not.toContain("brand-motion");
    const kept = await (await appWith(moving).request("/sign-in")).text();
    expect(kept).toContain("motion-toggle");
    expect(kept).toContain("brand-motion");
  });

  it("draws the panel flush only when the project sets inset to none", async () => {
    const aside = async (signIn: Record<string, unknown>) =>
      (
        await (
          await appWith(
            panel({ sign_in_image: "/brand/sign-in.jpg" }, signIn),
          ).request("/sign-in")
        ).text()
      ).match(/<aside class="([^"]*)"/)?.[1] ?? "";
    expect((await aside({ inset: "none" })).split(" ")).toContain("flush");
    expect((await aside({ inset: "normal" })).split(" ")).not.toContain(
      "flush",
    );
    expect((await aside({})).split(" ")).not.toContain("flush");
  });

  it("adds media-src to the sign-in page's policy and to no consent or device page's", () => {
    const shown = pageBrand(
      {
        ...DEFAULT_BRAND,
        signIn: {
          ...DEFAULT_BRAND.signIn,
          image: "/brand/sign-in.jpg",
          video: "/brand/sign-in.mp4",
        },
      },
      BASE,
    );
    expect(shown.signInContentSecurityPolicy).toContain(
      "media-src https://metrics.acme.example/brand/;",
    );
    expect(shown.contentSecurityPolicy).not.toContain("media-src");
    expect(shown.contentSecurityPolicy).toBe(pageContentSecurityPolicy(BASE));
  });

  it("serves the video whole and in byte ranges, as Safari needs to play it", async () => {
    const app = appWith(moving);
    const size = SIGN_IN_MP4.length;
    const whole = await app.request("/brand/sign-in.mp4");
    expect(whole.status).toBe(200);
    expect(whole.headers.get("accept-ranges")).toBe("bytes");
    expect(whole.headers.get("content-type")).toBe("video/mp4");
    expect(whole.headers.get("x-content-type-options")).toBe("nosniff");
    expect(Buffer.from(await whole.arrayBuffer()).equals(SIGN_IN_MP4)).toBe(
      true,
    );
    const etag = whole.headers.get("etag") ?? "";
    const ranged = async (range: string, extra: Record<string, string> = {}) =>
      app.request("/brand/sign-in.mp4", { headers: { range, ...extra } });

    const first = await ranged("bytes=0-1");
    expect(first.status).toBe(206);
    expect(first.headers.get("content-range")).toBe(
      `bytes 0-1/${String(size)}`,
    );
    expect(first.headers.get("content-type")).toBe("video/mp4");
    expect(Buffer.from(await first.arrayBuffer())).toEqual(
      SIGN_IN_MP4.subarray(0, 2),
    );
    const open = await ranged("bytes=100-");
    expect(open.status).toBe(206);
    expect(open.headers.get("content-range")).toBe(
      `bytes 100-${String(size - 1)}/${String(size)}`,
    );
    const suffix = await ranged("bytes=-10");
    expect(Buffer.from(await suffix.arrayBuffer())).toEqual(
      SIGN_IN_MP4.subarray(size - 10),
    );
    const past = await ranged(`bytes=${String(size)}-`);
    expect(past.status).toBe(416);
    expect(past.headers.get("content-range")).toBe(`bytes */${String(size)}`);
    expect((await ranged(`bytes=0-${"9".repeat(40)}`)).status).toBe(206);
    // Several ranges, another unit or another version: the whole file.
    for (const [range, extra] of [
      ["bytes=0-1,4-5", {}],
      ["items=0-1", {}],
      ["bytes=0-1", { "if-range": '"another"' }],
    ] as const)
      expect((await ranged(range, extra)).status).toBe(200);
    expect((await ranged("bytes=0-1", { "if-range": etag })).status).toBe(206);
  });

  it("serves the photo and video by their one name each and nothing near them", async () => {
    const app = appWith(moving);
    expect(
      (await app.request("/brand/sign-in.jpg")).headers.get("content-type"),
    ).toBe("image/jpeg");
    for (const path of [
      "/brand/sign-in.mp4/",
      "/brand/Sign-in.mp4",
      "/brand/sign-in.mov",
      "/brand/sign-in.jpg.mp4",
      "/brand/sub/sign-in.mp4",
      "/brand/sign-in.webp",
    ]) {
      const response = await app.request(path);
      expect(response.status, path).toBeGreaterThanOrEqual(401);
    }
  });
});

describe("brand text on the api's pages is escaped", () => {
  const hostile = pageBrand(
    {
      ...DEFAULT_BRAND,
      name: HOSTILE,
      signInLine: HOSTILE,
      support: `https://x.example/?q=${HOSTILE}`,
      mark: `/brand/mark.svg?${HOSTILE}`,
    },
    BASE,
  );
  const pages = async () => [
    String(await signInPage([], hostile)),
    String(await consentPage(request, hostile)),
    String(await deviceEntryPage(person, hostile)),
    String(await deviceAnsweredPage("approve", hostile)),
    String(
      await deviceReviewPage(
        {
          person,
          client: { id: "c1", name: "Claude" },
          scopes: [],
          resources: [],
          userCode: "ABCD",
          requestedFrom: null,
          requestedAt: new Date(),
          approvingFrom: null,
        },
        hostile,
      ),
    ),
  ];

  it.each([0, 1, 2, 3, 4])("on page %i", async (index) => {
    const page = (await pages())[index] ?? "";
    expect(page).not.toContain("<script>");
    // Only the one <img> the page draws; the one in the text is escaped.
    expect(page.match(/<img /g)?.length ?? 0).toBeLessThanOrEqual(1);
    expect(page).not.toContain('"><img');
    expect(page).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });
});

describe("what the sign-in page shows", () => {
  const closed = createApp({
    pool,
    gitSha: "3b5aa24",
    logger,
    brand,
    auth: createAuth({
      authorizer: createAuthorizer(cerbosUrl()),
      audit: signInAudit,
      pool,
      deadlinePool: pool,
      rateLimitPool: pool,
      baseUrl: BASE,
      secret: "a-test-secret-of-at-least-32-characters",
      devSignIn: false,
      trustedProxies: [],
      logger,
      access: accessWith(),
      providers: {},
    }),
  });
  const shown = async (path: string, on = app) =>
    (await (await on.request(path)).text()).replaceAll(/\s+/g, " ");
  const REFUSAL = /Ask your admin to give you access\./;

  it("loads the core's stylesheet after the palette, by exact name, and no inline style or script", async () => {
    const page = await shown("/sign-in");
    expect(
      [...page.matchAll(/rel="stylesheet" href="([^"]+)"/g)].map(
        ([, at]) => at,
      ),
    ).toEqual(["/brand/palette.css", "/brand/access.css"]);
    expect(page).not.toMatch(/<style|<script|\sstyle=|\son[a-z]+=/i);
  });

  it("links a project's look.css last, after the core's stylesheet, and none when it has no look", async () => {
    const look = { body: new Uint8Array(), type: "text/css" };
    const withLook = {
      ...brand,
      files: new Map([...brand.files, ["look.css", look]]),
    };
    const page = String(await signInPage([], pageBrand(withLook, BASE)));
    expect(
      [...page.matchAll(/rel="stylesheet" href="([^"]+)"/g)].map(
        ([, at]) => at,
      ),
    ).toEqual(["/brand/palette.css", "/brand/access.css", "/brand/look.css"]);
    expect(await shown("/sign-in")).not.toContain("look.css");
  });

  it("links no palette the project lacks, and still its own stylesheet", async () => {
    const plain = createApp({ pool, gitSha: "3b5aa24", logger, auth });
    const page = await shown("/sign-in", plain);
    expect(page).toContain('href="/brand/access.css"');
    expect(page).not.toContain("palette.css");
  });

  it("says a refusal in its own words, whatever the address carries", async () => {
    expect(await shown("/sign-in")).not.toMatch(/role="alert"/);
    const refusal = await shown("/sign-in?error=access_denied");
    expect(refusal).toMatch(REFUSAL);
    expect(refusal).not.toContain("access/assignments.yml");
    const hostile = encodeURIComponent(HOSTILE);
    const page = await shown(
      `/sign-in?error=${hostile}&error_description=${hostile}`,
    );
    expect(page).toContain("Sign-in did not finish.");
    expect(page).not.toContain("alert(1)");
  });

  it("sends a refused sign-in from Better Auth's error page to that sentence, and leaves the bare page", async () => {
    const refused = await app.request(
      "/api/auth/error?error=access_denied&error_description=x",
    );
    expect(refused.status).toBe(303);
    expect(refused.headers.get("location")).toBe(
      "/sign-in?error=access_denied",
    );
    const hostile = await app.request(
      `/api/auth/error?error=${encodeURIComponent(`https://evil.example/\r\n${HOSTILE}`)}`,
    );
    const location = new URL(hostile.headers.get("location") ?? "", BASE);
    expect(location.origin).toBe(BASE.origin);
    expect(location.pathname).toBe("/sign-in");
    expect((await app.request("/api/auth/error")).status).toBe(200);
  });

  it("shows the MCP-client variant only for a client's request, with the two marks joined and one mark drawn", async () => {
    expect(await shown("/sign-in")).not.toContain("MCP client");
    const page = await shown(
      `/sign-in?return=${encodeURIComponent("/api/auth/oauth2/authorize?client_id=c1")}`,
    );
    expect(page).toContain("An MCP client asks to connect as you.");
    expect(page).toContain('class="marks"');
    expect(page.match(/<img /g)).toHaveLength(1);
    const forCli = await shown("/sign-in?return=/device");
    expect(forCli).not.toContain("MCP client");
    expect(forCli).toContain("The mb command line asks to connect as you.");
  });

  it("offers the dev sign-in only while the api has it, and the closed api signs nobody in through the form", async () => {
    expect(await shown("/sign-in")).toContain('name="dev_email"');
    expect(await shown("/sign-in", closed)).not.toContain("dev_email");
    const refused = await closed.request("/sign-in", {
      method: "POST",
      headers: {
        origin: BASE.origin,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "dev_email=ada%40acme.example",
    });
    expect(refused.status).toBe(404);
    expect(refused.headers.getSetCookie()).toEqual([]);
  });

  it("takes the dev form from this site's own page only", async () => {
    const refused = await app.request("/sign-in", {
      method: "POST",
      headers: {
        origin: BASE.origin,
        "sec-fetch-site": "cross-site",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "dev_email=ada%40acme.example",
    });
    expect(refused.status).toBe(403);
    expect(refused.headers.getSetCookie()).toEqual([]);
  });
});

describe("a client's own words on the consent page are escaped", () => {
  const shown = pageBrand(DEFAULT_BRAND, BASE);
  const hostile = async (registeredBy: "metadata" | "self") =>
    String(
      await consentPage(
        {
          ...request,
          client: { id: HOSTILE, name: HOSTILE, registeredBy },
          redirectUri: HOSTILE,
        },
        shown,
      ),
    );

  it.each(["metadata", "self"] as const)("registered by %s", async (how) => {
    const page = await hostile(how);
    expect(page).not.toContain("<script>");
    expect(page).not.toContain("<img");
    expect(page).not.toContain('"><img');
    expect(page).toContain("<bdi>&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(page).toContain(how === "self" ? "(name not checked)" : ">by<");
  });

  it("shows the redirect in mono, escaped, and a client's checked host", async () => {
    const page = String(
      await consentPage(
        {
          ...request,
          client: {
            id: "https://claude.ai/client.json",
            name: "Claude",
            registeredBy: "metadata",
          },
          redirectUri: `https://claude.example/cb?x=${HOSTILE}`,
        },
        shown,
      ),
    ).replaceAll(/\s+/g, " ");
    expect(page).toContain('<span class="mono">claude.ai</span>');
    expect(page).not.toContain("(name not checked)");
    expect(page).toContain("<strong>claude.example</strong>");
    expect(page).toContain(
      '<span class="mono">https://claude.example/cb?x=&lt;script&gt;',
    );
  });
});

describe("the pages that post a form keep the real Origin", () => {
  it("keeps same-origin on the consent and device pages and sets no policy that sends Origin: null", () => {
    expect(CONSENT_PAGE_HEADERS["Referrer-Policy"]).toBe("same-origin");
    // The policy comes with the brand's address, not from the constants.
    expect(CONSENT_PAGE_HEADERS).not.toHaveProperty("Content-Security-Policy");
    expect(SIGN_IN_PAGE_HEADERS).not.toHaveProperty("Referrer-Policy");
  });
});

describe("a brand that would put a link on a page is refused at start", () => {
  it.each(["javascript:alert(1)", "data:text/html,x", "http://help.example"])(
    "%s",
    (support) => {
      expect(() => loadBrand(bakedProject({}, brandJson({ support })))).toThrow(
        /support/,
      );
    },
  );
});
