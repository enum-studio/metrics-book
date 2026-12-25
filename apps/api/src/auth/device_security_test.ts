import { DEFAULT_UI } from "../services/ui.js";
import { cerbosUrl } from "../../test/database.js";
import { createAuthorizer } from "../access/authorize.js";
import { signInAudit } from "../../test/sign-in-audit.js";
import { createHash } from "node:crypto";
import { decodeJwt } from "jose";
import pg from "pg";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  API,
  auth,
  BASE,
  freshAddress,
  json,
  MCP,
  migrator,
  rest,
  send,
  signIn,
} from "../../test/mcp-harness.js";
import { roleUrl } from "../../test/database.js";
import { twoReadings } from "../../test/two-readings.js";
import { createApp } from "../app.js";
import { CONTENT_SECURITY_POLICY } from "../http/security-headers.js";
import { createLogger } from "../log.js";
import { createAuth } from "./auth.js";
import { DIFFERENT_NETWORK } from "./device-page.js";
import { CLI_GRANTS, grantTexts } from "./grants.js";
import { CLI_CLIENT_ID, DEVICE_CODE_SECONDS } from "./oauth.js";
import { authorizeReturn } from "./sign-in-page.js";

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const SCOPE = "metrics:read offline_access";
const userCodes: string[] = [];
afterAll(() =>
  migrator.query("delete from device_code where user_code = any($1)", [
    userCodes,
  ]),
);

const digest = (value: string) =>
  createHash("sha256").update(value).digest("base64url");

const post = (
  path: string,
  fields: Record<string, string> | URLSearchParams,
  headers: Record<string, string> = {},
  address?: string,
) =>
  send(
    path,
    {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...headers,
      },
      body: new URLSearchParams(fields).toString(),
    },
    address,
  );

/** What `mb login` asks for: a code for the REST API. */
async function start(fields: Record<string, string> = {}, address?: string) {
  const started = await post(
    "/api/auth/device/code",
    { client_id: CLI_CLIENT_ID, scope: SCOPE, resource: API, ...fields },
    {},
    address,
  );
  const body = await json(started);
  userCodes.push(String(body.user_code));
  return {
    status: started.status,
    body,
    deviceCode: String(body.device_code),
    userCode: String(body.user_code),
  };
}

const token = async (fields: Record<string, string>) =>
  json(
    await post("/api/auth/oauth2/token", {
      client_id: CLI_CLIENT_ID,
      resource: API,
      ...fields,
    }),
  );

/** The CLI's poll. Unless it hurries, it is made as if the interval had passed. */
async function poll(deviceCode: string, hurry = false) {
  if (!hurry)
    await migrator.query(
      "update device_code set last_polled_at = null where device_code = $1",
      [digest(deviceCode)],
    );
  return token({ grant_type: DEVICE_GRANT, device_code: deviceCode });
}

/** A post from the /device page, as the person's browser sends it. */
const page = (
  cookie: string,
  fields: Record<string, string>,
  headers: Record<string, string> = { origin: BASE },
  address?: string,
) => post("/device", fields, { cookie, ...headers }, address);

async function approve(cookie: string, userCode: string) {
  await page(cookie, { user_code: userCode });
  return page(cookie, { user_code: userCode, decision: "approve" });
}

async function row(userCode: string) {
  const { rows } = await migrator.query<Record<string, unknown>>(
    "select user_id, status, session_id, device_code from device_code where user_code = $1",
    [userCode],
  );
  return rows[0];
}

const whoami = (accessToken: unknown) =>
  rest.request("/api/v1/whoami", {
    headers: { authorization: `Bearer ${String(accessToken)}` },
  });

const FRAMING = {
  "x-frame-options": "DENY",
  // The api's policy first, then the page's own: a browser enforces both.
  "content-security-policy": `${CONTENT_SECURITY_POLICY}, default-src 'none'; style-src ${BASE}/brand/access.css ${BASE}/brand/palette.css ${BASE}/brand/look.css; font-src ${BASE}/brand/fonts/; img-src ${BASE}/brand/; base-uri 'none'; frame-ancestors 'none'`,
};
const framing = (response: Response) =>
  Object.fromEntries(
    Object.keys(FRAMING).map((name) => [name, response.headers.get(name)]),
  );

