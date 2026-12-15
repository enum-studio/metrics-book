import {
  grantAccess,
  resetAccessFixtures,
} from "../../test/database-grants.js";
import { beforeAll } from "vitest";
import { cerbosUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import { signInAudit } from "../../test/sign-in-audit.js";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, describe, expect, it, vi } from "vitest";
import { projectWith } from "../../test/access.js";
import { roleUrl } from "../../test/database.js";
import { createApp } from "../app.js";
import { loadConfig } from "../config.js";
import { logger } from "../../test/log-sink.js";
import { createAuth, cookiePrefixFor } from "./auth.js";
import { signInPage } from "./sign-in-page.js";
import { pageBrand } from "../brand/page.js";
import { DEFAULT_BRAND } from "../brand/load.js";

/** The session cookie's name on the http://localhost:3000 base URL these tests run on. */
const SESSION_COOKIE = `${cookiePrefixFor(new URL("http://localhost:3000"))}.session_token`;

it("the page hides a supplied dev address when its own gate is closed", async () => {
  const page = String(
    await signInPage(
      [],
      pageBrand(DEFAULT_BRAND, new URL("http://localhost:3000")),
      {
        devSignIn: false,
        devEmail: "synthetic-page-canary@example.com",
      },
    ),
  );
  expect(page).not.toContain("synthetic-page-canary@example.com");
  expect(page).not.toContain('name="dev_email"');
});

const pageFor = async (
  providers: { id: string; name: string }[],
  state: { devSignIn: boolean },
) =>
  String(
    await signInPage(
      providers,
      pageBrand(DEFAULT_BRAND, new URL("http://localhost:3000")),
      { ...state, devEmail: "" },
    ),
  );

it("with no provider, the dev sign-in is a plain form without the setup lines or a panel", async () => {
  const page = await pageFor([], { devSignIn: true });
  expect(page).toContain('<label for="dev-email">Email</label>');
  expect(page).toContain('name="dev_email"');
  expect(page).toContain('autocomplete="off"');
  expect(page).toContain('action="/sign-in"');
  expect(page).toContain('method="post"');
  expect(page).toContain('<button class="primary">Sign in</button>');
  expect(page).toContain(
    "Development stack only: signs in by email, with no password.",
  );
  expect(page).not.toContain("No way to sign in");
  expect(page).not.toContain("Ask your admin to add you");
  expect(page).not.toContain("Open because this api runs in development");
  expect(page).not.toContain("panel");
  expect(page).not.toContain("Development sign-in");
});

it("with no provider and no dev sign-in, the page still says no way to sign in is set up", async () => {
  const page = await pageFor([], { devSignIn: false });
  expect(page).toContain("No way to sign in is set up yet.");
  expect(page).toContain("Ask your admin to add you.");
  expect(page).not.toContain('name="dev_email"');
});

it("with providers and the dev sign-in, the dev form stays marked as development", async () => {
  const page = await pageFor([{ id: "google", name: "Google" }], {
    devSignIn: true,
  });
  expect(page).toContain("Continue with Google");
  expect(page).toContain("Development sign-in");
  expect(page).toContain("panel dev");
});

// Passing alone but timing out at the 5 s default on a loaded machine: a
// longer limit, not a retry, which could hide a real hang.
vi.setConfig({ testTimeout: 20_000 });

const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
// Signing in through the app commits, so the people it made go afterwards.
// api_rw may not delete a user; the migrator owns the table.
const EMAIL_DOMAIN = `dev-sign-in-${randomUUID()}.example.com`;
const LONG_EMAIL = `${"a".repeat(250)}@${EMAIL_DOMAIN}`;
const EXAMPLE_PROJECT = fileURLToPath(
  new URL("../../../../examples/ecommerce", import.meta.url),
);
afterAll(async () => {
  await resetAccessFixtures();
  await migrator.query(
    `delete from "user" where email like $1 or email = 'dev@metrics-book.test'`,
    [`%@${EMAIL_DOMAIN}`],
  );
  await Promise.all([pool.end(), migrator.end()]);
});

const ENVIRONMENT = {
  DATABASE_URL: roleUrl("api_rw"),
  DATABASE_ALLOWED_HOSTS: new URL(roleUrl("api_rw")).hostname,
  PUBLIC_BASE_URL: "http://localhost:3000",
  GIT_SHA: "3b5aa24".padEnd(40, "0"),
  LOG_LEVEL: "error",
  AUTH_SECRET: "0f".repeat(32),
  // Production requires it; the other locks are what these tests vary.
  TRUSTED_PROXIES: "127.0.0.1",
  PROJECT_ROOT: projectWith(
    { email: `someone@${EMAIL_DOMAIN}`, roles: ["viewer"] },
    { email: LONG_EMAIL, roles: ["viewer"] },
  ),
};

