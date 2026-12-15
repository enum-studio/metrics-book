import { DEFAULT_UI } from "../services/ui.js";
import { expect, it } from "vitest";
import { z } from "zod";
import { decodeJwt } from "jose";
import {
  BASE,
  API,
  build,
  from,
  pool,
  signIn,
  withApiKeys,
} from "../../test/service-account.js";
import { cerbosUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { createApp } from "../app.js";
import { createAuthorizer } from "../access/authorize.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import { createTeamCuration } from "../services/team-curation.js";
import { generateOpenApiDocument } from "../../scripts/openapi.js";

const paths = [
  "/me/home",
  "/curation/teams",
  "/curation/teams/sales_viewer",
  "/curation/teams?manage=true",
  "/curation/teams/sales_viewer?manage=true",
  "/curation/changes",
];
const anyString: unknown = expect.any(String);
const service = createTeamCuration({
  ui: DEFAULT_UI,
  teams: ["sales_viewer", "rest_test", "replaced_item"],
  pool,
  authorizer: createAuthorizer(cerbosUrl()),
  baseUrl: new URL(BASE),
  catalog: { names: () => [], attributes: () => Promise.resolve(null) },
  reports: new Map(),
});
function application(auth: ReturnType<typeof build>["auth"]) {
  return createApp({
    pool,
    auth,
    logger,
    gitSha: "test",
    teamCuration: service,
    apiKeys: apiKeyRuntime(pool),
  });
}
const send = (
  app: ReturnType<typeof createApp>,
  path: string,
  headers: Record<string, string>,
) =>
  from(app, `/api/v1${path}`, {
    headers: { ...headers, "content-type": "application/json" },
    ...(path === "/curation/changes"
      ? {
          method: "POST",
          body: JSON.stringify({
            kind: "clear",
            role: "rest_test",
            revision: "0",
          }),
        }
      : {}),
  });
it("checks credentials and person/admin permission on every curation route", async () => {
  const built = build([]);
  const app = application(built.auth);
  for (const role of ["viewer", "admin"]) {
    const cookie = await signIn(built, [role]);
    for (const path of paths) {
      const response = await send(app, path, { cookie, origin: BASE });
      const expected =
        path === "/curation/teams/sales_viewer"
          ? 404
          : path.includes("manage=true") || path === "/curation/changes"
            ? role === "admin"
              ? 200
              : 403
            : 200;
      expect(response.status, `${role} ${path}`).toBe(expected);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect((await send(app, path, {})).status).toBe(401);
    }
    expect(
      (
        await send(app, "/curation/changes", {
          cookie,
          origin: "https://foreign.invalid",
        })
      ).status,
    ).toBe(403);
    expect((await send(app, "/me/home?role=admin", { cookie })).status).toBe(
      400,
    );
    expect(
      (await send(app, "/curation/teams?limit=201", { cookie })).status,
    ).toBe(400);
  }
});
it("limits every curation read by the signed-in principal", async () => {
  const built = build([]);
  const cookie = await signIn(built, ["admin"]);
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!session) throw new Error("missing session");
  await pool.query(
    "insert into query_rate(principal_kind,principal_id,window_start,count) values('person',$1,to_timestamp(floor(extract(epoch from now())/60)*60),60) on conflict(bucket,principal_kind,principal_id,window_start) do update set count=60",
    [session.user.id],
  );
  for (const path of paths.filter((path) => path !== "/curation/changes")) {
    const response = await send(application(built.auth), path, { cookie });
    expect(response.status).toBe(429);
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
  }
  expect(
    (
      await pool.query(
        "select action,status from audit_event where principal_id=$1 and status='rate_limited'",
        [session.user.id],
      )
    ).rows,
  ).toEqual([{ action: "access_curation_refusal", status: "rate_limited" }]);
});
it("refuses real service-account API keys even with admin", async () => {
  const account = await withApiKeys({ roles: ["admin"] });
  const app = application(account.built.auth);
  const key = (await account.make()).key;
  for (const path of paths)
    expect(
      (await send(app, path, { authorization: `Bearer ${key}` })).status,
    ).toBe(403);
});
it("uses the real one-hour no-refresh device grant, refuses read and ops writes, and rechecks session revocation", async () => {
  const built = build([]);
  const app = application(built.auth);
  const cookie = await signIn(built, ["admin"]);
  const post = (
    path: string,
    fields: Record<string, string>,
    headers: Record<string, string> = {},
  ) =>
    from(app, path, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...headers,
      },
      body: new URLSearchParams(fields).toString(),
    });
  for (const scope of [
    "metrics:read",
    "metrics:read ops:write",
    "access:write",
  ]) {
    const started = await post("/api/auth/device/code", {
      client_id: "mb-cli",
      resource: API,
      scope,
    });
    expect(started.status).toBe(200);
    const code = z
      .object({ device_code: z.string(), user_code: z.string() })
      .parse(await started.json());
    await post(
      "/device",
      { user_code: code.user_code },
      { cookie, origin: BASE },
    );
    const approved = await post(
      "/device",
      { user_code: code.user_code, decision: "approve" },
      { cookie, origin: BASE },
    );
    expect(approved.status).toBe(200);
    const response = await post("/api/auth/oauth2/token", {
      client_id: "mb-cli",
      resource: API,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: code.device_code,
    });
    expect(response.status).toBe(200);
    const issued = z
      .object({
        access_token: z.string(),
        refresh_token: z.string().optional(),
      })
      .parse(await response.json());
    const headers = { authorization: `Bearer ${issued.access_token}` };
    const home = await send(app, "/me/home", headers);
    expect(home.status, `${scope}: ${await home.text()}`).toBe(200);
    const changed = await send(app, "/curation/changes", headers);
    expect(changed.status).toBe(scope === "access:write" ? 200 : 403);
    if (scope !== "access:write")
      expect(await changed.json()).toMatchObject({
        error: "access.scope_required",
        rule: "curation changes require access:write",
      });
    else {
      expect(issued.refresh_token).toBeUndefined();
      const claims = decodeJwt(issued.access_token);
      expect(Number(claims.exp) - Number(claims.iat)).toBeLessThanOrEqual(3600);
      expect(claims.scope).toBe("metrics:read access:write");
      expect(
        (
          await pool.query(
            "select via,actor_person_id,actor_session_id from audit_event where action='access_curation_clear' and principal_id=$1 order by id desc limit 1",
            [claims.sub],
          )
        ).rows,
      ).toEqual([
        {
          via: "cli",
          actor_person_id: claims.sub,
          actor_session_id: claims.sid,
        },
      ]);
      await pool.query("update session set expires_at=now() where id=$1", [
        claims.sid,
      ]);
      expect((await send(app, "/curation/changes", headers)).status).toBe(401);
    }
  }
});
it("documents the new person routes and named database refusal", async () => {
  const document = await generateOpenApiDocument();
  for (const path of [
    "/api/v1/me/home",
    "/api/v1/curation/teams",
    "/api/v1/curation/teams/{role}",
    "/api/v1/curation/changes",
  ]) {
    const route = document.paths[path];
    expect(route).toBeDefined();
    expect(JSON.stringify(route)).toContain("access:write");
  }
});