describe("the CLI's device sign-in", () => {
  it("does not grant ops:write when the CLI client omits scope", async () => {
    const started = await post("/api/auth/device/code", {
      client_id: CLI_CLIENT_ID,
      resource: API,
    });
    expect(started.status).toBe(200);
    const body = await json(started);
    userCodes.push(String(body.user_code));
    const person = await signIn();
    expect((await approve(person.cookie, String(body.user_code))).status).toBe(
      200,
    );
    const tokens = await poll(String(body.device_code));
    expect(typeof tokens.access_token).toBe("string");
    expect(String(tokens.scope).split(" ")).not.toContain("ops:write");
    const claims = decodeJwt(String(tokens.access_token));
    expect(String(claims.scope).split(" ")).not.toContain("ops:write");
    expect((await whoami(tokens.access_token)).status).toBe(403);
  });

  it("refuses the scopes of a connector, which only the consent screen grants", async () => {
    for (const scope of ["alerts:write", "questions:write", "apps:use"]) {
      const refused = await post("/api/auth/device/code", {
        client_id: CLI_CLIENT_ID,
        scope: `metrics:read ${scope}`,
        resource: API,
      });
      expect(refused.status, scope).toBe(400);
      expect(await json(refused), scope).toMatchObject({
        error: "invalid_scope",
      });
    }
  });

  it("signs the CLI in for /api/v1 with a refresh token that rotates, until the approving session ends", async () => {
    const cli = freshAddress();
    const { status, body, deviceCode, userCode } = await start({}, cli);
    expect(status).toBe(200);
    expect(body).toMatchObject({
      verification_uri: `${BASE}/device`,
      expires_in: DEVICE_CODE_SECONDS,
      interval: 5,
    });
    expect(body).not.toHaveProperty("verification_uri_complete");
    expect(userCode).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{8}$/);
    expect(await poll(deviceCode)).toMatchObject({
      error: "authorization_pending",
    });

    const person = await signIn();
    expect(
      (await send("/device", { headers: { cookie: person.cookie } })).status,
    ).toBe(200);
    const typed = `${userCode.slice(0, 4)}-${userCode.slice(4)}`.toLowerCase();
    const review = await page(person.cookie, { user_code: typed });
    expect(review.status).toBe(200);
    expect(framing(review)).toEqual(FRAMING);
    const shown = (await review.text()).replaceAll(/\s+/g, " ");
    for (const text of [
      "Metrics Book CLI",
      CLI_CLIENT_ID,
      "Read the metrics",
      "Stay signed in",
      API,
      userCode,
      `Requested from ${cli}, less than a minute ago.`,
      DIFFERENT_NETWORK,
    ])
      expect(shown).toContain(text);
    const answered = await page(person.cookie, {
      user_code: typed,
      decision: "approve",
    });
    expect(answered.status).toBe(200);
    expect(framing(answered)).toEqual(FRAMING);
    const approved = await row(userCode);
    expect(approved?.status).toBe("approved");
    expect(typeof approved?.session_id).toBe("string");

    // Every resource a form repeats is checked, at the exchange and at refresh.
    const twice = async (fields: Record<string, string>) => {
      const form = new URLSearchParams({ client_id: CLI_CLIENT_ID, ...fields });
      form.append("resource", API);
      form.append("resource", MCP);
      return json(await post("/api/auth/oauth2/token", form));
    };
    expect(
      await twice({ grant_type: DEVICE_GRANT, device_code: deviceCode }),
    ).toMatchObject({ error: "invalid_target" });

    const tokens = await poll(deviceCode);
    expect(
      await twice({
        grant_type: "refresh_token",
        refresh_token: String(tokens.refresh_token),
      }),
    ).toMatchObject({ error: "invalid_target" });
    const claims = decodeJwt(String(tokens.access_token));
    expect(claims).toMatchObject({
      aud: API,
      azp: CLI_CLIENT_ID,
      scope: SCOPE,
    });
    expect(claims.sid).toBe(approved?.session_id);
    expect((await whoami(tokens.access_token)).status).toBe(200);
    expect(await poll(deviceCode)).toMatchObject({ error: "invalid_grant" });

    const refresh = (refreshToken: unknown) =>
      token({
        grant_type: "refresh_token",
        refresh_token: String(refreshToken),
      });
    const rotated = await refresh(tokens.refresh_token);
    expect(rotated.refresh_token).toEqual(expect.any(String));
    expect(rotated.refresh_token).not.toBe(tokens.refresh_token);
    expect(await refresh(tokens.refresh_token)).toMatchObject({
      error: "invalid_grant",
    });

    // The approving session past its day ends the CLI's sign-in, though its
    // row is still there (a connector's grant is not bound this way). A fresh
    // sign-in, so a refresh that works first proves the expiry is the cause.
    const lapsing = await start();
    await approve(person.cookie, lapsing.userCode);
    const lapsingTokens = await poll(lapsing.deviceCode);
    const live = await refresh(lapsingTokens.refresh_token);
    expect(live.refresh_token).toEqual(expect.any(String));
    const lapsingSession = decodeJwt(String(lapsingTokens.access_token)).sid;
    expect(lapsingSession).toEqual(expect.any(String));
    await migrator.query(
      "update session set expires_at = now() - interval '1 minute' where id = $1",
      [lapsingSession],
    );
    expect(await refresh(live.refresh_token)).toMatchObject({
      error: "invalid_grant",
      error_description: "This grant has no live session.",
    });
    expect(
      (
        await migrator.query(
          "select 1 from oauth_refresh_token where token = $1 and revoked is null",
          [
            createHash("sha256")
              .update(String(live.refresh_token))
              .digest("base64url"),
          ],
        )
      ).rowCount,
    ).toBe(1);
    await migrator.query(
      "update session set expires_at = now() + interval '1 hour' where id = $1",
      [lapsingSession],
    );

    // Signing out of the browser ends the CLI's sign-in too.
    const again = await start();
    await approve(person.cookie, again.userCode);
    const second = await poll(again.deviceCode);
    const out = await send("/api/auth/sign-out", {
      method: "POST",
      headers: {
        cookie: person.cookie,
        origin: BASE,
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(out.status).toBe(200);
    expect((await whoami(second.access_token)).status).toBe(401);
    expect(await refresh(second.refresh_token)).toMatchObject({
      error: "invalid_grant",
    });
  });

  it("stores the device code as a digest, never in clear, and takes no digest for the code", async () => {
    const { deviceCode, userCode } = await start();
    expect(await row(userCode)).toMatchObject({
      device_code: digest(deviceCode),
    });
    expect(await poll(digest(deviceCode))).toMatchObject({
      error: "invalid_grant",
    });
  });

  it("answers denial with access_denied, and a code past its life with expired_token", async () => {
    const { cookie } = await signIn();
    const denied = await start();
    await page(cookie, { user_code: denied.userCode });
    expect(
      (await page(cookie, { user_code: denied.userCode, decision: "deny" }))
        .status,
    ).toBe(200);
    expect(await poll(denied.deviceCode)).toMatchObject({
      error: "access_denied",
    });

    const expired = await start();
    await migrator.query(
      "update device_code set expires_at = now() - interval '1 minute' where user_code = $1",
      [expired.userCode],
    );
    expect((await page(cookie, { user_code: expired.userCode })).status).toBe(
      400,
    );
    expect(await poll(expired.deviceCode)).toMatchObject({
      error: "expired_token",
    });
  });

  it("no production module can shorten the device poll", async () => {
    const source = new URL("../", import.meta.url);
    const named = [];
    for (const entry of await readdir(source, {
      recursive: true,
      withFileTypes: true,
    })) {
      const path = join(entry.parentPath, entry.name);
      if (
        !entry.isFile() ||
        !/\.(ts|mts|js|mjs)$/.test(entry.name) ||
        /(_security_test|\.test)\.ts$/.test(entry.name)
      )
        continue;
      if ((await readFile(path, "utf8")).includes("devicePollInterval"))
        named.push(relative(fileURLToPath(source), path));
    }
    // auth.ts passes the option through and oauth.ts reads it; no entry point sets it.
    expect(named.sort()).toEqual(["auth/auth.ts", "auth/oauth.ts"]);
    for (const config of [
      "../../../../stack/compose.yml",
      "../../../cli/src/metrics_book/assets/compose.yml",
    ])
      expect(
        await readFile(new URL(config, import.meta.url), "utf8"),
      ).not.toMatch(/devicePollInterval|DEVICE_POLL/);
    // A top-level spread could carry the option without naming it.
    for (const entry of ["../main.ts", "./schema-config.ts"]) {
      const text = await readFile(new URL(entry, import.meta.url), "utf8");
      const start = text.indexOf("createAuth({");
      expect(start, entry).toBeGreaterThan(-1);
      const spreads = [];
      let depth = 0;
      for (let at = start + "createAuth(".length; at < text.length; at++) {
        if (text[at] === "{") depth++;
        else if (text[at] === "}" && --depth === 0) break;
        else if (depth === 1 && text.startsWith("...", at)) spreads.push(at);
      }
      expect(spreads, entry).toEqual([]);
    }
  });

  it("answers a poll inside the interval with slow_down", async () => {
    const { deviceCode } = await start();
    expect(await poll(deviceCode, true)).toMatchObject({
      error: "authorization_pending",
    });
    expect(await poll(deviceCode, true)).toMatchObject({ error: "slow_down" });
  });

  it("lets only mb-cli hold the device grant, binds no code by request, and gives no code for the connector", async () => {
    const register = (grantTypes: string[]) =>
      send("/api/auth/oauth2/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Metrics Book CLI",
          redirect_uris: ["https://claude.example/callback"],
          token_endpoint_auth_method: "none",
          grant_types: grantTypes,
        }),
      });
    expect(
      (await register(["authorization_code", DEVICE_GRANT])).status,
    ).not.toBe(201);
    const connector = String(
      (await json(await register(["authorization_code"]))).client_id,
    );
    const { email } = await signIn();
    const { rows } = await migrator.query<{ id: string }>(
      `select id from "user" where email = $1`,
      [email],
    );
    const asked: Record<string, string>[] = [
      { client_id: connector },
      { user_id: String(rows[0]?.id) },
      { resource: MCP },
    ];
    for (const fields of asked) expect((await start(fields)).status).toBe(400);
    const twice = new URLSearchParams({
      client_id: CLI_CLIENT_ID,
      scope: SCOPE,
    });
    twice.append("resource", API);
    twice.append("resource", MCP);
    expect(
      await json(await post("/api/auth/device/code", twice)),
    ).toMatchObject({ error: "invalid_target" });
    await migrator.query("delete from oauth_client where client_id = $1", [
      connector,
    ]);
  });

  it("gives an address 5 codes a minute, and clears expired codes as it makes new ones", async () => {
    const address = freshAddress();
    const first = await start({}, address);
    await migrator.query(
      "update device_code set expires_at = now() - interval '1 second' where user_code = $1",
      [first.userCode],
    );
    const statuses = [first.status];
    for (let more = 0; more < 5; more += 1)
      statuses.push((await start({}, address)).status);
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
    expect(await row(first.userCode)).toBeUndefined();
  });

  it("lets one address poll the device grant 60 times a minute, and keeps the other grants at 20", async () => {
    const answers = async (
      fields: Record<string, string> | URLSearchParams,
      times: number,
    ) => {
      const address = freshAddress();
      const form = new URLSearchParams({
        client_id: CLI_CLIENT_ID,
        resource: API,
      });
      for (const [name, value] of new URLSearchParams(fields))
        form.append(name, value);
      const answered: Response[] = [];
      for (let each = 0; each < times; each += 1)
        answered.push(await post("/api/auth/oauth2/token", form, {}, address));
      return answered;
    };
    const statuses = async (
      fields: Record<string, string> | URLSearchParams,
      times: number,
    ) => (await answers(fields, times)).map((answer) => answer.status);
    const polls = await statuses(
      { grant_type: DEVICE_GRANT, device_code: "no-such-code" },
      61,
    );
    expect(polls.slice(0, 60).every((status) => status === 400)).toBe(true);
    expect(polls[60]).toBe(429);
    const refreshes = await statuses(
      { grant_type: "refresh_token", refresh_token: "no-such-token" },
      21,
    );
    expect(refreshes.slice(0, 20).every((status) => status === 400)).toBe(true);
    expect(refreshes[20]).toBe(429);

    // A repeated grant_type is refused, and counted against the 20.
    const both = new URLSearchParams([
      ["grant_type", DEVICE_GRANT],
      ["grant_type", "refresh_token"],
      ["device_code", "no-such-code"],
      ["refresh_token", "no-such-token"],
    ]);
    const [first] = await answers(both, 1);
    if (first === undefined)
      throw new Error("the token endpoint did not answer");
    expect(await json(first)).toMatchObject({
      error: "invalid_request",
    });
    const repeated = await statuses(both, 21);
    expect(repeated.slice(0, 20).every((status) => status === 400)).toBe(true);
    expect(repeated[20]).toBe(429);
  });

  it("warns of no other network when the CLI asked from the approver's address, and says how long ago", async () => {
    const address = freshAddress();
    const { userCode } = await start({}, address);
    await migrator.query(
      "update device_code set created_at = created_at - interval '2 minutes' where user_code = $1",
      [userCode],
    );
    const { cookie } = await signIn();
    const shown = (
      await (
        await page(cookie, { user_code: userCode }, { origin: BASE }, address)
      ).text()
    ).replaceAll(/\s+/g, " ");
    expect(shown).toContain(`Requested from ${address}, 2 minutes ago.`);
    expect(shown).not.toContain(DIFFERENT_NETWORK);
  });

  it("logs why the CLI's client could not be made, and issues no code until it is", async () => {
    await auth.$context;
    const lines: string[] = [];
    const logger = createLogger("error", (line: string) => lines.push(line));
    const locked = new pg.Pool({
      connectionString: roleUrl("api_rw"),
      options: "-c lock_timeout=300",
    });
    const holder = await migrator.connect();
    try {
      // Inserts into oauth_client wait, and time out; reads go on.
      await holder.query("begin");
      await holder.query("lock table oauth_client in share mode");
      const stalled = createAuth({
        authorizer: createAuthorizer(cerbosUrl()),
        audit: signInAudit,
        pool: locked,
        deadlinePool: locked,
        rateLimitPool: locked,
        baseUrl: new URL(BASE),
        secret: "a-secret-only-the-stalled-start-test-uses",
        devSignIn: false,
        // As the harness's send does, so this run's address has a rate-limit
        // bucket of its own and a rerun inside the window is not counted.
        trustedProxies: ["127.0.0.1"],
        logger,
        access: {
          assignments: [],
          serviceAccounts: new Map(),
          apps: new Map(),
        },
        providers: {},
      });
      const stalledApp = createApp({
        pool: locked,
        gitSha: "3b5aa24",
        logger,
        auth: stalled,
      });
      const address = freshAddress();
      const ask = () =>
        stalledApp.request(
          "/api/auth/device/code",
          {
            method: "POST",
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              "x-forwarded-for": address,
            },
            body: new URLSearchParams({
              client_id: CLI_CLIENT_ID,
              scope: SCOPE,
              resource: API,
            }).toString(),
          },
          { incoming: { socket: { remoteAddress: "127.0.0.1" } } },
        );
      const refused = await ask();
      expect(refused.status).toBe(500);
      expect(await refused.text()).not.toContain("user_code");
      expect(lines.join("\n")).toMatch(
        /the CLI's client was not made[^\n]*lock timeout/,
      );
      await holder.query("commit");
      const issued = await json(await ask());
      userCodes.push(String(issued.user_code));
      expect(issued.user_code).toEqual(expect.any(String));
    } finally {
      await holder.query("rollback");
      holder.release();
      await locked.end();
    }
  });
});

