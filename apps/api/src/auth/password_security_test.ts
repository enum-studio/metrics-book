import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { createServer } from "node:https";
import { isIP, type LookupFunction } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { generateCertificate } from "../../test/certificate.js";
import { cerbosUrl, roleUrl, superuserUrl } from "../../test/database.js";
import {
  grantAccess,
  resetAccessFixtures,
} from "../../test/database-grants.js";
import { signInAudit } from "../../test/sign-in-audit.js";
import { createAuthorizer } from "../access/authorize.js";
import type { AssignmentRule } from "../access/project-access.js";
import { createApp } from "../app.js";
import { createGuardedFetch } from "../http/guarded-fetch.js";
import { createLogger } from "../log.js";
import { createAuth } from "./auth.js";
import { clientMetadataFetch } from "./oauth.js";
import {
  EMAIL_CEILING_ATTEMPTS,
  EMAIL_CEILING_WINDOW_MS,
  EMAIL_FREE_ATTEMPTS,
  LINK_UNUSABLE,
  newLinkToken,
  passwordProblem,
  WRONG_PASSWORD,
} from "./password.js";
import type { SignInProviders } from "./providers.js";

// Password sign-in (docs/decisions/password_sign_in.md): off unless declared,
// no sign-up, one sentence for every wrong answer, counted per address and per
// client in Postgres, and an admin's one-time link as the only way to set a
// password. Each flow hashes with scrypt a few times: a longer limit, not a retry.
vi.setConfig({ testTimeout: 60_000 });

const BASE = "http://localhost:3000";
const MCP = `${BASE}/api/mcp`;
const SECRET = "the-password-tests-keep-one-secret-for-their-signing-key";
const DOMAIN = `password-${randomUUID()}.example.com`;
const PUBLIC = "8.8.8.8";

const pool = new pg.Pool({ connectionString: roleUrl("api_rw") });
const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const owner = new pg.Pool({ connectionString: superuserUrl() });

/** Every line the api logs, at every level, for the test that reads them. */
const logged: string[] = [];
const logger = createLogger("debug", (line) => logged.push(line));

// One client metadata document, served over TLS to the guarded fetcher, as
// an MCP client publishes it (oauth_security_test.ts has the whole story).
const certificate = generateCertificate(["client.test"]);
const CLIENT = "https://client.test/password-client.json";
const REDIRECT = "http://127.0.0.1:8123/callback";
const metadataServer = createServer(certificate, (request, response) => {
  respond(
    response,
    request.url === "/password-client.json"
      ? {
          client_id: CLIENT,
          client_name: "Acme MCP client",
          redirect_uris: [REDIRECT],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
        }
      : undefined,
  );
});
function respond(response: ServerResponse, body: object | undefined) {
  if (body === undefined) response.writeHead(404).end();
  else
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify(body));
}
let metadataPort = 0;
const lookup: LookupFunction = (hostname, _options, callback) => {
  if (hostname !== "client.test")
    callback(new Error(`no answer: ${hostname}`), []);
  else callback(null, [{ address: PUBLIC, family: isIP(PUBLIC) }]);
};

beforeAll(async () => {
  await new Promise<void>((resolve) =>
    metadataServer.listen(0, "127.0.0.1", resolve),
  );
  const address = metadataServer.address();
  if (address === null || typeof address === "string")
    throw new Error("the metadata server has no port");
  metadataPort = address.port;
});

const assignments: AssignmentRule[] = [];
const addresses: string[] = [];
const emails: string[] = [];

function appWith(providers: SignInProviders) {
  const auth = createAuth({
    authorizer: createAuthorizer(cerbosUrl()),
    audit: signInAudit,
    pool,
    deadlinePool: pool,
    rateLimitPool: pool,
    baseUrl: new URL(BASE),
    secret: SECRET,
    devSignIn: false,
    trustedProxies: ["127.0.0.1"],
    logger,
    access: { assignments, serviceAccounts: new Map() },
    providers,
    fetchClientMetadataResource: clientMetadataFetch(
      createGuardedFetch({
        lookup,
        ca: certificate.cert,
        dial: () => ({ host: "127.0.0.1", port: metadataPort }),
      }),
    ),
  });
  return createApp({ pool, gitSha: "3b5aa24", logger, auth });
}

