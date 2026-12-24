import {
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  randomInt,
  randomUUID,
} from "node:crypto";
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
import { databaseRolesForUser } from "../access/database-access.js";
import { createAuthorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import type { AssignmentRule } from "../access/project-access.js";
import { createApp } from "../app.js";
import { createGuardedFetch } from "../http/guarded-fetch.js";
import { createLogger } from "../log.js";
import { createAccessManagement } from "../services/access-management.js";
import { endEverything, endGrant } from "../services/connections.js";
import { maskingKey } from "../services/masking.js";
import { modelTestIdKey } from "../services/model-tests.js";
import { createAuth } from "./auth.js";
import { clientMetadataFetch } from "./oauth.js";
import {
  EMAIL_FREE_ATTEMPTS,
  LINK_UNUSABLE,
  newLinkToken,
  passwordKey,
  passwordProblem,
  WRONG_PASSWORD,
} from "./password.js";
import type { SignInProviders } from "./providers.js";

// Password sign-in (docs/decisions/password_sign_in.md): off unless declared,
// no sign-up, one sentence for every wrong answer, counted per address, per
// client and per known device in Postgres, and an admin's one-time link as the
// only way to set a password. Each flow hashes with scrypt a few times: a longer limit, not a retry.
vi.setConfig({ testTimeout: 60_000 });

const BASE = "http://localhost:3000";
const MCP = `${BASE}/api/mcp`;
const SECRET = "the-password-tests-keep-one-secret-for-their-signing-key";
const DOMAIN = `password-${randomUUID()}.example.com`;
const PUBLIC = "8.8.8.8";
// A known device's cookie, as auth/password.ts writes it over http.
const DEVICE_COOKIE = "better-auth-3000.password_device";
const DEVICE_DAYS = 30;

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
const devices: string[] = [];

function appWith(providers: SignInProviders, base = BASE) {
  const auth = createAuth({
    authorizer: createAuthorizer(cerbosUrl()),
    audit: signInAudit,
    pool,
    deadlinePool: pool,
    rateLimitPool: pool,
    baseUrl: new URL(base),
    secret: SECRET,
    devSignIn: false,
    trustedProxies: ["127.0.0.1"],
    logger,
    access: { assignments, serviceAccounts: new Map(), apps: new Map() },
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
  await migrator.query("delete from rate_limit where key = any($1)", [
    [
      ...emails.map(addressKey),
      ...emails.flatMap((email) =>
        addresses.map((address) => networkKey(email, address)),
      ),
      ...devices.map(deviceKey),
    ],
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
  options: {
    address?: string;
    through?: typeof app;
    cookie?: string;
    origin?: string;
  } = {},
) {
  return send(
    options.origin === undefined ? path : `${options.origin}${path}`,
    {
      method: "POST",
      headers: {
        origin: options.origin ?? BASE,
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

/** A key derived from the auth secret for one use, as auth/password.ts derives it. */
function derivedKey(use: string, secret = SECRET): Buffer {
  return Buffer.from(
    hkdfSync("sha256", secret, "", `metrics-book password ${use}`, 32),
  );
}

/** A rate-limit key: an HMAC under the auth secret, never an address or a network. */
function rateKey(kind: string, ...parts: string[]): string {
  return `password-${kind}|${createHmac("sha256", derivedKey("rate limit"))
    .update(JSON.stringify([kind, ...parts]))
    .digest("hex")}`;
}

/** The count of one address from one client network. */
function networkKey(email: string, address: string): string {
  return rateKey("network", email.toLowerCase(), address);
}

/** The count of one address from every client without a known device. */
function addressKey(email: string): string {
  return rateKey("address", email.toLowerCase());
}

/** The count of one known device, from any network. */
function deviceKey(entry: string): string {
  return rateKey("device", entry.split(".")[2] ?? "");
}

/** A device entry for an address, signed under a secret, issued at a time. */
function deviceEntry(
  email: string,
  issued = Date.now(),
  secret = SECRET,
): string {
  const nonce = randomBytes(16).toString("base64url");
  const mac = createHmac("sha256", derivedKey("device cookie", secret))
    .update(JSON.stringify([digestOf(email), String(issued), nonce]))
    .digest("base64url");
  const entry = `${String(issued)}.${nonce}.${mac}`;
  devices.push(entry);
  return entry;
}

/** The known-device cookie a response sets, as a Cookie header, or null. */
function deviceOf(response: Response): string | null {
  const set = response.headers
    .getSetCookie()
    .find((each) => each.startsWith(`${DEVICE_COOKIE}=`));
  if (set === undefined) return null;
  const pair = set.split(";")[0] ?? "";
  for (const entry of pair.slice(DEVICE_COOKIE.length + 1).split("~"))
    devices.push(entry);
  return pair;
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
  options: {
    address?: string;
    through?: typeof app;
    returnTo?: string;
    cookie?: string;
  } = {},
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

/** A person with a password set, ready to sign in, and the device that set it. */
async function withPassword(roles = ["viewer"]) {
  const email = await invited(roles);
  const password = newPassword();
  const set = await setPassword(await issue(email), password);
  expect(set.status).toBe(303);
  return { email, password, device: deviceOf(set) };
}

/** Five wrong passwords at an address, each from a client of its own: the address is held. */
async function hold(email: string): Promise<void> {
  for (let attempt = 0; attempt < EMAIL_FREE_ATTEMPTS; attempt += 1)
    expect((await signIn(email, newPassword())).status).toBe(401);
}

/**
 * Forgets Better Auth's per-client minute for an address, so the next attempt
 * from it reaches the plugin's own counts rather than that limit.
 */
async function nextMinute(address: string): Promise<void> {
  await migrator.query("delete from rate_limit where key like $1", [
    `${address}|%`,
  ]);
}

/** A rate-limit row's count and start, or undefined. */
async function counted(key: string) {
  const { rows } = await owner.query<{ count: number; last: string }>(
    "select count, last_request::text as last from rate_limit where key = $1",
    [key],
  );
  return rows[0];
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
  it("slow one address after five failures from any client, the right password included, in Postgres", async () => {
    const { email, password } = await withPassword();
    // Each from a client of its own, and the right password from a sixth on
    // another api.
    await hold(email);
    const slowed = await signIn(email, password, { through: otherApp });
    expect(slowed.status).toBe(429);
    expect(Number(slowed.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await slowed.text()).toContain("Too many attempts");
    expect(slowed.headers.getSetCookie()).toEqual([]);
    // Still held for a client with no known device after more of them.
    for (let attempt = 0; attempt < 3; attempt += 1)
      expect((await signIn(email, password)).status).toBe(429);
    expect((await counted(addressKey(email)))?.count).toBe(EMAIL_FREE_ATTEMPTS);
    // Every password key is an HMAC under the auth secret: the table holds
    // no address, no digest anyone can compute, and no client network.
    const { rows } = await owner.query<{ key: string }>(
      "select key from rate_limit where key like 'password-%'",
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const { key } of rows) {
      expect(key).toMatch(/^password-(network|address|device)\|[0-9a-f]{64}$/);
      expect(key).not.toContain(digestOf(email));
    }
    const named = await owner.query<{ n: number }>(
      "select count(*)::int as n from rate_limit where key like $1 or key like $2",
      [`%${email}%`, `%${digestOf(email)}%`],
    );
    expect(named.rows[0]?.n).toBe(0);
  });

  it("slow one address from one network after five failures, the right password included", async () => {
    const { email, password } = await withPassword();
    const address = freshAddress();
    for (let attempt = 0; attempt < EMAIL_FREE_ATTEMPTS; attempt += 1)
      expect((await signIn(email, newPassword(), { address })).status).toBe(
        401,
      );
    await nextMinute(address);
    const slowed = await signIn(email, password, {
      address,
      through: otherApp,
    });
    expect(slowed.status).toBe(429);
    expect(await slowed.text()).toContain("Too many attempts");
    expect((await counted(networkKey(email, address)))?.count).toBe(
      EMAIL_FREE_ATTEMPTS,
    );
  });

  it("let the person's known device through while guessers hold the address, and no other client", async () => {
    const { email, password, device } = await withPassword();
    expect(device).not.toBeNull();
    const signedIn = await signIn(email, password);
    expect(signedIn.status).toBe(303);
    const known = deviceOf(signedIn) ?? "";
    expect(known).not.toBe("");
    await hold(email);
    for (let attempt = 0; attempt < EMAIL_FREE_ATTEMPTS; attempt += 1)
      await signIn(email, newPassword());
    expect((await signIn(email, password)).status).toBe(429);
    // From another network, on another api, and from a guesser's own network.
    expect(
      (await signIn(email, password, { cookie: known, through: otherApp }))
        .status,
    ).toBe(303);
    const guesser = freshAddress();
    await signIn(email, newPassword(), { address: guesser });
    expect(
      (await signIn(email, password, { cookie: known, address: guesser }))
        .status,
    ).toBe(303);
    // The device that set the password is known too.
    expect(
      (await signIn(email, password, { cookie: device ?? "" })).status,
    ).toBe(303);
  });

  it("issue a known-device cookie that holds no address and lives thirty days, on the sign-in path alone", async () => {
    const { email, password } = await withPassword();
    const signedIn = await signIn(email, password);
    const set = signedIn.headers
      .getSetCookie()
      .find((each) => each.startsWith(`${DEVICE_COOKIE}=`));
    expect(set).toBeDefined();
    const attributes = (set ?? "").split(/;\s*/).slice(1);
    expect(attributes).toEqual(
      expect.arrayContaining([
        `Max-Age=${String(DEVICE_DAYS * 86_400)}`,
        "Path=/sign-in",
        "HttpOnly",
        "SameSite=Lax",
      ]),
    );
    const value = (set ?? "").split(";")[0]?.slice(DEVICE_COOKIE.length + 1);
    expect(value).toMatch(/^\d{13}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/);
    for (const text of [email, digestOf(email), email.split("@")[0] ?? ""])
      expect(decodeURIComponent(value ?? "")).not.toContain(text);
    // Over https, the cookie is Secure and carries the prefix that demands it.
    const secure = appWith(DECLARED, "https://metrics.acme.example");
    const overHttps = await form(
      "/sign-in",
      { email, password },
      { through: secure, origin: "https://metrics.acme.example" },
    );
    expect(overHttps.status).toBe(303);
    const secureSet = overHttps.headers
      .getSetCookie()
      .find((each) => each.startsWith("__Secure-better-auth.password_device="));
    expect(secureSet?.split(/;\s*/)).toEqual(
      expect.arrayContaining(["Secure", "HttpOnly", "Path=/sign-in"]),
    );
    // And it is read back by that name: held, the device still gets in.
    await hold(email);
    const known = await form(
      "/sign-in",
      { email, password },
      {
        through: secure,
        origin: "https://metrics.acme.example",
        cookie: secureSet?.split(";")[0] ?? "",
      },
    );
    expect(known.status).toBe(303);
  });

  it("keep a cookie of several addresses bounded, replacing the address's own entry", async () => {
    const people = await Promise.all(
      [1, 2, 3, 4, 5, 6].map(() => withPassword()),
    );
    let cookie = "";
    for (const { email, password } of people) {
      const signedIn = await signIn(email, password, { cookie });
      expect(signedIn.status).toBe(303);
      cookie = deviceOf(signedIn) ?? "";
    }
    const entries = cookie.slice(DEVICE_COOKIE.length + 1).split("~");
    expect(entries).toHaveLength(5);
    const last = people[5];
    const again = await signIn(last?.email ?? "", last?.password ?? "", {
      cookie,
    });
    expect(
      (deviceOf(again) ?? "").slice(DEVICE_COOKIE.length + 1).split("~"),
    ).toHaveLength(5);
    // The oldest person's entry went; the newest's is still known.
    const first = people[0];
    await hold(first?.email ?? "");
    expect(
      (await signIn(first?.email ?? "", first?.password ?? "", { cookie }))
        .status,
    ).toBe(429);
    await hold(last?.email ?? "");
    expect(
      (await signIn(last?.email ?? "", last?.password ?? "", { cookie }))
        .status,
    ).toBe(303);
  });

  it("know no device by a forged, another address's, expired or foreign-secret cookie", async () => {
    const { email, password } = await withPassword();
    const other = await withPassword();
    const theirs = deviceOf(await signIn(other.email, other.password)) ?? "";
    await hold(email);
    const fresh = deviceEntry(email);
    const forged = `${fresh.slice(0, -2)}${fresh.endsWith("AA") ? "AB" : "AA"}`;
    for (const cookie of [
      `${DEVICE_COOKIE}=${forged}`,
      theirs,
      `${DEVICE_COOKIE}=${deviceEntry(email, Date.now() - (DEVICE_DAYS * 86_400_000 + 60_000))}`,
      `${DEVICE_COOKIE}=${deviceEntry(email, Date.now() + 3_600_000)}`,
      `${DEVICE_COOKIE}=${deviceEntry(email, Date.now(), "another-secret-of-the-same-length-as-this-api-has")}`,
      `${DEVICE_COOKIE}=${fresh}${"~x".repeat(400)}`,
    ])
      expect((await signIn(email, password, { cookie })).status, cookie).toBe(
        429,
      );
    // The same entry, signed as the api signs one, is known.
    expect(
      (await signIn(email, password, { cookie: `${DEVICE_COOKIE}=${fresh}` }))
        .status,
    ).toBe(303);
  });

  it("know the person's device behind other cookies of the same name, and carry none of them forward", async () => {
    const { email, password } = await withPassword();
    const known = deviceOf(await signIn(email, password)) ?? "";
    expect(known).not.toBe("");
    await hold(email);
    // A sibling site can set a cookie of the same name for the parent domain,
    // which the browser sends first: the person's own still counts.
    const tossed = `${DEVICE_COOKIE}=tossed`;
    const long = `${DEVICE_COOKIE}=${deviceEntry(email)}${"~x".repeat(400)}`;
    const behind = await signIn(email, password, {
      cookie: `${tossed}; ${long}; ${known}`,
    });
    expect(behind.status).toBe(303);
    // The renewed cookie holds the address's new entry alone: neither the
    // tossed value nor the over-long one is signed again or kept.
    const renewed = (deviceOf(behind) ?? "").slice(DEVICE_COOKIE.length + 1);
    expect(renewed).toMatch(/^\d{13}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/);
    expect(renewed).not.toContain("tossed");
    expect(renewed).not.toContain(known.slice(DEVICE_COOKIE.length + 1));
    // No count of values hides it: a sibling can place a value for each
    // parent domain, a host below the api and a Partitioned copy, each sent
    // before the api's own. Eight well-formed values of the name, signed
    // under another secret, and the device is still known behind them.
    const sibling = [1, 2, 3, 4, 5, 6, 7, 8].map(
      () =>
        `${DEVICE_COOKIE}=${deviceEntry(email, Date.now(), "another-secret-of-the-same-length-as-this-api-has")}`,
    );
    expect(
      (
        await signIn(email, password, {
          cookie: `${[tossed, ...sibling].join("; ")}; ${known}`,
        })
      ).status,
    ).toBe(303);
  });

  it("know the person's device at the end of a Cookie header near Node's 16 KiB limit, in bounded time", async () => {
    const { email, password } = await withPassword();
    const known = deviceOf(await signIn(email, password)) ?? "";
    expect(known).not.toBe("");
    await hold(email);
    // Values of five distinct well-formed entries each, the most MACs a
    // header can ask for, then junk, to just under Node's default limit on
    // a request's headers, which the api's server does not raise.
    const foreign = "another-secret-of-the-same-length-as-this-api-has";
    const values: string[] = [];
    let length = known.length;
    for (;;) {
      const value = `${DEVICE_COOKIE}=${[1, 2, 3, 4, 5]
        .map(() => deviceEntry(email, Date.now(), foreign))
        .join("~")}`;
      if (length + value.length + 2 > 12_000) break;
      values.push(value);
      length += value.length + 2;
    }
    while (length + DEVICE_COOKIE.length + 4 < 16_000) {
      values.push(`${DEVICE_COOKIE}=x`);
      length += DEVICE_COOKIE.length + 4;
    }
    const cookie = `${values.join("; ")}; ${known}`;
    expect(cookie.length).toBeGreaterThan(15_900);
    expect(cookie.length).toBeLessThan(16_384);
    const started = performance.now();
    const behind = await signIn(email, password, { cookie });
    const took = performance.now() - started;
    expect(behind.status).toBe(303);
    // The password's hash dominates; the cookie adds a few hundred MACs.
    expect(took).toBeLessThan(2_000);
    const renewed = (deviceOf(behind) ?? "").slice(DEVICE_COOKIE.length + 1);
    expect(renewed.split("~")).toHaveLength(5);
  });

  it("keep the api's own other entries first on renewal, ahead of a sibling's sent before them", async () => {
    const { email, password } = await withPassword();
    const known = deviceOf(await signIn(email, password)) ?? "";
    expect(known).not.toBe("");
    // Three other people who signed in on this browser, in the api's own
    // value beside the person's entry.
    const others = await Promise.all([1, 2, 3].map(() => withPassword()));
    const real = others.map(({ email: theirs }) => deviceEntry(theirs));
    const own = `${known}~${real.join("~")}`;
    // A sibling's value of four well-formed entries it cannot sign for any
    // address, sent first.
    const foreign = "another-secret-of-the-same-length-as-this-api-has";
    const forged = [1, 2, 3, 4].map(() =>
      deviceEntry(email, Date.now(), foreign),
    );
    const renewal = await signIn(email, password, {
      cookie: `${DEVICE_COOKIE}=${forged.join("~")}; ${own}`,
    });
    expect(renewal.status).toBe(303);
    const renewed = (deviceOf(renewal) ?? "")
      .slice(DEVICE_COOKIE.length + 1)
      .split("~");
    expect(renewed).toHaveLength(5);
    for (const entry of real) expect(renewed).toContain(entry);
    // And the renewed cookie still knows another person's device.
    const [first] = others;
    await hold(first?.email ?? "");
    expect(
      (
        await signIn(first?.email ?? "", first?.password ?? "", {
          cookie: `${DEVICE_COOKIE}=${renewed.join("~")}`,
        })
      ).status,
    ).toBe(303);
  });

  it("slow a known device after five failures from any network, so a stolen cookie cannot guess freely", async () => {
    const { email, password } = await withPassword();
    const known = deviceOf(await signIn(email, password)) ?? "";
    for (let attempt = 0; attempt < EMAIL_FREE_ATTEMPTS; attempt += 1)
      expect(
        (await signIn(email, newPassword(), { cookie: known })).status,
      ).toBe(401);
    const slowed = await signIn(email, password, {
      cookie: known,
      through: otherApp,
    });
    expect(slowed.status).toBe(429);
    expect(Number(slowed.headers.get("retry-after"))).toBeGreaterThan(0);
    // A known device's guesses spend nothing of the address's own count.
    expect(await counted(addressKey(email))).toBeUndefined();
  });

  it("let a held person back in with a new link: setting the password makes the device known", async () => {
    const { email, password } = await withPassword();
    await hold(email);
    expect((await signIn(email, password)).status).toBe(429);
    const newer = newPassword();
    const set = await setPassword(await issue(email), newer);
    expect(set.status).toBe(303);
    const device = deviceOf(set) ?? "";
    expect(device).not.toBe("");
    expect(set.headers.getSetCookie().join("\n")).toContain("Path=/sign-in");
    // The guessers keep going; the new device still gets in.
    for (let attempt = 0; attempt < EMAIL_FREE_ATTEMPTS; attempt += 1)
      expect((await signIn(email, newPassword())).status).not.toBe(303);
    expect((await signIn(email, newer)).status).toBe(429);
    expect((await signIn(email, newer, { cookie: device })).status).toBe(303);
  });

  it("let the right password through and clear the counts before the limit", async () => {
    const { email, password } = await withPassword();
    const address = freshAddress();
    for (let attempt = 0; attempt < EMAIL_FREE_ATTEMPTS - 1; attempt += 1)
      expect((await signIn(email, newPassword(), { address })).status).toBe(
        401,
      );
    expect(await counted(networkKey(email, address))).toBeDefined();
    expect((await signIn(email, password, { address })).status).toBe(303);
    expect(await counted(networkKey(email, address))).toBeUndefined();
    expect(await counted(addressKey(email))).toBeUndefined();
  });

  it("leave a backoff as it was when it refuses, so polling cannot lengthen it", async () => {
    const { email, password } = await withPassword();
    const address = freshAddress();
    for (let attempt = 0; attempt < EMAIL_FREE_ATTEMPTS; attempt += 1)
      await signIn(email, newPassword(), { address });
    const before = await counted(networkKey(email, address));
    const addressBefore = await counted(addressKey(email));
    expect(before?.count).toBe(EMAIL_FREE_ATTEMPTS);
    expect(addressBefore?.count).toBe(EMAIL_FREE_ATTEMPTS);
    const waits: number[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await nextMinute(address);
      const refused = await signIn(email, password, { address });
      expect(refused.status).toBe(429);
      waits.push(Number(refused.headers.get("retry-after")));
    }
    expect(await counted(networkKey(email, address))).toEqual(before);
    expect(await counted(addressKey(email))).toEqual(addressBefore);
    expect(waits[2]).toBeLessThanOrEqual(waits[0] ?? 0);
  });

  it("spend none of the address's count from a network that is already slowed", async () => {
    const { email, password } = await withPassword();
    const guesser = freshAddress();
    for (let attempt = 0; attempt < EMAIL_FREE_ATTEMPTS - 1; attempt += 1)
      await signIn(email, newPassword(), { address: guesser });
    // The person signs in from elsewhere, which clears the address's count
    // but not the guesser's network.
    expect((await signIn(email, password)).status).toBe(303);
    await signIn(email, newPassword(), { address: guesser });
    expect((await counted(networkKey(email, guesser)))?.count).toBe(
      EMAIL_FREE_ATTEMPTS,
    );
    expect((await counted(addressKey(email)))?.count).toBe(1);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await nextMinute(guesser);
      expect(
        (await signIn(email, newPassword(), { address: guesser })).status,
      ).toBe(429);
    }
    expect((await counted(networkKey(email, guesser)))?.count).toBe(
      EMAIL_FREE_ATTEMPTS,
    );
    expect((await counted(addressKey(email)))?.count).toBe(1);
  });

  it("spend none of a network's count when the address is held", async () => {
    const { email, password } = await withPassword();
    const one = freshAddress();
    expect((await signIn(email, newPassword(), { address: one })).status).toBe(
      401,
    );
    for (let attempt = 1; attempt < EMAIL_FREE_ATTEMPTS; attempt += 1)
      await signIn(email, newPassword());
    const before = await counted(networkKey(email, one));
    expect(before?.count).toBe(1);
    expect((await signIn(email, password, { address: one })).status).toBe(429);
    expect(await counted(networkKey(email, one))).toEqual(before);
    const fresh = freshAddress();
    expect((await signIn(email, password, { address: fresh })).status).toBe(
      429,
    );
    expect(await counted(networkKey(email, fresh))).toBeUndefined();
  });

  it("count a client behind the trusted proxy by the address the proxy saw, never a prefix the client sent", async () => {
    const { email } = await withPassword();
    const real = freshAddress();
    const spoofed = freshAddress();
    expect(
      (await signIn(email, newPassword(), { address: `${spoofed}, ${real}` }))
        .status,
    ).toBe(401);
    expect((await counted(networkKey(email, real)))?.count).toBe(1);
    expect(await counted(networkKey(email, spoofed))).toBeUndefined();
    // Better Auth's per-client minute counts the same client.
    for (let attempt = 1; attempt < 5; attempt += 1)
      expect(
        (
          await signIn(newEmail(), newPassword(), {
            address: `${freshAddress()}, ${real}`,
          })
        ).status,
      ).toBe(401);
    expect(
      (
        await signIn(newEmail(), newPassword(), {
          address: `${freshAddress()}, ${real}`,
        })
      ).status,
    ).toBe(429);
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
    await expect(
      pool.query("select * from password_credential limit 1"),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      pool.query("select * from password_link limit 1"),
    ).rejects.toMatchObject({ code: "42501" });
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

describe("a link and the grant it was made with", () => {
  const CLI = "mb-cli";

  /** An admin with a live session, as the api sees them through `mb` or in a browser. */
  async function maker() {
    const { email, password } = await withPassword(["admin"]);
    expect((await signIn(email, password)).status).toBe(303);
    const id = (await userOf(email))?.id ?? "";
    const { rows } = await owner.query<{ id: string }>(
      "select id from session where user_id = $1",
      [id],
    );
    const sessionId = rows[0]?.id ?? "";
    await owner.query(
      `insert into oauth_client (id, client_id, redirect_uris, created_at, updated_at)
       select $1, $2, '{}', now(), now()
       where not exists (select from oauth_client where client_id = $2)`,
      [randomUUID(), CLI],
    );
    const grant = await databaseRolesForUser(pool, id);
    const access = createAccessManagement({
      pool,
      authorizer: createAuthorizer(cerbosUrl()),
      baseUrl: new URL(BASE),
      password: true,
    });
    const make = async (door: "cli" | "web", to?: string) => {
      const now = Date.now();
      const principal: Principal = {
        kind: "person",
        id,
        roles: grant?.roles ?? [],
        attributes: grant?.attributes ?? {},
        ...(door === "web"
          ? {
              via: "browser",
              client_id: null,
              connection: { kind: "session", id: sessionId },
            }
          : {
              via: "api",
              client_id: CLI,
              sid: sessionId,
              scopes: ["metrics:read", "access:write"],
              connection: {
                kind: "oauth",
                id: CLI,
                sessionId,
                issuedAt: now,
                expiresAt: now + 3_600_000,
              },
            }),
      };
      const target = to ?? (await invited());
      const { link } = await access.passwordLink(principal, randomUUID(), {
        email: target,
      });
      return new URL(link).searchParams.get("token") ?? "";
    };
    return { id, sessionId, make };
  }

  const works = async (token: string) =>
    (await send(`/set-password?token=${token}`)).status === 200;

  async function transaction(work: (db: pg.PoolClient) => Promise<unknown>) {
    const db = await pool.connect();
    try {
      await db.query("begin");
      await work(db);
      await db.query("commit");
    } finally {
      db.release();
    }
  }

  it("ends unused when somebody revokes that grant, and no other link does", async () => {
    const { id, sessionId, make } = await maker();
    const other = await maker();
    const ended = await make("cli");
    const inBrowser = await make("web");
    const elsewhere = await other.make("cli");
    await transaction((db) =>
      endGrant(db, { userId: id, clientId: CLI, sessionId: "another-session" }),
    );
    expect(await works(ended)).toBe(true);
    await transaction((db) =>
      endGrant(db, { userId: id, clientId: CLI, sessionId }),
    );
    expect(await works(ended)).toBe(false);
    const refused = await setPassword(ended, newPassword());
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain(LINK_UNUSABLE);
    expect(await works(inBrowser)).toBe(true);
    expect(await works(elsewhere)).toBe(true);
  });

  it("ends when its maker signs out everywhere, and one made afterwards works", async () => {
    const first = await maker();
    const links = [await first.make("cli"), await first.make("web")];
    await transaction((db) => endEverything(db, first.id));
    for (const link of links) {
      expect(await works(link)).toBe(false);
      expect((await setPassword(link, newPassword())).status).toBe(400);
    }
    // Setting a password ends everything too; maker() links after it.
    expect(await works(await (await maker()).make("web"))).toBe(true);
  });

  it("ends when its maker is suspended, also once they have access again", async () => {
    const { id, make } = await maker();
    const other = await maker();
    const link = await make("web");
    for (const change of [
      { kind: "suspend", person_id: id, reason: "Test suspension" },
      { kind: "unsuspend", person_id: id },
    ]) {
      await pool.query("select public.access_apply($1,$2,'web',null,$3,$4)", [
        other.id,
        other.sessionId,
        randomUUID(),
        JSON.stringify(change),
      ]);
      expect(await works(link)).toBe(false);
      expect((await setPassword(link, newPassword())).status).toBe(400);
    }
  });

  it("does not work once its maker has no access left", async () => {
    const { id, make } = await maker();
    const link = await make("cli");
    expect(await works(link)).toBe(true);
    const { rowCount } = await migrator.query(
      `update access_assignment set state = 'revoked', revoked_at = now(), revision = revision + 1
       where accepted_user_id = $1 and state = 'active'`,
      [id],
    );
    expect(rowCount).toBe(1);
    expect(await works(link)).toBe(false);
    // One made before links named their sign-in is held to the same.
    const client = await owner.connect();
    try {
      await client.query("begin");
      await client.query("select lock_access_state()");
      await client.query(
        "update password_link set client_id = null, session_id = null where created_by = $1",
        [id],
      );
      await client.query("commit");
    } finally {
      client.release();
    }
    expect(await works(link)).toBe(false);
  });

  it("ends when a revoke came while it was being made", async () => {
    const { id, sessionId } = await maker();
    const target = await invited();
    const { token, digest } = newLinkToken();
    const making = await pool.connect();
    const ending = await pool.connect();
    try {
      await making.query("begin");
      await making.query("select lock_access_state()");
      await making.query(
        'select u.id from "user" u join session s on s.user_id = u.id where u.id = $1 and s.id = $2 for share of u,s',
        [id, sessionId],
      );
      await ending.query("begin");
      const locked = ending.query(
        'select id from "user" where id = $1 for update',
        [id],
      );
      await making.query(
        "select public.password_link_issue($1,$2,'cli',$3,$4,$5,$6)",
        [id, sessionId, CLI, randomUUID(), target, digest],
      );
      await making.query("commit");
      await locked;
      expect(await works(token)).toBe(true);
      await endGrant(ending, { userId: id, clientId: CLI, sessionId });
      await ending.query("commit");
    } finally {
      making.release();
      ending.release();
    }
    expect(await works(token)).toBe(false);
  });

  it("outlasts the hour and an ordinary sign-out", async () => {
    const { sessionId, make } = await maker();
    const link = await make("cli");
    await pool.query("delete from session where id = $1", [sessionId]);
    expect(await works(link)).toBe(true);
    expect((await setPassword(link, newPassword())).status).toBe(303);
  });

  it("is not made while its maker's sign-ins are ending", async () => {
    const { id, make } = await maker();
    const target = await invited();
    const db = await pool.connect();
    let made: Promise<unknown>;
    try {
      await db.query("begin");
      await db.query('select id from "user" where id = $1 for update', [id]);
      await endEverything(db, id);
      made = make("web", target).then(
        () => "made",
        () => "refused",
      );
      await vi.waitFor(async () => {
        const { rows } = await owner.query<{ n: number }>(
          `select count(*)::int as n from pg_stat_activity
           where wait_event_type = 'Lock' and query like '%for share of u,s%'`,
        );
        expect(rows[0]?.n).toBeGreaterThan(0);
      }, 10_000);
      await db.query("commit");
    } finally {
      db.release();
    }
    expect(await made).toBe("refused");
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
    // No <base> can move the page's relative form and asset addresses.
    expect(signInPolicy).toContain("base-uri 'none'");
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
        `${String(signInPolicy)}; form-action 'self'`,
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
    const signedIn = await signIn(email, password);
    expect(signedIn.status).toBe(303);
    const device = (deviceOf(signedIn) ?? "").split("=")[1] ?? "";
    expect(device).not.toBe("");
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
      device,
      device.split(".")[2] ?? "",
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
    const consentPage = await send(consent.pathname + consent.search, {
      headers: { cookie },
    });
    expect(consentPage.status).toBe(200);
    expect(consentPage.headers.get("content-security-policy")).toContain(
      "base-uri 'none'",
    );
    expect(consentPage.headers.get("content-security-policy")).not.toContain(
      "form-action",
    );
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

it("derives each password key from the auth secret apart, as the api's other keys are", () => {
  const rate = passwordKey(SECRET, "rate limit");
  const device = passwordKey(SECRET, "device cookie");
  expect(rate).toEqual(derivedKey("rate limit"));
  expect(device).toEqual(derivedKey("device cookie"));
  const keys = [
    rate,
    device,
    passwordKey(
      "another-secret-of-the-same-length-as-this-api-has",
      "rate limit",
    ),
    maskingKey(SECRET),
    Buffer.from(modelTestIdKey(SECRET)),
  ].map((key) => key.toString("hex"));
  for (const key of keys) expect(key).toMatch(/^[0-9a-f]{64}$/);
  expect(new Set(keys).size).toBe(keys.length);
});