describe("approving a code (GHSA-cq3f-vc6p-68fh, GHSA-q84f-53jg-9ppm)", () => {
  it("lets only the first person to type a code see or answer it", async () => {
    const { userCode } = await start();
    const owner = await signIn();
    const other = await signIn();
    expect((await page(owner.cookie, { user_code: userCode })).status).toBe(
      200,
    );
    // To anyone else a claimed code reads exactly like a wrong one.
    const seen = await page(other.cookie, { user_code: userCode });
    const wrong = await page(other.cookie, { user_code: "BCDFGHJK" });
    expect([seen.status, await seen.text()]).toEqual([
      wrong.status,
      await wrong.text(),
    ]);
    expect(seen.status).toBe(400);
    for (const decision of ["approve", "deny"])
      expect(
        (await page(other.cookie, { user_code: userCode, decision })).status,
      ).toBe(403);
    expect(await row(userCode)).toMatchObject({ status: "pending" });
  });

  it("claims no code from a link, a post from another site, a post with no origin, or a framed page", async () => {
    const { userCode } = await start();
    const { cookie } = await signIn();
    const linked = await send(`/device?user_code=${userCode}`, {
      headers: { cookie },
    });
    expect(linked.status).toBe(200);
    expect(await linked.text()).not.toContain(userCode);
    expect(framing(linked)).toEqual(FRAMING);
    const foreign: Record<string, string>[] = [
      { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
      { origin: "https://evil.example" },
      { origin: BASE, "sec-fetch-site": "same-site" },
      {},
    ];
    const asks: Record<string, string>[] = [
      { user_code: userCode },
      { user_code: userCode, decision: "approve" },
    ];
    for (const headers of foreign)
      for (const fields of asks)
        expect((await page(cookie, fields, headers)).status).toBe(403);
    expect(await row(userCode)).toMatchObject({
      user_id: null,
      status: "pending",
    });
  });

  it("sends a person without a session to sign in and back with no code, and holds an address to 5 lookups a code's life", async () => {
    const toSignIn = `/sign-in?return=${encodeURIComponent("/device")}`;
    for (const sent of [
      await send("/device?user_code=BCDFGHJK"),
      await post("/device", { user_code: "BCDFGHJK" }),
    ])
      expect([sent.status, sent.headers.get("location")]).toEqual([
        303,
        toSignIn,
      ]);
    // A sign-in returns to the bare page only, never to one carrying a code.
    expect(authorizeReturn("/device", DEFAULT_UI)).toBe("/device");
    expect(authorizeReturn("/device?user_code=BCDFGHJK", DEFAULT_UI)).toBe("");
    const { cookie } = await signIn();
    const address = freshAddress();
    const statuses: number[] = [];
    for (let guess = 0; guess < 6; guess += 1)
      statuses.push(
        (
          await page(
            cookie,
            { user_code: "BCDFGHJK" },
            { origin: BASE },
            address,
          )
        ).status,
      );
    expect(statuses).toEqual([400, 400, 400, 400, 400, 429]);
  });
});

it.each(["ops:write", "access:write", "secrets:read", "limits:write"])(
  "names %s when refusing offline access",
  async (scope) => {
    const refused = await start({ scope: `${scope} offline_access` });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({
      error: "invalid_scope",
      error_description: `${scope} cannot be combined with offline_access.`,
    });
  },
);

it.each([
  ["access:write secrets:read", "access:write", "secrets:read"],
  ["secrets:read access:write", "access:write", "secrets:read"],
  ["ops:write access:write", "ops:write", "access:write"],
  ["secrets:read ops:write", "ops:write", "secrets:read"],
  ["limits:write access:write", "access:write", "limits:write"],
  ["limits:write secrets:read", "secrets:read", "limits:write"],
  [
    "ops:write access:write secrets:read",
    "ops:write",
    "access:write or secrets:read",
  ],
])(
  "gives no code for several restricted scopes in one approval: %s",
  async (scope, one, others) => {
    const refused = await start({ scope });
    expect(refused.status).toBe(400);
    expect(refused.body).toMatchObject({
      error: "invalid_scope",
      error_description: `${one} cannot be combined with ${others}. Ask for one at a time.`,
    });
  },
);

it.each([
  ["scope", "metrics:read access:write secrets:read offline_access"],
  ["client_id", CLI_CLIENT_ID],
  ["user_id", "someone-else"],
])(
  "gives no code when %s is repeated, an empty value before or after included",
  async (name, value) => {
    // The provider skips an empty value, so it would read what no check saw.
    for (const values of [
      [value, ""],
      ["", value],
    ]) {
      const form = new URLSearchParams({
        client_id: CLI_CLIENT_ID,
        scope: SCOPE,
        resource: API,
      });
      form.delete(name);
      for (const each of values) form.append(name, each);
      const refused = await post("/api/auth/device/code", form);
      expect(refused.status).toBe(400);
      expect(await json(refused)).toMatchObject({
        error: "invalid_request",
        error_description: `${name} must not be repeated.`,
      });
    }
  },
);

it.each([
  ["scope", "metrics:read access:write secrets:read offline_access"],
  ["client_id", "another-client"],
  ["user_id", "someone-else"],
])(
  "gives no code when the provider would read another %s than the checks",
  async (name, hidden) => {
    const shown = { client_id: CLI_CLIENT_ID, scope: SCOPE, resource: API };
    for (const { type, body, refusal } of twoReadings(shown, name, hidden)) {
      const refused = await send("/api/auth/device/code", {
        method: "POST",
        headers: { "content-type": type },
        body,
      });
      expect(refused.status).toBe(refusal.status);
      expect(await json(refused)).toMatchObject(refusal.body);
    }
  },
);

it.each([
  ["grant_type", "refresh_token"],
  ["scope", "metrics:read"],
  ["client_id", "another-client"],
  ["client_secret", "a-made-up-value"],
  ["client_assertion", "a.made-up.assertion"],
  ["client_assertion_type", "another-type"],
])(
  "gives no token when the provider would read another %s than the checks",
  async (name, hidden) => {
    const shown = {
      client_id: CLI_CLIENT_ID,
      resource: API,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: "no-such-code",
    };
    // This endpoint takes no plain JSON.
    for (const { type, body, refusal } of twoReadings(
      shown,
      name,
      hidden,
    ).slice(0, 2)) {
      const refused = await send("/api/auth/oauth2/token", {
        method: "POST",
        headers: { "content-type": type },
        body,
      });
      expect(refused.status).toBe(refusal.status);
      expect(await json(refused)).toMatchObject(refusal.body);
    }
  },
);

it.each([
  "application/x-www-form-urlencoded; charset=utf-8",
  "application/x-www-form-urlencoded;charset=UTF-8",
])(
  "reads a token request sent as %s, as many clients send it",
  async (type) => {
    const refused = await send("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "content-type": type },
      body: new URLSearchParams({
        client_id: CLI_CLIENT_ID,
        resource: API,
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: "no-such-code",
      }).toString(),
    });
    // The provider looked the code up: the type did not turn the form away.
    expect(refused.status).toBe(400);
    expect(await json(refused)).toMatchObject({ error: "invalid_grant" });
  },
);