/** The app main.ts would build from this environment, its locks read by loadConfig. */
function startedWith(locks: Record<string, string | undefined>) {
  if (locks.PROJECT_ROOT === EXAMPLE_PROJECT)
    locks = { ...locks, PROJECT_ROOT: projectWith() };
  const config = loadConfig({ ...ENVIRONMENT, ...locks });
  const auth = createAuth({
    authorizer: createAuthorizer(cerbosUrl()),
    audit: signInAudit,
    pool,
    deadlinePool: pool,
    rateLimitPool: pool,
    baseUrl: config.publicBaseUrl,
    secret: config.authSecret,
    devSignIn: config.devSignIn,
    trustedProxies: config.trustedProxies,
    logger,
    access: config.access,
    providers: config.signInProviders,
  });
  return {
    auth,
    app: createApp({ pool, gitSha: config.gitSha, logger, auth }),
  };
}

function signIn(
  app: ReturnType<typeof createApp>,
  path: string,
  email = `someone@${EMAIL_DOMAIN}`,
) {
  return app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email }),
  });
}

beforeAll(async () => {
  await grantAccess([
    {
      email: "dev@metrics-book.test",
      provider: "dev",
      roles: ["admin", "viewer"],
    },
    { email: `someone@${EMAIL_DOMAIN}`, roles: ["viewer"] },
    { email: LONG_EMAIL, roles: ["viewer"] },
  ]);
});
const LOCAL = "http://localhost:3000";
/** Better Auth's rate limiter keys a request by <address>|<path>. */
const DEV_SIGN_IN_COUNTS = "%|/dev/sign-in";

describe.each([
  ["NODE_ENV=production", "production", "1", LOCAL],
  ["no NODE_ENV", undefined, "1", LOCAL],
  ["no ALLOW_DEV_SIGN_IN", "test", undefined, LOCAL],
  ["ALLOW_DEV_SIGN_IN=0", "development", "0", LOCAL],
  ["a public PUBLIC_BASE_URL", "test", "1", "https://metrics.example.com"],
])(
  "with %s and the other locks open, the dev sign-in",
  (_, mode, flag, url) => {
    const { auth, app } = startedWith({
      NODE_ENV: mode,
      ALLOW_DEV_SIGN_IN: flag,
      PUBLIC_BASE_URL: url,
    });

    it("reveals no assignment address on the production sign-in page", async () => {
      const example = startedWith({
        NODE_ENV: mode,
        ALLOW_DEV_SIGN_IN: flag,
        PUBLIC_BASE_URL: url,
        PROJECT_ROOT: EXAMPLE_PROJECT,
      });
      const page = await (await example.app.request("/sign-in")).text();
      expect(page).not.toContain("dev@metrics-book.test");
      expect(page).not.toContain(EMAIL_DOMAIN);
      expect(page).not.toContain('name="dev_email"');
    });

    it("is not registered", () => {
      const paths = Object.values(auth.api).map((endpoint) => endpoint.path);
      expect(paths).not.toContain("/dev/sign-in");
      expect(paths).toContain("/get-session");
    });

    it("answers exactly like a path Better Auth does not know", async () => {
      const response = await signIn(app, "/api/auth/dev/sign-in");
      const missing = await signIn(app, "/api/auth/dev/no-such-route");
      expect(response.status).toBe(404);
      expect(await response.text()).toBe(await missing.text());
      expect(response.headers.get("set-cookie")).toBeNull();
    });

    it("answers the sign-in page's form the same, and writes no rate-limit row", async () => {
      await migrator.query("delete from rate_limit where key like $1", [
        DEV_SIGN_IN_COUNTS,
      ]);
      const response = await app.request("/sign-in", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ dev_email: `someone@${EMAIL_DOMAIN}` }),
      });
      const { rows } = await migrator.query(
        "select key from rate_limit where key like $1",
        [DEV_SIGN_IN_COUNTS],
      );
      expect(rows).toEqual([]);
      const missing = await signIn(app, "/api/auth/dev/no-such-route");
      expect(response.status).toBe(404);
      expect(await response.text()).toBe(await missing.text());
      expect(response.headers.get("set-cookie")).toBeNull();
    });
  },
);

