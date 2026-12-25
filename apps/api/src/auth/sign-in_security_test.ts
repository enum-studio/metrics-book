import { DEFAULT_UI } from "../services/ui.js";
import {
  grantAccess,
  resetAccessFixtures,
} from "../../test/database-grants.js";
import { cerbosUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import { z } from "zod";
import { signInAudit } from "../../test/sign-in-audit.js";
import { randomInt, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, describe, expect, it, vi } from "vitest";
import { accessWith } from "../../test/access.js";
import { roleUrl } from "../../test/database.js";
import {
  CLIENT_ID,
  CLIENT_SECRET,
  type Claims,
  startOidcProvider,
} from "../../test/oidc-provider.js";
import type { AssignmentRule } from "../access/project-access.js";
import { createApp } from "../app.js";
import { logger } from "../../test/log-sink.js";
import { createAuth, cookiePrefixFor } from "./auth.js";
import { checkOidcDiscovery } from "./oidc-discovery.js";
import {
  googleFacts,
  microsoftFacts,
  type SignInProviders,
} from "./providers.js";
import { authorizeReturn, MAX_RETURN } from "./sign-in-page.js";

/** The session cookie's name on the http://localhost:3000 base URL these tests run on. */
const SESSION_COOKIE = `${cookiePrefixFor(new URL("http://localhost:3000"))}.session_token`;

// A test here signs in several times, each a round trip through the provider
// and Postgres, and timed out at the 5 s default on a loaded machine while
// passing alone. A longer limit, not a retry, which could hide a real hang.
vi.setConfig({ testTimeout: 20_000 });

const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const idp = await startOidcProvider();
const DOMAIN = `sign-in-${randomUUID()}.example.com`;
const BASE = "http://localhost:3000";
const TENANT = "8a2b1c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const CLIENTS: string[] = [];
const fixtureGrants: Promise<void>[] = [];
const fixtureScope = {};
afterAll(async () => {
  await resetAccessFixtures();
  await migrator.query(`delete from "user" where email like $1`, [
    `%@${DOMAIN}`,
  ]);
  await migrator.query("delete from rate_limit where key = any($1)", [
    CLIENTS.flatMap((client) => [
      `${client}|/sign-in/social`,
      `${client}|/callback/acme`,
    ]),
  ]);
  await Promise.all([pool.end(), migrator.end(), idp.close()]);
});

// As main.ts hands them over: the endpoints start-up checked.
const checked = await checkOidcDiscovery(idp.issuer, { loopbackHttp: true });
const ACME_OIDC = {
  id: "acme",
  issuer: idp.issuer,
  clientId: CLIENT_ID,
  clientSecret: CLIENT_SECRET,
  endpoints: {
    authorization: checked.authorizationEndpoint,
    token: checked.tokenEndpoint,
  },
};
const ACME: SignInProviders = { oidc: ACME_OIDC };

function apiWith(rules: AssignmentRule[], providers = ACME) {
  fixtureGrants.push(
    grantAccess(rules, ["acme", "google", "microsoft"], fixtureScope),
  );
  const auth = createAuth({
    authorizer: createAuthorizer(cerbosUrl()),
    audit: signInAudit,
    pool,
    deadlinePool: pool,
    rateLimitPool: pool,
    baseUrl: new URL(BASE),
    secret: "a-test-secret-of-at-least-32-characters",
    devSignIn: false,
    trustedProxies: ["127.0.0.1"],
    logger,
    access: accessWith(...rules),
    providers,
  });
  return createApp({ pool, gitSha: "3b5aa24", logger, auth });
}

function person(overrides: Partial<Claims> = {}): Claims {
  return {
    sub: randomUUID(),
    email: `${randomUUID()}@${DOMAIN}`,
    email_verified: true,
    ...overrides,
  };
}

/** The whole flow: the sign-in form, the provider, the callback. Answers the callback's redirect. */
async function signIn(
  app: ReturnType<typeof apiWith>,
  claims: Claims,
  form = "provider=acme",
  /** What the browser sends to the callback instead of the start's own cookies. */
  sent = (cookie: string) => cookie,
) {
  await Promise.all(fixtureGrants);
  idp.signsIn(claims);
  // A client address of its own each time, through the trusted proxy, so the
  // rate limit on starting a sign-in counts no other test's.
  const client = `10.${[1, 2, 3].map(() => String(randomInt(1, 255))).join(".")}`;
  CLIENTS.push(client);
  const started = await app.request(
    "/sign-in",
    {
      method: "POST",
      headers: {
        origin: BASE,
        "content-type": "application/x-www-form-urlencoded",
        "x-forwarded-for": client,
      },
      body: form,
    },
    { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
  );
  expect(started.status).toBe(303);
  const cookie = started.headers
    .getSetCookie()
    .map((each) => each.split(";")[0])
    .join("; ");
  const authorized = await fetch(started.headers.get("location") ?? "", {
    redirect: "manual",
  });
  const callback = new URL(authorized.headers.get("location") ?? "");
  expect(callback.pathname).toBe("/api/auth/callback/acme");
  const response = await app.request(
    `${callback.pathname}${callback.search}`,
    {
      headers: { cookie: sent(cookie), "x-forwarded-for": client },
    },
    { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
  );
  expect(response.status).toBe(302);
  return {
    location: response.headers.get("location") ?? "",
    cookies: response.headers.getSetCookie(),
  };
}

async function rowsOf(claims: Claims) {
  const { rows } = await migrator.query<{
    users: number;
    accounts: number;
    sessions: number;
    groups: string[] | null;
  }>(
    `select (select count(*)::int from "user" where email = $1) as users,
            (select count(*)::int from account where provider_id = 'acme' and account_id = $2) as accounts,
            (select count(*)::int from session join "user" on "user".id = session.user_id where email = $1) as sessions,
            (select groups from "user" where email = $1) as groups`,
    [claims.email, claims.sub],
  );
  return rows[0];
}

/** Where the callback sends a person no rule names. */
const REFUSED = "/api/auth/error?error=access_denied";

describe("signing in through the OIDC provider", () => {
  it("gives a person a rule names a session", async () => {
    const claims = person();
    const { location, cookies } = await signIn(
      apiWith([{ email: claims.email, roles: ["viewer"] }]),
      claims,
    );
    expect(location).toBe("/");
    expect(
      cookies.some((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`)),
    ).toBe(true);
    expect(await rowsOf(claims)).toMatchObject({
      users: 1,
      accounts: 1,
      sessions: 1,
    });
  });

  it("reads the state only from a cookie of our own name, not one a sibling host planted ahead of it", async () => {
    const claims = person();
    const app = apiWith([{ email: claims.email, roles: ["viewer"] }]);
    // Under a name that only JavaScript's trim() makes ours, a state is none:
    // a sign-in somebody else started cannot end in this browser.
    let planted = "";
    const refused = await signIn(app, claims, undefined, (cookie) => {
      planted = cookie
        .split("; ")
        .map((pair) => `\u00a0${pair}`)
        .join("; ");
      return planted;
    });
    expect(planted).toContain("state=");
    expect(refused.location).toContain("error=");
    expect(await rowsOf(claims)).toMatchObject({ sessions: 0 });
    // Ahead of the browser's own it changes nothing.
    const own = await signIn(
      app,
      claims,
      undefined,
      (cookie) => `${planted}; ${cookie}`,
    );
    expect(own.location).toBe("/");
    expect(await rowsOf(claims)).toMatchObject({ sessions: 1 });
  });

  it("refuses a person no rule names at the callback, writing no user, account or session", async () => {
    const claims = person();
    const { location, cookies } = await signIn(
      apiWith([{ email: `someone-else@${DOMAIN}`, roles: ["viewer"] }]),
      claims,
    );
    expect(location).toContain(REFUSED);
    expect(
      cookies.filter(
        (cookie) =>
          cookie.includes("session_token=") && !cookie.includes("Max-Age=0"),
      ),
    ).toEqual([]);
    expect(await rowsOf(claims)).toMatchObject({
      users: 0,
      accounts: 0,
      sessions: 0,
    });
  });

  it("matches a domain rule only when the provider says the email is verified", async () => {
    const app = apiWith([{ domain: DOMAIN, roles: ["viewer"] }]);
    const unverified = person({ email_verified: false });
    expect((await signIn(app, unverified)).location).toContain(REFUSED);
    expect(await rowsOf(unverified)).toMatchObject({
      users: 0,
      accounts: 0,
      sessions: 0,
    });
    expect((await signIn(app, person())).location).toBe("/");
  });

  it("matches a group rule on the ID token's groups, and stops when the provider drops the group", async () => {
    const app = apiWith([
      { idp_group: "analysts", provider: "acme", roles: ["analyst"] },
    ]);
    const claims = person({ groups: ["analysts", "staff"] });
    expect((await signIn(app, claims)).location).toBe("/");
    expect(await rowsOf(claims)).toMatchObject({
      sessions: 1,
      groups: ["analysts", "staff"],
    });
    expect(
      (await signIn(app, { ...claims, groups: ["staff"] })).location,
    ).toContain(REFUSED);
    expect(await rowsOf(claims)).toMatchObject({
      users: 1,
      sessions: 1,
      groups: ["staff"],
    });
  });

  it("refuses the next sign-in of a person whose rule was removed", async () => {
    const claims = person();
    expect(
      (
        await signIn(
          apiWith([{ email: claims.email, roles: ["viewer"] }]),
          claims,
        )
      ).location,
    ).toBe("/");
    expect((await signIn(apiWith([]), claims)).location).toContain(REFUSED);
    expect(await rowsOf(claims)).toMatchObject({ users: 1, sessions: 1 });
  });

  it("refuses an ID token the provider's keys did not sign", async () => {
    const claims = person();
    idp.forgeTokens(true);
    try {
      const { location } = await signIn(
        apiWith([{ email: claims.email, roles: ["viewer"] }]),
        claims,
      );
      expect(location).toContain("/api/auth/error?error=");
    } finally {
      idp.forgeTokens(false);
    }
    expect(await rowsOf(claims)).toMatchObject({ users: 0, accounts: 0 });
  });
});

describe("what each provider proves", () => {
  const google = (claims: Record<string, unknown>) =>
    googleFacts({ email: "ana@acme.example", email_verified: true, ...claims });

  it("verifies a Google domain only when the ID token's hd is the email's domain", () => {
    expect(google({ hd: "acme.example" })).toEqual({
      emailVerifiedAtSignIn: true,
      domainVerified: true,
      groups: [],
      provider: "google",
    });
    expect(google({}).domainVerified).toBe(false);
    expect(google({ hd: "other.example" }).domainVerified).toBe(false);
    expect(google({ hd: "acme.example", email_verified: false })).toMatchObject(
      {
        emailVerifiedAtSignIn: false,
        domainVerified: false,
      },
    );
  });

  describe("for Microsoft, vouches for the email and domain", () => {
    const member = {
      email: "member@acme.example",
      tid: TENANT,
      xms_edov: true,
      acct: 0,
    };

    it("when the token is the configured tenant's, its domain is verified and the account is a member", () => {
      expect(microsoftFacts(member, TENANT)).toEqual({
        emailVerifiedAtSignIn: true,
        domainVerified: true,
        groups: [],
        provider: "microsoft",
      });
    });

    it.each([
      ["another tenant", { ...member, tid: randomUUID() }],
      ["no xms_edov", { tid: TENANT, acct: 0 }],
      ["xms_edov false", { ...member, xms_edov: false }],
      ["a guest", { ...member, acct: 1 }],
      [
        "no acct, which cannot rule out a guest",
        { tid: TENANT, xms_edov: true },
      ],
    ])("for nobody with %s", (_name, claims) => {
      expect(
        microsoftFacts({ email: member.email, ...claims }, TENANT),
      ).toMatchObject({
        emailVerifiedAtSignIn: false,
        domainVerified: false,
      });
    });
  });
});

describe("what a sign-in changes about a person", () => {
  const STAFF: AssignmentRule = {
    idp_group: "staff",
    provider: "acme",
    roles: ["viewer"],
  };
  const emailsOf = async (sub: string) =>
    (
      await migrator.query<{ email: string }>(
        `select "user".email from "user" join account on account.user_id = "user".id where account.account_id = $1`,
        [sub],
      )
    ).rows.map(({ email }) => email);

  it("refuses the next sign-in when the provider stops saying the same address is verified", async () => {
    const claims = person();
    const app = apiWith([{ email: claims.email, roles: ["admin"] }]);
    expect((await signIn(app, claims)).location).toBe("/");
    expect(
      (await signIn(app, { ...claims, email_verified: false })).location,
    ).toContain(REFUSED);
  });

  it("refuses an address the provider has not verified, leaving the person's own on file", async () => {
    const claims = person({ groups: ["staff"] });
    const victim = `cfo-${randomUUID()}@${DOMAIN}`;
    const app = apiWith([STAFF, { email: victim, roles: ["admin"] }]);
    expect((await signIn(app, claims)).location).toBe("/");

    const { location } = await signIn(app, {
      ...claims,
      email: victim,
      email_verified: false,
    });

    expect(location).toContain("/api/auth/error?error=email_not_verified");
    expect(await emailsOf(claims.sub)).toEqual([claims.email]);
    expect(await rowsOf({ ...claims, email: victim })).toMatchObject({
      users: 0,
    });
    // The address is still the victim's to sign in with.
    expect((await signIn(app, person({ email: victim }))).location).toBe("/");
  });

  it("makes no account for an address the provider has not verified, so its owner can still sign in", async () => {
    const victim = `ceo-${randomUUID()}@${DOMAIN}`;
    const attacker = person({
      email: victim,
      email_verified: false,
      groups: ["staff"],
    });
    const app = apiWith([STAFF, { email: victim, roles: ["admin"] }]);

    const { location } = await signIn(app, attacker);

    expect(location).toContain("/api/auth/error?error=email_not_verified");
    expect(await rowsOf(attacker)).toMatchObject({ users: 0, accounts: 0 });
    expect((await signIn(app, person({ email: victim }))).location).toBe("/");
  });

  it.each([true, false])(
    "refuses a rename to an address another person holds, with a sentence not a 500, verified %j",
    async (verified) => {
      const owner = person({ groups: ["staff"] });
      const renamer = person({ groups: ["staff"] });
      const app = apiWith([STAFF]);
      expect((await signIn(app, owner)).location).toBe("/");
      expect((await signIn(app, renamer)).location).toBe("/");

      const { location } = await signIn(app, {
        ...renamer,
        email: owner.email.toUpperCase(),
        email_verified: verified,
      });

      // An unverified address is refused the same whether or not a row holds it.
      expect(location).toContain(
        verified
          ? "/api/auth/error?error=email_taken"
          : "/api/auth/error?error=email_not_verified",
      );
      expect(await emailsOf(renamer.sub)).toEqual([renamer.email]);
      expect((await signIn(app, owner)).location).toBe("/");
    },
  );

  it("takes a new address the provider has verified", async () => {
    const claims = person({ groups: ["staff"] });
    const moved = `moved-${randomUUID()}@${DOMAIN}`;
    const app = apiWith([STAFF]);
    expect((await signIn(app, claims)).location).toBe("/");
    expect((await signIn(app, { ...claims, email: moved })).location).toBe("/");
    expect(await emailsOf(claims.sub)).toEqual([moved]);
  });

  it("refuses more than 256 groups before the write, for a new person and an existing one", async () => {
    const app = apiWith([STAFF]);
    const many = [
      "staff",
      ...Array.from({ length: 256 }, (_, n) => `g${String(n)}`),
    ];
    const fresh = person({ groups: many });
    expect((await signIn(app, fresh)).location).toContain(
      "/api/auth/error?error=too_many_groups",
    );
    expect(await rowsOf(fresh)).toMatchObject({ users: 0 });

    const existing = person({ groups: ["staff"] });
    expect((await signIn(app, existing)).location).toBe("/");
    expect(
      (await signIn(app, { ...existing, groups: many })).location,
    ).toContain("/api/auth/error?error=too_many_groups");
    expect(await rowsOf(existing)).toMatchObject({ groups: ["staff"] });
  });
});

describe("the sign-in page", () => {
  const all: SignInProviders = {
    ...ACME,
    google: { clientId: "google-client", clientSecret: "google-secret" },
    microsoft: {
      clientId: "microsoft-client",
      clientSecret: "microsoft-secret",
      tenantId: TENANT,
    },
  };

  it("refuses to be framed", async () => {
    const response = await apiWith([]).request("/sign-in");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain(
      "frame-ancestors 'none'",
    );
    expect(response.headers.get("x-frame-options")).toBe("DENY");
  });

  it("starts no sign-in from a form another site posts", async () => {
    const post = (site: string) =>
      apiWith([]).request(
        "/sign-in",
        {
          method: "POST",
          headers: {
            origin: BASE,
            "sec-fetch-site": site,
            "content-type": "application/x-www-form-urlencoded",
            "x-forwarded-for": "10.9.9.9",
          },
          body: "provider=acme",
        },
        { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
      );
    for (const site of ["cross-site", "Cross-Site", "same-site", "none"]) {
      const refused = await post(site);
      expect(refused.status, site).toBe(403);
      expect(refused.headers.get("location")).toBeNull();
      expect(await refused.json()).toEqual({
        error: "A sign-in can only be started from this site's own page.",
      });
    }
    expect((await post("same-origin")).status).toBe(303);
  });

  it("starts a sign-in for a client that sends no Sec-Fetch-Site, which is no browser", async () => {
    const response = await apiWith([]).request(
      "/sign-in",
      {
        method: "POST",
        headers: {
          origin: BASE,
          "content-type": "application/x-www-form-urlencoded",
          "x-forwarded-for": "10.9.9.8",
        },
        body: "provider=acme",
      },
      { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
    );
    expect(response.status).toBe(303);
  });

  it("asks Google and Microsoft to let a person choose the account", async () => {
    for (const [provider, host] of [
      ["google", "accounts.google.com"],
      ["microsoft", "login.microsoftonline.com"],
    ] as const) {
      const response = await apiWith([], all).request(
        "/sign-in",
        {
          method: "POST",
          headers: {
            origin: BASE,
            "sec-fetch-site": "same-origin",
            "content-type": "application/x-www-form-urlencoded",
            "x-forwarded-for": provider === "google" ? "10.9.8.1" : "10.9.8.2",
          },
          body: `provider=${provider}`,
        },
        { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
      );
      expect(response.status, provider).toBe(303);
      const location = new URL(response.headers.get("location") ?? "");
      expect(location.host, provider).toBe(host);
      expect(location.searchParams.get("prompt"), provider).toBe(
        "select_account",
      );
    }
  });

  it("offers a button for each configured provider and no other", async () => {
    const offered = async (providers: SignInProviders) => {
      const page = await (
        await apiWith([], providers).request("/sign-in")
      ).text();
      return [...page.matchAll(/<button name="provider" value="([^"]+)"/g)]
        .map(([, id]) => id)
        .toSorted();
    };
    expect(await offered(ACME)).toEqual(["acme"]);
    expect(await offered(all)).toEqual(["acme", "google", "microsoft"]);
  });

  it("shows the declared providers in the declared order, under the declared OIDC name", async () => {
    const declared: SignInProviders = {
      ...all,
      oidc: { ...ACME_OIDC, label: "Acme <b>SSO</b>" },
      order: ["microsoft", "oidc", "google"],
    };
    const page = await (await apiWith([], declared).request("/sign-in")).text();
    expect(
      [...page.matchAll(/<button name="provider" value="([^"]+)"/g)].map(
        ([, id]) => id,
      ),
    ).toEqual(["microsoft", "acme", "google"]);
    // The label is text on the page, never markup.
    expect(page).toContain("Continue with Acme &lt;b&gt;SSO&lt;/b&gt;");
    expect(page).not.toContain("<b>SSO</b>");
  });

  it("shows no provider the declaration leaves out", async () => {
    const page = await (
      await apiWith([], { ...all, order: ["google"] }).request("/sign-in")
    ).text();
    expect(
      [...page.matchAll(/<button name="provider" value="([^"]+)"/g)].map(
        ([, id]) => id,
      ),
    ).toEqual(["google"]);
  });

  it("ends only the api's session on sign-out, though the provider names an end_session_endpoint", async () => {
    const { socialProviders } = await createAuth({
      authorizer: createAuthorizer(cerbosUrl()),
      audit: signInAudit,
      pool,
      deadlinePool: pool,
      rateLimitPool: pool,
      baseUrl: new URL(BASE),
      secret: "a-test-secret-of-at-least-32-characters",
      devSignIn: false,
      trustedProxies: [],
      logger,
      access: accessWith(),
      providers: ACME,
    }).$context;
    const provider = socialProviders.find(({ id }) => id === "acme");
    expect(provider).toBeDefined();
    expect(await provider?.createEndSessionURL?.({})).toBeNull();
  });

  it("serves each configured provider's callback, and answers 404 for any other", async () => {
    const app = apiWith([], all);
    for (const provider of ["acme", "google", "microsoft"]) {
      expect(
        (await app.request(`/api/auth/callback/${provider}`)).status,
        provider,
      ).toBe(302);
    }
    expect((await app.request("/api/auth/callback/github")).status).toBe(404);
    expect(
      (await apiWith([], ACME).request("/api/auth/callback/google")).status,
    ).toBe(404);
  });
});

describe("where a sign-in returns to a screen", () => {
  const ADMITTED = [
    "/",
    "/catalog",
    "/catalog/metrics/ecommerce_sales/total_net_sales_excl_vat/values?period=12m",
    "/catalog/lineage/stg_orders?up=2&level=columns",
    "/search?q=net%20sales",
    "/admin/ops?range=7d",
    // A shared link opened without a session keeps its filters.
    "/pages/sales/overview?country=%5B%22DK%22%5D&period=last_month",
  ];
  const REJECTED = [
    "//evil.example/catalog",
    "/\\evil.example",
    "/%5Cevil.example",
    "/%5cevil.example",
    "/%2F%2Fevil.example",
    "/catalog/%2f%2fevil.example",
    "/catalog/%252F%252Fevil.example",
    "/catalog/%255Cevil.example",
    "/\t/evil.example",
    "/catalog\n",
    "/catalog/\t/evil.example",
    "/catalog/a b",
    "/catalog/\r\nset-cookie:x=1",
    "/catalog/%zz",
    "/api/auth/oauth2/authorize?\r\nSet-Cookie: a=b",
    "https://evil.example/catalog",
    "javascript:alert(1)",
    "catalog",
    "/api/v1/metrics",
    "/api/auth/sign-out",
    "/administration",
    "/sign-in",
    "/catalog/../device?user_code=X",
    "/catalog/%2e%2e/api/v1/metrics",
    "/reports/../api/auth/oauth2/authorize?client_id=x",
    "/catalog/./../consent?x=1",
    "/catalog/%2E%2E/%2E%2E/x",
    "/admin/../catalog",
  ];

  it("admits a same-origin screen path from the SPA's route table", () => {
    for (const path of ADMITTED)
      expect(authorizeReturn(path, DEFAULT_UI), path).toBe(path);
  });

  it("refuses every other form", () => {
    for (const path of REJECTED)
      expect(authorizeReturn(path, DEFAULT_UI), path).toBe("");
  });

  it("refuses a return address longer than 2048 characters", () => {
    const at = (length: number) => `/catalog?q=${"a".repeat(length - 11)}`;
    expect(at(MAX_RETURN)).toHaveLength(2048);
    expect(authorizeReturn(at(MAX_RETURN), DEFAULT_UI)).toBe(at(MAX_RETURN));
    expect(authorizeReturn(at(MAX_RETURN + 1), DEFAULT_UI)).toBe("");
  });

  it("carries an admitted path into the form, and a refused one not at all", async () => {
    const app = apiWith([]);
    const returnField = async (path: string) => {
      const page = await (
        await app.request(`/sign-in?return=${encodeURIComponent(path)}`)
      ).text();
      return /name="return_to"\s+value="([^"]*)"/.exec(page)?.[1] ?? null;
    };
    expect(await returnField("/catalog/terms?q=a")).toBe("/catalog/terms?q=a");
    expect(await returnField("//evil.example/catalog")).toBeNull();
  });

  it("says the session ended only when the SPA sends the reader back, in the page's own words", async () => {
    const app = apiWith([]);
    const page = async (query: string) =>
      (await app.request(`/sign-in${query}`)).text();
    const ENDED = "Your session ended. Sign in to carry on where you were.";
    const returned = await page(
      `?ended=1&return=${encodeURIComponent("/admin/ops?range=7d")}`,
    );
    expect(returned.replace(/\s+/g, " ")).toContain(ENDED);
    expect(returned).toContain('value="/admin/ops?range=7d"');
    // A hostile return beside it is still dropped; the line alone stays.
    const hostile = await page(
      `?ended=1&return=${encodeURIComponent("//evil.example/catalog")}`,
    );
    expect(hostile.replace(/\s+/g, " ")).toContain(ENDED);
    expect(hostile).not.toContain("evil.example");
    for (const query of ["", "?ended=0", "?ended=%3Cscript%3E"]) {
      const quiet = await page(query);
      expect(quiet.replace(/\s+/g, " "), query).not.toContain(ENDED);
      expect(quiet, query).not.toContain("<script>");
    }
  });

  it("lands on the admitted path once signed in, and on / for a refused one", async () => {
    const cases: [string, string][] = [
      ...ADMITTED.map((each): [string, string] => [each, each]),
      ...REJECTED.map((each): [string, string] => [each, "/"]),
    ];
    for (const [path, landing] of cases) {
      const claims = person();
      const { location } = await signIn(
        apiWith([{ email: claims.email, roles: ["viewer"] }]),
        claims,
        `provider=acme&return_to=${encodeURIComponent(path)}`,
      );
      expect(location, path).toBe(landing);
    }
  });
});

it("retains the provider subject without any provider token, including on returning sign-in", async () => {
  const claims = person();
  const app = apiWith([{ email: claims.email, roles: ["viewer"] }]);
  for (let attempt = 0; attempt < 2; attempt++) {
    expect((await signIn(app, claims)).location).toBe("/");
    const { rows } = await migrator.query(
      "select account_id, access_token, refresh_token, id_token from account where provider_id = 'acme' and account_id = $1",
      [claims.sub],
    );
    expect(rows).toEqual([
      {
        account_id: claims.sub,
        access_token: null,
        refresh_token: null,
        id_token: null,
      },
    ]);
  }
  for (const token of ["access", "refresh", "id"] as const) {
    const statements = {
      access:
        "update account set access_token = 'planted_provider_token' where account_id = $1",
      refresh:
        "update account set refresh_token = 'planted_provider_token' where account_id = $1",
      id: "update account set id_token = 'planted_provider_token' where account_id = $1",
    };
    await expect(
      migrator.query(statements[token], [claims.sub]),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "account_no_provider_tokens_check",
    });
  }
});

it("refuses Unicode case folding before Better Auth can grant another address's rule", async () => {
  const claims = person({ email: `Kate@${DOMAIN}` });
  const app = apiWith([{ email: `kate@${DOMAIN}`, roles: ["admin"] }]);
  expect((await signIn(app, claims)).location).toContain("access_denied");
  expect(await rowsOf({ ...claims, email: `kate@${DOMAIN}` })).toMatchObject({
    users: 0,
    accounts: 0,
    sessions: 0,
  });
  expect(
    googleFacts({ email: claims.email, email_verified: true, hd: DOMAIN }),
  ).toMatchObject({ emailVerifiedAtSignIn: false, domainVerified: false });
  expect(
    microsoftFacts(
      { email: claims.email, tid: TENANT, xms_edov: true, acct: 0 },
      TENANT,
    ),
  ).toMatchObject({ emailVerifiedAtSignIn: false, domainVerified: false });
});

it("requires email verification on a group's first sign-in while keeping returning group members", async () => {
  const claims = person({ email_verified: false, groups: ["finance"] });
  const app = apiWith([
    { provider: "acme", idp_group: "finance", roles: ["viewer"] },
  ]);
  expect((await signIn(app, claims)).location).toContain("email_not_verified");
  expect(await rowsOf(claims)).toMatchObject({ users: 0, sessions: 0 });
  expect(
    (await signIn(app, { ...claims, email_verified: true })).location,
  ).toBe("/");
  expect((await signIn(app, claims)).location).toBe("/");
  expect(await rowsOf(claims)).toMatchObject({ users: 1, sessions: 2 });
});

it("attributes a refused rename to the returning person instead of the held address", async () => {
  const app = apiWith([
    { provider: "acme", idp_group: "staff", roles: ["viewer"] },
  ]);
  const owner = person({ groups: ["staff"] });
  const returning = person({ groups: ["staff"] });
  expect((await signIn(app, owner)).location).toBe("/");
  expect((await signIn(app, returning)).location).toBe("/");
  for (const verified of [true, false]) {
    expect(
      (
        await signIn(app, {
          ...returning,
          email: owner.email,
          email_verified: verified,
        })
      ).location,
    ).toContain(verified ? "email_taken" : "email_not_verified");
  }
  const { rows } = await pool.query<{ principal_id: string; count: number }>(
    "select principal_id, count(*)::int as count from audit_event where action = 'sign_in' and decision = 'deny' and principal_id = any($1) group by principal_id",
    [[owner.email, returning.email]],
  );
  expect(rows).toEqual([{ principal_id: returning.email, count: 2 }]);
});

it.each([[undefined], [null], [42], [{}], [[]]])(
  "does not verify a non-string provider address %j",
  (email) => {
    expect(googleFacts({ email, email_verified: true })).toMatchObject({
      emailVerifiedAtSignIn: false,
      domainVerified: false,
    });
    expect(
      microsoftFacts({ email, tid: TENANT, xms_edov: true, acct: 0 }, TENANT),
    ).toMatchObject({ emailVerifiedAtSignIn: false, domainVerified: false });
  },
);

it("records unproven first sign-ins, free-address renames and excess groups under their own evidence", async () => {
  const app = apiWith([
    { provider: "acme", idp_group: "staff", roles: ["viewer"] },
  ]);
  const fresh = person({ groups: ["staff"], email_verified: false });
  expect((await signIn(app, fresh)).location).toContain("email_not_verified");
  const returning = person({ groups: ["staff"] });
  expect((await signIn(app, returning)).location).toBe("/");
  const free = person().email;
  expect(
    (await signIn(app, { ...returning, email: free, email_verified: false }))
      .location,
  ).toContain("email_not_verified");
  for (const claims of [
    person({ groups: Array(257).fill("staff") }),
    { ...returning, groups: Array(257).fill("staff") },
  ]) {
    expect((await signIn(app, claims)).location).toContain("too_many_groups");
    const rows = await pool.query<{ reason: string }>(
      "select reason from audit_event where action='sign_in' and decision='deny' and principal_id=$1",
      [claims.email],
    );
    expect(
      rows.rows.map((row): unknown => JSON.parse(row.reason)),
    ).toContainEqual(expect.objectContaining({ verified: true }));
  }
  const rows = await pool.query<{ principal_id: string; reason: string }>(
    "select principal_id, reason from audit_event where action='sign_in' and decision='deny' and principal_id=any($1) order by id",
    [[fresh.email, returning.email, free]],
  );
  expect(
    rows.rows.map((row) => [
      row.principal_id,
      z.object({ verified: z.boolean() }).parse(JSON.parse(row.reason))
        .verified,
    ]),
  ).toEqual([
    [fresh.email, false],
    [returning.email, false],
    [returning.email, true],
  ]);
});

it("R7 an open instance completes provider sign-in using cookie state without verification writes", async () => {
  const claims = person();
  await grantAccess([{ email: claims.email, roles: ["viewer"] }], ["acme"]);
  const auth = createAuth({
    authorizer: createAuthorizer(cerbosUrl()),
    audit: signInAudit,
    pool,
    deadlinePool: pool,
    rateLimitPool: pool,
    baseUrl: new URL(BASE),
    secret: "a-test-secret-of-at-least-32-characters",
    devSignIn: false,
    trustedProxies: ["127.0.0.1"],
    logger,
    access: accessWith({ email: claims.email, roles: ["viewer"] }),
    providers: ACME,
    anonymous: { version: 1, roles: ["viewer"] },
    readAnonymousDisk: () => Promise.resolve({ bavail: 500, blocks: 1000 }),
  });
  const app = createApp({ pool, gitSha: "3b5aa24", logger, auth });
  const statements = vi.spyOn(pool, "query");
  try {
    const signed = await signIn(app, claims);
    const cookie = signed.cookies.map((each) => each.split(";")[0]).join("; ");
    expect(
      (await app.request("/api/auth/list-sessions", { headers: { cookie } }))
        .status,
    ).toBe(200);
    const writes = statements.mock.calls.filter(([statement]) => {
      const text =
        typeof statement === "string"
          ? statement
          : z.object({ text: z.string() }).parse(statement).text;
      return /insert into "verification"/u.test(text);
    }).length;
    expect(writes).toBe(0);
    expect(await rowsOf(claims)).toMatchObject({
      users: 1,
      accounts: 1,
      sessions: 1,
    });
  } finally {
    statements.mockRestore();
    app.authenticate.close();
    auth.anonymousLimits?.close();
  }
});