it.each([
  "refresh_token",
  "client_credentials",
  "urn:ietf:params:oauth:grant-type:device_code",
])(
  "gives no token for %s with space around it, which the provider would trim",
  async (grant) => {
    for (const padded of [`${grant} `, ` ${grant}`, `${grant}\t`]) {
      expect(
        await token({
          grant_type: padded,
          refresh_token: "no-such-token",
          device_code: "no-such-code",
        }),
      ).toMatchObject({
        error: "invalid_request",
        error_description: "grant_type must have no space around it.",
      });
    }
  },
);

it.each(["access:write", "secrets:read", "limits:write"])(
  "issues an explicit %s grant for one hour without refresh or offline access",
  async (scope) => {
    const login = await signIn(["admin"]);
    const grant = await start({ scope });
    expect(grant.status).toBe(200);
    expect((await approve(login.cookie, grant.userCode)).status).toBe(200);
    const issued = await poll(grant.deviceCode);
    // The data scope and the one asked for: neither brings the other.
    expect(issued.scope).toBe(`metrics:read ${scope}`);
    expect(issued.refresh_token).toBeUndefined();
    const claims = decodeJwt(String(issued.access_token));
    expect(claims).toMatchObject({
      azp: "mb-cli",
      aud: API,
      scope: `metrics:read ${scope}`,
    });
    expect(Number(claims.exp) - Number(claims.iat)).toBeLessThanOrEqual(3600);
    expect(typeof claims.sid).toBe("string");
    expect((await whoami(issued.access_token)).status).toBe(200);
    const invalidScopes: Record<string, string>[] = [
      { scope: `${scope} offline_access` },
      { scope, client_id: "other-client" },
      { scope, resource: MCP },
    ];
    for (const fields of invalidScopes)
      expect((await start(fields)).status).toBe(400);
  },
);