describe("with NODE_ENV=test and ALLOW_DEV_SIGN_IN=1, the dev sign-in", () => {
  const { auth, app } = startedWith({
    NODE_ENV: "test",
    ALLOW_DEV_SIGN_IN: "1",
  });

  it("prefills only an email explicitly assigned to the dev provider", async () => {
    const example = startedWith({
      NODE_ENV: "test",
      ALLOW_DEV_SIGN_IN: "1",
      PROJECT_ROOT: EXAMPLE_PROJECT,
    });
    const page = await (await example.app.request("/sign-in")).text();
    expect(page).toContain('value="dev@metrics-book.test"');
    expect(page).not.toContain("admin@sample.example");
    const withoutDevRule = await (await app.request("/sign-in")).text();
    expect(withoutDevRule).not.toContain(EMAIL_DOMAIN);
  });

  it("prefills the dev address past its claim's date only once it was accepted", async () => {
    const email = "dev@metrics-book.test";
    const prefilled = async () =>
      (await (await app.request("/sign-in")).text()).includes(
        `value="${email}"`,
      );
    const madeDaysAgo = async (days: number, state: string) => {
      const { rowCount } = await migrator.query(
        `update access_assignment set created_at = now() - $1 * interval '1 day',
           expires_at = now() - ($1 - 7) * interval '1 day'
         where email = $2 and provider = 'dev' and state = $3`,
        [days, email, state],
      );
      expect(rowCount).toBe(1);
    };
    await madeDaysAgo(8, "pending");
    expect(await prefilled()).toBe(false);
    await madeDaysAgo(1, "pending");
    expect(await prefilled()).toBe(true);

    const signedIn = await signIn(app, "/api/auth/dev/sign-in", email);
    expect(signedIn.status).toBe(200);
    await madeDaysAgo(8, "active");
    expect(await prefilled()).toBe(true);
  });

  it("is registered", () => {
    const paths = Object.values(auth.api).map((endpoint) => endpoint.path);
    expect(paths).toContain("/dev/sign-in");
  });

  it("signs the person in, with a session the cookie carries", async () => {
    const response = await signIn(app, "/api/auth/dev/sign-in");
    expect(response.status).toBe(200);
    const [setCookie] = response.headers.getSetCookie();
    if (setCookie === undefined) throw new Error("no cookie was set");
    const [cookie = ""] = setCookie.split(";");
    expect(cookie).toMatch(/^better-auth-3000\.session_token=.+/);

    const session = await app.request("/api/auth/get-session", {
      headers: { cookie },
    });
    expect(session.status).toBe(200);
    expect(await session.json()).toMatchObject({
      user: { email: `someone@${EMAIL_DOMAIN}` },
    });
  });

  it("keeps a session for one day from sign-in, and refuses it after", async () => {
    const [setCookie = ""] = (
      await signIn(app, "/api/auth/dev/sign-in")
    ).headers.getSetCookie();
    const cookie = setCookie.split(";")[0] ?? "";
    const email = `someone@${EMAIL_DOMAIN}`;
    const lifetime = await migrator.query<{ seconds: number }>(
      `select extract(epoch from session.expires_at - session.created_at)::int as seconds
       from session join "user" on "user".id = session.user_id
       where "user".email = $1 order by session.created_at desc limit 1`,
      [email],
    );
    expect(lifetime.rows).toEqual([{ seconds: 86_400 }]);
    const get = () =>
      app.request("/api/auth/get-session", { headers: { cookie } });
    expect(await (await get()).json()).not.toBeNull();

    await migrator.query(
      `update session set created_at = now() - interval '25 hours',
         expires_at = now() - interval '1 hour'
       where user_id = (select id from "user" where email = $1)`,
      [email],
    );

    expect(await (await get()).json()).toBeNull();
  });

  it("signs in no person a provider made, and vouches for nobody's email", async () => {
    const email = `someone@${EMAIL_DOMAIN}`;
    await signIn(app, "/api/auth/dev/sign-in");
    await migrator.query(
      `update "user" set provider = 'acme', email_verified_at_sign_in = false where email = $1`,
      [email],
    );

    const response = await signIn(app, "/api/auth/dev/sign-in");

    expect(response.status).toBe(403);
    expect(response.headers.get("set-cookie")).toBeNull();
    const { rows } = await migrator.query(
      `select email_verified_at_sign_in as vouched from "user" where email = $1`,
      [email],
    );
    expect(rows).toEqual([{ vouched: false }]);
    await migrator.query(
      `update "user" set provider = 'dev' where email = $1`,
      [email],
    );
  });

  it("vouches for the email at every use, mending a row from before the column", async () => {
    const email = `someone@${EMAIL_DOMAIN}`;
    await signIn(app, "/api/auth/dev/sign-in");
    await migrator.query(
      `update "user" set email_verified_at_sign_in = false where email = $1`,
      [email],
    );
    expect((await signIn(app, "/api/auth/dev/sign-in")).status).toBe(200);
    const { rows } = await migrator.query(
      `select email_verified_at_sign_in as vouched from "user" where email = $1`,
      [email],
    );
    expect(rows).toEqual([{ vouched: true }]);
  });

  it("refuses an address no rule names, writing no user", async () => {
    const email = `nobody@${EMAIL_DOMAIN}`;
    const response = await signIn(app, "/api/auth/dev/sign-in", email);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "access_denied" });
    expect(response.headers.get("set-cookie")).toBeNull();
    const { rows } = await migrator.query(
      `select id from "user" where email = $1`,
      [email],
    );
    expect(rows).toEqual([]);
  });

  it("signs in the address the example project names for it", async () => {
    const example = startedWith({
      NODE_ENV: "test",
      ALLOW_DEV_SIGN_IN: "1",
      PROJECT_ROOT: EXAMPLE_PROJECT,
    });
    const email = "dev@metrics-book.test";
    expect(
      (await signIn(example.app, "/api/auth/dev/sign-in", email)).status,
    ).toBe(200);
    expect(
      (await signIn(example.app, "/api/auth/dev/sign-in", `x${email}`)).status,
    ).toBe(403);
  });

  it("refuses an email longer than the database takes, in a sentence", async () => {
    const response = await signIn(app, "/api/auth/dev/sign-in", LONG_EMAIL);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      message: "An email address can be at most 254 characters.",
    });
  });

  it("takes only the signed cookie: the raw token at rest, as a bearer or a cookie, is refused", async () => {
    const [setCookie = ""] = (
      await signIn(app, "/api/auth/dev/sign-in")
    ).headers.getSetCookie();
    const { rows } = await migrator.query<{ token: string }>(
      `select session.token from session join "user" on "user".id = session.user_id
       where "user".email = $1 order by session.created_at desc limit 1`,
      [`someone@${EMAIL_DOMAIN}`],
    );
    const raw = rows[0]?.token ?? "";
    const listed = (headers: Record<string, string>) =>
      app.request("/api/auth/list-sessions", { headers });

    expect(raw).not.toBe("");
    expect(
      (await listed({ cookie: setCookie.split(";")[0] ?? "" })).status,
    ).toBe(200);
    expect((await listed({ authorization: `Bearer ${raw}` })).status).toBe(401);
    expect((await listed({ cookie: `${SESSION_COOKIE}=${raw}` })).status).toBe(
      401,
    );
  });

  it("keeps no id_token on an account Better Auth writes", async () => {
    const adapter = (await auth.$context).internalAdapter;
    const found = await adapter.findUserByEmail(`someone@${EMAIL_DOMAIN}`);
    if (found === null) throw new Error("signed in above");
    const account = await adapter.createAccount({
      userId: found.user.id,
      providerId: "test-provider",
      accountId: randomUUID(),
      idToken: "an-id-token",
      accessToken: "a-provider-access-token",
      refreshToken: "a-provider-refresh-token",
    });
    await adapter.updateAccount(account.id, {
      idToken: "another-id-token",
      accessToken: "another-provider-access-token",
      refreshToken: "another-provider-refresh-token",
    });
    const { rows } = await migrator.query(
      "select id_token from account where id = $1",
      [account.id],
    );
    expect(rows).toEqual([{ id_token: null }]);
    expect(
      (
        await migrator.query(
          "select access_token,refresh_token from account where id = $1",
          [account.id],
        )
      ).rows,
    ).toEqual([{ access_token: null, refresh_token: null }]);
  });

  it("refuses a body without an email", async () => {
    const response = await app.request("/api/auth/dev/sign-in", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "someone" }),
    });
    expect(response.status).toBe(400);
  });

  it("refuses a sign-in posted from another site", async () => {
    const response = await app.request("/api/auth/dev/sign-in", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://attacker.example",
      },
      body: JSON.stringify({ email: `someone@${EMAIL_DOMAIN}` }),
    });
    expect(response.status).toBe(403);
    expect(response.headers.get("set-cookie")).toBeNull();
  });
});