const DECLARED: SignInProviders = { password: true, order: ["password"] };
const app = appWith(DECLARED);
// A second api on the same database: what one counts, the other refuses.
const otherApp = appWith(DECLARED);

afterAll(async () => {
  await resetAccessFixtures();
  metadataServer.closeAllConnections();
  metadataServer.close();
  await owner.query("delete from password_link where email like $1", [
    `%@${DOMAIN}`,
  ]);
  await migrator.query("delete from oauth_client where client_id = $1", [
    CLIENT,
  ]);
  await migrator.query("delete from rate_limit where key like any($1)", [
    addresses.map((address) => `${address}|%`),
  ]);
  await migrator.query("delete from rate_limit where key like any($1)", [
    emails.map((email) => `${emailKey(email)}|%`),
  ]);
  await migrator.query("delete from rate_limit where key = any($1)", [
    emails.map(ceilingKey),
  ]);
  await migrator.query(`delete from "user" where email like $1`, [
    `%@${DOMAIN}`,
  ]);
  await Promise.all([pool.end(), migrator.end(), owner.end()]);
});

function freshAddress(): string {
  const octets = [0, 0, 0].map(() => String(randomInt(1, 255)));
  const address = `10.${octets.join(".")}`;
  addresses.push(address);
  return address;
}