it("reads as the impersonated target with both identities and refuses management", async () => {
  const built = build([]);
  const app = application(built.auth);
  const targetCookie = await signIn(built, ["viewer"]);
  const target = await built.auth.api.getSession({
    headers: new Headers({ cookie: targetCookie }),
  });
  const cookie = await signIn(built, ["admin"]);
  const actor = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  const entered = await from(app, "/api/auth/impersonation/start", {
    method: "POST",
    headers: { cookie, origin: BASE, "content-type": "application/json" },
    body: JSON.stringify({ person_id: target?.user.id }),
  });
  expect(entered.status).toBe(200);
  const viewing = entered.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  const response = await send(app, "/me/home", { cookie: viewing });
  expect(response.status).toBe(200);
  expect(
    (
      await pool.query(
        "select principal_id,actor_person_id,impersonation_id from audit_event where action='access_curation_read' and principal_id=$1",
        [target?.user.id],
      )
    ).rows,
  ).toEqual([
    {
      principal_id: target?.user.id,
      actor_person_id: actor?.user.id,
      impersonation_id: anyString,
    },
  ]);
  for (const path of ["/curation/teams?manage=true", "/curation/changes"]) {
    const response = await send(app, path, { cookie: viewing, origin: BASE });
    expect(response.status).toBe(403);
    const body: unknown = await response.json();
    if (path === "/curation/teams?manage=true")
      expect(body).toMatchObject({
        error: "access.impersonation_read_only",
        message: "Curation is read only while viewing as another person.",
        suggestion: "Return to your own account.",
      });
    else
      expect(body).toEqual({
        error: "forbidden",
        code: "access.impersonation_read_only",
      });
  }
});

it("refuses an item ID absent from the current home with curation guidance", async () => {
  const built = build([]);
  const app = application(built.auth);
  const cookie = await signIn(built, ["admin"]);
  const response = await from(app, "/api/v1/curation/changes", {
    method: "POST",
    headers: { cookie, origin: BASE, "content-type": "application/json" },
    body: JSON.stringify({
      kind: "replace",
      role: "replaced_item",
      revision: "0",
      items: [{ id: "00000000-0000-4000-8000-000000000001" }],
    }),
  });
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    error: "curation.item_replaced",
    message: "A saved item is no longer in this team home.",
    field: "items",
    value: null,
    rule: "kept item IDs belong to the current team home",
    suggestion: "Read the team home again and add the item by name.",
  });
});