it.each([
  ["metrics:read offline_access", "The connection now shows under Settings"],
  ["access:write", "To end it sooner, sign out of this browser."],
  ["metrics:read ops:write", "To end it sooner, sign out of this browser."],
  ["secrets:read", "To end it sooner, sign out of this browser."],
  ["limits:write", "To end it sooner, sign out of this browser."],
])(
  "shows all that %s opens before the answer, and after it where that ends",
  async (scope, ending) => {
    const { cookie } = await signIn(["admin"]);
    const grant = await start({ scope });
    const asked = await page(cookie, { user_code: grant.userCode });
    expect(asked.status).toBe(200);
    const unescaped = async (response: Response) =>
      (await response.text()).replaceAll("&#39;", "'").replaceAll(/\s+/g, " ");
    const text = await unescaped(asked);
    // Every token of the command line reads and acts too, whatever else it holds.
    for (const line of grantTexts(CLI_GRANTS, [
      ...new Set(["metrics:read", ...scope.split(" ")]),
    ]))
      expect(text).toContain(line);
    const answered = await page(cookie, {
      user_code: grant.userCode,
      decision: "approve",
    });
    expect(answered.status).toBe(200);
    expect(await unescaped(answered)).toContain(ending);
  },
);

it("tells the person what secrets:read lets mb read, for how long, and what it never shows", async () => {
  const { cookie } = await signIn(["admin"]);
  const grant = await start({ scope: "secrets:read" });
  const asked = await page(cookie, { user_code: grant.userCode });
  expect(asked.status).toBe(200);
  const text = (await asked.text()).replaceAll(/\s+/g, " ");
  expect(text).toContain(
    "Read the names and states of the secrets this stack uses, for one hour. It never sees a value or its last characters.",
  );
  expect(text).not.toContain("secrets:read");
});