/** Through the trusted proxy, from an address of its own unless one is given. */
function send(
  path: string,
  init: RequestInit = {},
  address = freshAddress(),
  through = app,
) {
  const headers = new Headers(init.headers);
  headers.set("x-forwarded-for", address);
  return through.request(
    path,
    { ...init, headers },
    { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
  );
}

function form(
  path: string,
  fields: Record<string, string>,
  options: { address?: string; through?: typeof app; cookie?: string } = {},
) {
  return send(
    path,
    {
      method: "POST",
      headers: {
        origin: BASE,
        "content-type": "application/x-www-form-urlencoded",
        ...(options.cookie !== undefined && { cookie: options.cookie }),
      },
      body: new URLSearchParams(fields).toString(),
    },
    options.address,
    options.through,
  );
}

function digestOf(email: string): string {
  return createHash("sha256").update(email.toLowerCase()).digest("hex");
}

/** The per-address count of one network, or the prefix of every network's. */
function emailKey(email: string, address?: string): string {
  const key = `password-email|${digestOf(email)}`;
  return address === undefined ? key : `${key}|${address}`;
}

/** The address's ceiling across every network. */
function ceilingKey(email: string): string {
  return `password-address|${digestOf(email)}`;
}

function newEmail(): string {
  const email = `${randomUUID()}@${DOMAIN}`;
  emails.push(email);
  return email;
}

/** A person an email rule invites to sign in with a password. */
async function invited(roles = ["viewer"]): Promise<string> {
  const email = newEmail();
  assignments.push({ email, provider: "password", roles });
  await grantAccess(assignments, ["password"]);
  return email;
}

/** A link as `mb access bootstrap` issues one: the database keeps the digest alone. */
async function issue(email: string): Promise<string> {
  const { token, digest } = newLinkToken();
  await migrator.query(
    "select public.password_link_issue_local($1, 'test-operator', $2)",
    [email, digest],
  );
  return token;
}

/** A unique password that passes the rules. */
function newPassword(): string {
  return `acme-${randomBytes(12).toString("base64url")}`;
}

function setPassword(token: string, password: string, confirm = password) {
  return form("/set-password", { token, password, confirm });
}

function signIn(
  email: string,
  password: string,
  options: { address?: string; through?: typeof app; returnTo?: string } = {},
) {
  return form(
    "/sign-in",
    {
      email,
      password,
      ...(options.returnTo !== undefined && { return_to: options.returnTo }),
    },
    options,
  );
}

function cookieOf(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((each) => each.split(";")[0])
    .join("; ");
}

/** A person with a password set, ready to sign in. */
async function withPassword(roles = ["viewer"]) {
  const email = await invited(roles);
  const password = newPassword();
  const set = await setPassword(await issue(email), password);
  expect(set.status).toBe(303);
  return { email, password };
}

async function userOf(email: string) {
  const { rows } = await owner.query<{
    id: string;
    email_verified_at_sign_in: boolean;
    domain_verified: boolean;
    groups: string[];
    provider: string;
  }>(
    `select id, email_verified_at_sign_in, domain_verified, groups, provider
     from "user" where email = $1`,
    [email],
  );
  return rows[0];
}

async function sessionsOf(userId: string): Promise<number> {
  const { rows } = await owner.query<{ n: number }>(
    "select count(*)::int as n from session where user_id = $1",
    [userId],
  );
  return rows[0]?.n ?? 0;
}

describe("off by default", () => {
  const off = appWith({});
  const undeclared = appWith({ order: ["google"] });

  it.each([
    ["no sign_in block", off],
    ["a block that leaves password out", undeclared],
  ])(
    "with %s, every password route answers 404 and the page has no form",
    async (_, through) => {
      const email = await invited();
      const token = await issue(email);
      const answers = await Promise.all([
        send(`/set-password?token=${token}`, {}, undefined, through),
        form(
          "/set-password",
          { token, password: "x", confirm: "x" },
          { through },
        ),
        form("/sign-in", { email, password: "x" }, { through }),
        send(
          "/api/auth/sign-in/password",
          {
            method: "POST",
            headers: { origin: BASE, "content-type": "application/json" },
            body: JSON.stringify({ email, password: "x" }),
          },
          undefined,
          through,
        ),
        send(
          "/api/auth/password/set",
          {
            method: "POST",
            headers: { origin: BASE, "content-type": "application/json" },
            body: JSON.stringify({ token, password: "x", confirm: "x" }),
          },
          undefined,
          through,
        ),
      ]);
      expect(answers.map((answer) => answer.status)).toEqual([
        404, 404, 404, 404, 404,
      ]);
      const page = await (
        await send("/sign-in", {}, undefined, through)
      ).text();
      expect(page).not.toContain('name="password"');
      expect(page).not.toContain("Forgot your password");
      // Nothing was spent or made.
      expect(await userOf(email)).toBeUndefined();
    },
  );

  it("even the served routes never reach the plugin directly", async () => {
    // Declared, the plugin's routes are still not served from outside: only
    // the forms reach them, in process.
    for (const path of [
      "/api/auth/sign-in/password",
      "/api/auth/password/set",
    ]) {
      const answer = await send(path, {
        method: "POST",
        headers: { origin: BASE, "content-type": "application/json" },
        body: "{}",
      });
      expect(answer.status, path).toBe(404);
    }
  });
});

describe("no sign-up", () => {
  it.each([
    "/api/auth/sign-up/email",
    "/api/auth/sign-in/email",
    "/api/auth/request-password-reset",
    "/api/auth/forget-password",
    "/api/auth/reset-password",
    "/api/auth/change-password",
    "/api/auth/set-password",
  ])("refuses Better Auth's %s and makes no person", async (path) => {
    const email = newEmail();
    const answer = await send(path, {
      method: "POST",
      headers: { origin: BASE, "content-type": "application/json" },
      body: JSON.stringify({
        email,
        name: "Acme",
        password: newPassword(),
        newPassword: newPassword(),
        currentPassword: newPassword(),
        token: "x",
      }),
    });
    expect(answer.status).toBeGreaterThanOrEqual(400);
    expect(answer.status).not.toBe(500);
    expect(await userOf(email)).toBeUndefined();
  });

  it("issues no link for an address no email rule names, nor for a domain rule", async () => {
    const email = newEmail();
    await expect(issue(email)).rejects.toMatchObject({
      constraint: "password_link_no_assignment",
    });
    assignments.push({
      domain: DOMAIN,
      provider: "password",
      roles: ["viewer"],
    });
    await grantAccess(assignments, ["password"]);
    await expect(issue(newEmail())).rejects.toMatchObject({
      constraint: "password_link_no_assignment",
    });
    assignments.pop();
    await grantAccess(assignments, ["password"]);
  });

  it("issues no link for an address that signs in another way", async () => {
    const email = newEmail();
    await owner.query(
      `insert into "user"(id, name, email, provider, email_verified_at_sign_in, updated_at)
       values ($1, 'Acme', $2, 'google', true, now())`,
      [randomUUID(), email],
    );
    assignments.push({ email, provider: "password", roles: ["viewer"] });
    await grantAccess(assignments, ["password"]);
    await expect(issue(email)).rejects.toMatchObject({
      constraint: "password_link_other_provider",
    });
  });
});

describe("a wrong answer", () => {
  it("is one sentence and one status for an unknown address and a wrong password, in about the same time", async () => {
    const { email } = await withPassword();
    const timed = async (address: string) => {
      const started = performance.now();
      const answer = await signIn(address, newPassword());
      const took = performance.now() - started;
      const page = (await answer.text()).replaceAll(address, "ADDRESS");
      return { status: answer.status, page, took };
    };
    const wrong = [];
    const unknown = [];
    for (let round = 0; round < 3; round += 1) {
      wrong.push(await timed(email));
      unknown.push(await timed(newEmail()));
    }
    for (const each of [...wrong, ...unknown]) {
      expect(each.status).toBe(401);
      expect(each.page).toContain(WRONG_PASSWORD);
    }
    // The page differs only by the address it shows again.
    expect(new Set([...wrong, ...unknown].map((each) => each.page)).size).toBe(
      1,
    );
    const median = (list: { took: number }[]) =>
      list.map((each) => each.took).toSorted((a, b) => a - b)[1] ?? 0;
    // Both pay one scrypt: neither is a tenth of the other.
    expect(median(unknown) / median(wrong)).toBeGreaterThan(0.33);
    expect(median(unknown) / median(wrong)).toBeLessThan(3);
  });

  it("is on record, naming the address and never the password", async () => {
    const email = newEmail();
    const password = newPassword();
    expect((await signIn(email, password)).status).toBe(401);
    const { rows } = await owner.query<{ row: string; reason: string }>(
      `select row_to_json(a)::text as row, reason from audit_event a
       where action = 'sign_in' and principal_id = $1`,
      [email],
    );
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]?.reason ?? "{}")).toEqual({
      method: "password",
      error: "invalid_email_or_password",
    });
    expect(rows[0]?.row).not.toContain(password);
  });
});

describe("the rate limits", () => {
  it("slow one address from one network after five failures, the right password included, in Postgres", async () => {
    const { email, password } = await withPassword();
    const address = freshAddress();
    for (let attempt = 0; attempt < EMAIL_FREE_ATTEMPTS; attempt += 1)
      expect((await signIn(email, newPassword(), { address })).status).toBe(
        401,
      );
    const slowed = await signIn(email, password, {
      address,
      through: otherApp,
    });
    expect(slowed.status).toBe(429);
    expect(Number(slowed.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await slowed.text()).toContain("Too many attempts");
    expect(slowed.headers.getSetCookie()).toEqual([]);
    // The key is the address's digest and the network; the table holds no address.
    const { rows } = await owner.query<{ key: string; count: number }>(
      "select key, count from rate_limit where key = $1",
      [emailKey(email, address)],
    );
    expect(rows[0]?.count).toBe(EMAIL_FREE_ATTEMPTS);
    const all = await owner.query<{ n: number }>(
      "select count(*)::int as n from rate_limit where key like $1",
      [`%${email}%`],
    );
    expect(all.rows[0]?.n).toBe(0);
  });

  it("leave the person's own network alone while another network is slowed", async () => {
    const { email, password } = await withPassword();
    const guesser = freshAddress();
    for (let attempt = 0; attempt <= EMAIL_FREE_ATTEMPTS; attempt += 1)
      await signIn(email, newPassword(), { address: guesser });
    expect((await signIn(email, password, { address: guesser })).status).toBe(
      429,
    );
    expect((await signIn(email, password)).status).toBe(303);
  });

  it("hold one address after a ceiling of failures from any networks, the right password included", async () => {
    const { email, password } = await withPassword();
    for (let attempt = 0; attempt < EMAIL_CEILING_ATTEMPTS; attempt += 1)
      expect((await signIn(email, newPassword())).status).toBe(401);
    const held = await signIn(email, password, { through: otherApp });
    expect(held.status).toBe(429);
    const wait = Number(held.headers.get("retry-after"));
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(EMAIL_CEILING_WINDOW_MS / 1000);
    expect(held.headers.getSetCookie()).toEqual([]);
    // The page names the wait Retry-After carries, not a minute.
    expect(await held.text()).toContain(
      `Too many attempts. Wait ${String(Math.ceil(wait / 60))} minutes and try again.`,
    );
  });

  it("let the right password through and clear the network's count before the limit", async () => {
    const { email, password } = await withPassword();
    const address = freshAddress();
    for (let attempt = 0; attempt < EMAIL_FREE_ATTEMPTS - 1; attempt += 1)
      expect((await signIn(email, newPassword(), { address })).status).toBe(
        401,
      );
    expect((await signIn(email, password, { address })).status).toBe(303);
    const { rows } = await owner.query(
      "select 1 from rate_limit where key = $1",
      [emailKey(email, address)],
    );
    expect(rows).toEqual([]);
  });

  it("are cleared for the address by a new link, so an admin can let the person back in", async () => {
    const { email, password } = await withPassword();
    const address = freshAddress();
    for (let attempt = 0; attempt < EMAIL_FREE_ATTEMPTS; attempt += 1)
      await signIn(email, newPassword(), { address });
    for (let attempt = 0; attempt < EMAIL_CEILING_ATTEMPTS; attempt += 1)
      await signIn(email, newPassword());
    expect((await signIn(email, password, { address })).status).toBe(429);
    await issue(email);
    const { rows } = await owner.query(
      "select 1 from rate_limit where key like $1 or key = $2",
      [`${emailKey(email)}|%`, ceilingKey(email)],
    );
    expect(rows).toEqual([]);
    // Better Auth's per-client minute is its own limit; let it pass.
    await migrator.query("delete from rate_limit where key like $1", [
      `${address}|%`,
    ]);
    expect((await signIn(email, password, { address })).status).toBe(303);
  });

  it("slow one client after five attempts at any addresses, on every api", async () => {
    const address = freshAddress();
    for (let attempt = 0; attempt < 5; attempt += 1)
      expect(
        (await signIn(newEmail(), newPassword(), { address })).status,
      ).toBe(401);
    const slowed = await signIn(newEmail(), newPassword(), {
      address,
      through: otherApp,
    });
    expect(slowed.status).toBe(429);
    expect(Number(slowed.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("count the set-password form per client too", async () => {
    const address = freshAddress();
    const token = await issue(await invited());
    for (let attempt = 0; attempt < 5; attempt += 1)
      expect(
        (
          await form(
            "/set-password",
            { token, password: "short", confirm: "short" },
            { address },
          )
        ).status,
      ).toBe(400);
    const slowed = await form(
      "/set-password",
      { token, password: newPassword(), confirm: newPassword() },
      { address },
    );
    expect(slowed.status).toBe(429);
  });
});

describe("the link", () => {
  it("works once", async () => {
    const email = await invited();
    const token = await issue(email);
    const shown = await send(`/set-password?token=${token}`);
    expect(shown.status).toBe(200);
    expect(await shown.text()).toContain(email);
    // Showing the form spent nothing.
    const password = newPassword();
    expect((await setPassword(token, password)).status).toBe(303);
    const again = await setPassword(token, newPassword());
    expect(again.status).toBe(400);
    expect(await again.text()).toContain(LINK_UNUSABLE);
    expect((await send(`/set-password?token=${token}`)).status).toBe(410);
    // The first password stands.
    expect((await signIn(email, password)).status).toBe(303);
  });

  it("does not work once expired", async () => {
    const email = await invited();
    const token = await issue(email);
    const client = await owner.connect();
    try {
      await client.query("begin");
      await client.query("select lock_access_state()");
      await client.query(
        `update password_link set created_at = now() - interval '25 hours',
           expires_at = now() - interval '1 hour' where email = $1`,
        [email],
      );
      await client.query("commit");
    } finally {
      client.release();
    }
    expect((await send(`/set-password?token=${token}`)).status).toBe(410);
    const refused = await setPassword(token, newPassword());
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain(LINK_UNUSABLE);
    expect(await userOf(email)).toBeUndefined();
  });

  it("is refused by the database when it would live more than a day", async () => {
    const email = await invited();
    await issue(email);
    const client = await owner.connect();
    try {
      await client.query("begin");
      await client.query("select lock_access_state()");
      await expect(
        client.query(
          `update password_link set expires_at = created_at + interval '25 hours' where email = $1`,
          [email],
        ),
      ).rejects.toMatchObject({ code: "23514" });
    } finally {
      await client.query("rollback");
      client.release();
    }
  });

  it("is revoked by a newer link for the same address", async () => {
    const email = await invited();
    const older = await issue(email);
    const newer = await issue(email);
    expect((await send(`/set-password?token=${older}`)).status).toBe(410);
    expect((await setPassword(older, newPassword())).status).toBe(400);
    expect((await setPassword(newer, newPassword())).status).toBe(303);
    const { rows } = await owner.query<{ live: number; revoked: number }>(
      `select count(*) filter (where revoked_at is null)::int as live,
         count(*) filter (where revoked_at is not null)::int as revoked
       from password_link where email = $1`,
      [email],
    );
    expect(rows[0]).toEqual({ live: 1, revoked: 1 });
  });

  it("is kept as its token's digest alone, and the password as a scrypt hash alone", async () => {
    const email = await invited();
    const { token, digest } = newLinkToken();
    await migrator.query(
      "select public.password_link_issue_local($1, 'test-operator', $2)",
      [email, digest],
    );
    const password = newPassword();
    expect((await setPassword(token, password)).status).toBe(303);
    const link = await owner.query<{ row: string; digest: Buffer }>(
      "select row_to_json(l)::text as row, token_digest as digest from password_link l where email = $1",
      [email],
    );
    expect(link.rows[0]?.digest).toEqual(
      createHash("sha256").update(token).digest(),
    );
    expect(link.rows[0]?.row).not.toContain(token);
    const user = await userOf(email);
    const credential = await owner.query<{ hash: string }>(
      "select password_hash as hash from password_credential where user_id = $1",
      [user?.id],
    );
    expect(credential.rows[0]?.hash).toMatch(/^[0-9a-f]{32}:[0-9a-f]{128}$/);
    expect(credential.rows[0]?.hash).not.toContain(password);
    // Better Auth's own column stays empty.
    const account = await owner.query(
      "select 1 from account where user_id = $1 and password is not null",
      [user?.id],
    );
    expect(account.rows).toEqual([]);
    // api_rw reads no hash and no link but through their functions.
    for (const table of ["password_credential", "password_link"])
      await expect(
        pool.query(`select * from ${table} limit 1`),
      ).rejects.toMatchObject({
        code: "42501",
      });
  });

  it("refuses a weak or mistyped password and keeps the link live", async () => {
    const email = await invited();
    const token = await issue(email);
    for (const [password, confirm] of [
      ["short-one", "short-one"],
      [newPassword(), newPassword()],
      [email, email],
      ["Password1234", "Password1234"],
      ["a".repeat(129), "a".repeat(129)],
    ] as const) {
      const refused = await setPassword(token, password, confirm);
      expect(refused.status).toBe(400);
      expect(await refused.text()).toContain('name="token"');
    }
    expect((await setPassword(token, newPassword())).status).toBe(303);
  });

  it("is refused from another site", async () => {
    const token = await issue(await invited());
    const refused = await send("/set-password", {
      method: "POST",
      headers: {
        origin: "https://evil.example",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        token,
        password: newPassword(),
        confirm: "x",
      }).toString(),
    });
    expect(refused.status).toBe(403);
    expect((await send(`/set-password?token=${token}`)).status).toBe(200);
  });
});

describe("a reset", () => {
  it("ends every session the person held, and the old password stops working", async () => {
    const { email, password } = await withPassword();
    const signedIn = await signIn(email, password);
    expect(signedIn.status).toBe(303);
    const cookie = cookieOf(signedIn);
    const user = await userOf(email);
    if (user === undefined) throw new Error("no user");
    expect(await sessionsOf(user.id)).toBe(1);
    const session = async () =>
      (await send("/api/auth/get-session", { headers: { cookie } })).json();
    expect(await session()).toMatchObject({ user: { email } });

    const renewed = newPassword();
    expect((await setPassword(await issue(email), renewed)).status).toBe(303);
    expect(await sessionsOf(user.id)).toBe(0);
    expect(await session()).toBeNull();
    expect((await signIn(email, password)).status).toBe(401);
    expect((await signIn(email, renewed)).status).toBe(303);
  });
});

describe("what a password proves", () => {
  it("is the address alone: no domain, no group, and a domain rule does not match", async () => {
    const email = newEmail();
    assignments.push(
      { email, provider: "password", roles: ["viewer"] },
      { domain: DOMAIN, provider: "password", roles: ["admin"] },
    );
    await grantAccess(assignments, ["password"]);
    const password = newPassword();
    expect((await setPassword(await issue(email), password)).status).toBe(303);
    expect((await signIn(email, password)).status).toBe(303);
    const user = await userOf(email);
    expect(user).toMatchObject({
      email_verified_at_sign_in: true,
      domain_verified: false,
      groups: [],
      provider: "password",
    });
    const { rows } = await owner.query<{ roles: string[] }>(
      "select public.access_person($1) -> 'roles' as roles",
      [user?.id],
    );
    expect(rows[0]?.roles).toEqual(["viewer"]);
    assignments.pop();
    await grantAccess(assignments, ["password"]);
  });

  it("admits a pending invitation on first use, and nobody without one", async () => {
    const email = await invited();
    const { rows } = await owner.query<{ state: string }>(
      "select state from access_assignment where email = $1",
      [email],
    );
    expect(rows[0]?.state).toBe("pending");
    expect((await setPassword(await issue(email), newPassword())).status).toBe(
      303,
    );
    const accepted = await owner.query<{ state: string }>(
      "select state from access_assignment where email = $1",
      [email],
    );
    expect(accepted.rows[0]?.state).toBe("active");
  });
});

describe("a removed person", () => {
  it("cannot spend a link issued before their access went", async () => {
    const { email } = await withPassword();
    const token = await issue(email);
    await owner.query(
      "update access_assignment set state = 'revoked', revoked_at = now() where email = $1",
      [email],
    );
    const before = await owner.query<{ hash: string }>(
      `select c.password_hash as hash from password_credential c
       join "user" u on u.id = c.user_id where u.email = $1`,
      [email],
    );
    const refused = await setPassword(token, newPassword());
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("No current access");
    const after = await owner.query<{ hash: string }>(
      `select c.password_hash as hash from password_credential c
       join "user" u on u.id = c.user_id where u.email = $1`,
      [email],
    );
    expect(after.rows).toEqual(before.rows);
  });
});

describe("the set-password page", () => {
  it("is served under the sign-in page's policy, posting only to this site, unframed, uncached and with no referrer to another site", async () => {
    const signInPolicy = (await send("/sign-in")).headers.get(
      "content-security-policy",
    );
    expect(signInPolicy).toContain("default-src");
    // The sign-in form's answer redirects to a provider or an OAuth client's
    // redirect URI, which form-action would block; the set-password form's
    // answer stays on this site.
    expect(signInPolicy).not.toContain("form-action");
    const token = await issue(await invited());
    for (const path of [
      `/set-password?token=${token}`,
      "/set-password?token=unknown",
    ]) {
      const page = await send(path);
      expect(page.headers.get("content-security-policy"), path).toBe(
        `${String(signInPolicy)}; form-action 'self'; base-uri 'none'`,
      );
      expect(page.headers.get("x-frame-options")).toBe("DENY");
      expect(page.headers.get("referrer-policy")).toBe("same-origin");
      expect(page.headers.get("cache-control")).toBe("no-store");
      const html = await page.text();
      expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/);
      expect(html).not.toMatch(/\son[a-z]+=/i);
    }
  });

  it("shows only the api's own sentences", async () => {
    const token = await issue(await invited());
    const page = await (
      await setPassword(token, "<b>hi</b>", "<b>hi</b>")
    ).text();
    expect(page).not.toContain("<b>hi</b>");
    expect(page).toContain("Use at least 12 characters.");
  });
});

describe("secrets", () => {
  it("never reach a log line or an audit row", async () => {
    logged.length = 0;
    const email = await invited();
    const { token, digest } = newLinkToken();
    await migrator.query(
      "select public.password_link_issue_local($1, 'test-operator', $2)",
      [email, digest],
    );
    const password = newPassword();
    await send(`/set-password?token=${token}`);
    await setPassword(token, "short", "short");
    expect((await setPassword(token, password)).status).toBe(303);
    await signIn(email, newPassword());
    expect((await signIn(email, password)).status).toBe(303);
    const user = await userOf(email);
    const { rows } = await owner.query<{ hash: string }>(
      "select password_hash as hash from password_credential where user_id = $1",
      [user?.id],
    );
    const hash = rows[0]?.hash ?? "";
    expect(hash).not.toBe("");
    const audit = await owner.query<{ row: string }>(
      `select row_to_json(a)::text as row from audit_event a
       where principal_id = any($1) or resource_id = any($1)`,
      [[email, user?.id, "test-operator"]],
    );
    expect(audit.rows.length).toBeGreaterThanOrEqual(4);
    const secrets = [
      token,
      digest.toString("hex"),
      digest.toString("base64"),
      password,
      hash,
      hash.split(":")[1] ?? "",
    ];
    for (const text of [...logged, ...audit.rows.map((each) => each.row)])
      for (const secret of secrets) expect(text).not.toContain(secret);
    const actions = audit.rows.map(
      (each) => (JSON.parse(each.row) as { action: string }).action,
    );
    expect(actions).toEqual(
      expect.arrayContaining([
        "password_link_issue",
        "password_set",
        "sign_in",
      ]),
    );
  });
});

describe("an MCP client's authorization", () => {
  it("works for a password person: sign in, back to the request, consent, code and tokens", async () => {
    const { email, password } = await withPassword();
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const query = new URLSearchParams({
      response_type: "code",
      client_id: CLIENT,
      redirect_uri: REDIRECT,
      scope: "metrics:read offline_access",
      state: "state-1",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: MCP,
    });
    const sent = await send(`/api/auth/oauth2/authorize?${query.toString()}`);
    const login = new URL(sent.headers.get("location") ?? "", BASE);
    expect(login.pathname).toBe("/sign-in");
    const returnTo = login.searchParams.get("return") ?? "";
    expect(returnTo.startsWith("/api/auth/oauth2/authorize?")).toBe(true);
    const page = await (await send(login.pathname + login.search)).text();
    expect(page).toContain('name="password"');
    expect(page).toContain('name="return_to"');

    const signedIn = await signIn(email, password, { returnTo });
    expect(signedIn.status).toBe(303);
    const cookie = cookieOf(signedIn);
    const back = new URL(signedIn.headers.get("location") ?? "", BASE);
    expect(back.pathname).toBe("/api/auth/oauth2/authorize");

    const asked = await send(back.pathname + back.search, {
      headers: { cookie },
    });
    expect(asked.status).toBe(302);
    const consent = new URL(asked.headers.get("location") ?? "", BASE);
    expect(consent.pathname).toBe("/consent");
    const allowed = await form(
      "/consent",
      { decision: "allow", oauth_query: consent.search.slice(1) },
      { cookie },
    );
    expect(allowed.status).toBe(303);
    const code =
      new URL(allowed.headers.get("location") ?? "").searchParams.get("code") ??
      "";
    expect(code).not.toBe("");
    const exchanged = await send("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: CLIENT,
        redirect_uri: REDIRECT,
        code,
        code_verifier: verifier,
        resource: MCP,
      }).toString(),
    });
    expect(exchanged.status).toBe(200);
    const tokens = (await exchanged.json()) as Record<string, unknown>;
    expect(typeof tokens.access_token).toBe("string");
    expect(typeof tokens.refresh_token).toBe("string");
  });
});

it("refuses the password rules in the page's words", () => {
  const email = "person@acme.example";
  expect(passwordProblem("a".repeat(11), "a".repeat(11), email)).toContain(
    "at least 12",
  );
  expect(passwordProblem("abcdefghijklm", "abcdefghijkln", email)).toContain(
    "differ",
  );
  expect(
    passwordProblem("PERSON@acme.example", "PERSON@acme.example", email),
  ).toContain("email address");
  expect(passwordProblem("Qwerty123456", "Qwerty123456", email)).toContain(
    "too common",
  );
  expect(passwordProblem("zzzzzzzzzzzzzz", "zzzzzzzzzzzzzz", email)).toContain(
    "too common",
  );
  // A surrogate pair is one character, as a person types it.
  expect(
    passwordProblem("\u{1F600}".repeat(11), "\u{1F600}".repeat(11), email),
  ).toContain("at least 12");
  expect(
    passwordProblem("acme-river-lamp-73", "acme-river-lamp-73", email),
  ).toBeNull();
});