it.each(["access:write", "secrets:read", "limits:write"])(
  "refuses %s on refresh and authorization-code exchanges",
  async (scope) => {
    for (const grant_type of [
      "refresh_token",
      "authorization_code",
      "client_credentials",
    ]) {
      const refused = await token({
        grant_type,
        scope: `metrics:read ${scope}`,
        code: "missing",
        refresh_token: "missing",
      });
      expect(refused.error).toBe("invalid_scope");
    }
    const read = await start();
    const person = await signIn();
    await approve(person.cookie, read.userCode);
    const issued = await poll(read.deviceCode);
    expect(String(issued.scope)).not.toContain(scope);
    expect(
      await token({
        grant_type: "refresh_token",
        refresh_token: String(issued.refresh_token),
        scope: `metrics:read ${scope}`,
      }),
    ).toMatchObject({ error: "invalid_scope" });
  },
);

it("refuses to refresh a grant that holds secrets:read, were one ever stored", async () => {
  const person = await signIn();
  const read = await start();
  await approve(person.cookie, read.userCode);
  const refresh_token = String((await poll(read.deviceCode)).refresh_token);
  await migrator.query(
    "update oauth_refresh_token set scopes = $2 where token = $1",
    [digest(refresh_token), ["metrics:read", "secrets:read"]],
  );
  expect(
    await token({ grant_type: "refresh_token", refresh_token }),
  ).toMatchObject({
    error: "invalid_grant",
    error_description: "This grant cannot be refreshed.",
  });
});
