import { randomUUID } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { roleUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import {
  authorizer,
  BASE,
  body,
  build,
  type Built,
  from,
  migrator,
  pool,
  signIn,
  withApiKeys,
} from "../../test/service-account.js";
import pg from "pg";
import type { Principal } from "../access/principal.js";
import { createAccessManagement } from "../services/access-management.js";

// Pausing an app or a connection (docs/specs/2026-12-23-apps-and-their-contracts.md,
// D2), on real Postgres and Cerbos through the routes: who may read and who may change
// it, one audit row for a change and none for no change, and what the database refuses
// whoever asks. What a pause holds back is proven beside each thing it holds: the token
// and the shell in apps_security_test.ts, work in app-work_security_test.ts and
// app-work-messages_security_test.ts, reads in app-reads_security_test.ts, sends in
// services/action-release_security_test.ts and the runner's lanes.

const PAUSES = "/api/v1/admin/access/pauses";
const service = createAccessManagement({
  pool,
  authorizer,
  baseUrl: new URL(BASE),
  pausable: {
    apps: [{ name: "purchasing", label: "Purchasing" }],
    connections: [
      {
        name: "shop_api",
        kind: "http",
        origin: "https://shop.example.com",
        secret_names: ["CONNECTION__SHOP_API__TOKEN"],
        allow: [],
      },
    ],
  },
});
let account: Awaited<ReturnType<typeof withApiKeys>>;
let key: string;
let built: Built;
let admin: { cookie: string; id: string; session: string };
let viewer: string;

beforeAll(async () => {
  account = await withApiKeys({ roles: ["admin"] });
  built = build([account.declared], {}, logger, { accessManagement: service });
  await built.sync();
  ({ key } = await account.make());
  const cookie = await signIn(built, ["admin"]);
  const id = String(
    (await body(await from(built.app, "/api/v1/me", { headers: { cookie } })))
      .id,
  );
  const { rows } = await migrator.query<{ id: string; name: string }>(
    `update "user" set name='Example Admin' where id=$1
      returning (select s.id from session s where s.user_id=$1 limit 1) as id`,
    [id],
  );
  admin = { cookie, id, session: rows[0]?.id ?? "" };
  viewer = await signIn(built, ["viewer"]);
}, 240_000);
afterEach(() => migrator.query("delete from paused"));

const send = (
  method: "GET" | "PUT" | "DELETE",
  path: string,
  headers: Record<string, string> = { cookie: admin.cookie },
) =>
  from(built.app, path === "" ? PAUSES : `${PAUSES}/${path}`, {
    method,
    headers: { origin: BASE, ...headers },
  });
const ok = async (response: Response) => {
  const answer = await body(response);
  expect(response.status, JSON.stringify(answer)).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  return answer;
};
const held = async () =>
  (
    await migrator.query<{ name: string; paused_by: string }>(
      "select name,paused_by from paused order by name",
    )
  ).rows;
const recorded = async (actions = ["access_pause", "access_resume"]) =>
  (
    await migrator.query(
      `select action,resource_id,decision,status,"before","after",via,actor_person_id
        from audit_event where principal_id=$1 and action=any($2) order by id`,
      [admin.id, actions],
    )
  ).rows as Record<string, unknown>[];
const at = expect.stringMatching(/^\d{4}-\d\d-\d\dT.+Z$/u) as string;

describe("a person who manages access", () => {
  it("reads what can be paused, and pauses and resumes it with one audit row each", async () => {
    const running = {
      apps: [{ name: "purchasing", label: "Purchasing", paused: null }],
      connections: [{ name: "shop_api", label: "Shop api", paused: null }],
    };
    expect(await ok(await send("GET", ""))).toEqual(running);
    const item = {
      name: "purchasing",
      label: "Purchasing",
      paused: { by: "Example Admin", at },
    };
    const first = await ok(await send("PUT", "app/purchasing"));
    expect(first).toEqual(item);
    // Again: the same answer, with the first time, and nothing changed.
    expect(await ok(await send("PUT", "app/purchasing"))).toEqual(first);
    expect(await ok(await send("GET", ""))).toEqual({
      ...running,
      apps: [first],
    });
    expect(await ok(await send("PUT", "connection/shop_api"))).toMatchObject({
      name: "shop_api",
      paused: { by: "Example Admin" },
    });
    expect(await held()).toEqual([
      { name: "purchasing", paused_by: admin.id },
      { name: "shop_api", paused_by: admin.id },
    ]);
    for (let twice = 0; twice < 2; twice++)
      expect(await ok(await send("DELETE", "app/purchasing"))).toEqual({
        ...item,
        paused: null,
      });
    const row = expect.objectContaining({
      name: "purchasing",
      paused_by: admin.id,
    }) as unknown;
    const event = {
      decision: "allow",
      status: "ok",
      via: "web",
      actor_person_id: admin.id,
    };
    expect(await recorded()).toEqual([
      {
        ...event,
        action: "access_pause",
        resource_id: "app/purchasing",
        before: null,
        after: row,
      },
      {
        ...event,
        action: "access_pause",
        resource_id: "connection/shop_api",
        before: null,
        after: expect.objectContaining({ name: "shop_api" }) as unknown,
      },
      {
        ...event,
        action: "access_resume",
        resource_id: "app/purchasing",
        before: row,
        after: null,
      },
    ]);
    expect(await recorded(["access_read"])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ resource_id: "pauses", status: "ok" }),
      ]),
    );
  });

  it("is told of a name the project does not have, and nothing is stored", async () => {
    for (const path of [
      "app/absent",
      "app/shop_api",
      "connection/purchasing",
      "team/purchasing",
      "app/Not%20a%20name",
    ])
      for (const method of ["PUT", "DELETE"] as const) {
        const response = await send(method, path);
        expect(response.status).toBe(404);
        expect(await body(response)).toMatchObject({
          error: "access.pause_not_found",
          suggestion: expect.stringContaining("mb access pauses") as string,
        });
      }
    expect(await held()).toEqual([]);
  });

  it("changes nothing when the change cannot be recorded", async () => {
    await migrator.query("revoke insert on audit_event from access_owner");
    try {
      expect((await send("PUT", "app/purchasing")).status).toBe(503);
    } finally {
      await migrator.query("grant insert on audit_event to access_owner");
    }
    expect(await held()).toEqual([]);
  });
});

describe("nobody else", () => {
  const all = [
    ["GET", ""],
    ["PUT", "app/purchasing"],
    ["DELETE", "app/purchasing"],
    // The same for a name that is not there: it is refused before it is looked up.
    ["PUT", "app/absent"],
  ] as const;

  it("reads or changes a pause: no credential, no admin, a service account or another origin", async () => {
    await ok(await send("PUT", "connection/shop_api"));
    const before = await held();
    for (const [method, path] of all) {
      expect((await send(method, path, {})).status).toBe(401);
      expect((await send(method, path, { cookie: viewer })).status).toBe(403);
      expect(
        (await send(method, path, { authorization: `Bearer ${key}` })).status,
      ).toBe(403);
    }
    for (const [method, path] of all.slice(1))
      expect(
        (
          await send(method, path, {
            cookie: admin.cookie,
            origin: "https://evil.example.com",
          })
        ).status,
      ).toBe(403);
    expect(await held()).toEqual(before);
  });

  const mb = (scopes: string[], lives = 3_600_000): Principal => ({
    kind: "person",
    id: admin.id,
    roles: ["admin"],
    attributes: {},
    via: "api",
    client_id: "mb-cli",
    scopes,
    connection: {
      kind: "oauth",
      id: "mb-cli",
      sessionId: admin.session,
      issuedAt: Date.now(),
      expiresAt: Date.now() + lives,
    },
  });
  const change = (principal: Principal, name = "purchasing") =>
    service.setPaused(principal, randomUUID(), "app", name, true);

  it("changes one through mb without access:write, and is told how to get it", async () => {
    for (const scopes of [["metrics:read"], ["metrics:read", "ops:write"]])
      for (const name of ["purchasing", "absent"])
        await expect(change(mb(scopes), name)).rejects.toMatchObject({
          status: 403,
          code: "access.scope_required",
          suggestion: expect.stringContaining(
            "mb login --scopes access:write",
          ) as string,
        });
    // A grant that lives longer than an hour is not one for changes.
    await expect(
      change(mb(["metrics:read", "access:write"], 7_200_000)),
    ).rejects.toMatchObject({ status: 403 });
    for (const principal of [
      { ...mb(["metrics:read", "access:write"]), via: "mcp" as const },
      { ...mb(["metrics:read", "access:write"]), client_id: "other" },
    ])
      await expect(change(principal)).rejects.toMatchObject({ status: 403 });
    expect(await held()).toEqual([]);
  });

  it("changes one while viewing as someone, also not in the database itself", async () => {
    const target = String(
      (
        await body(
          await from(built.app, "/api/v1/me", { headers: { cookie: viewer } }),
        )
      ).id,
    );
    const session = randomUUID();
    await migrator.query(
      "insert into session(id,user_id,token,expires_at,updated_at) values($1,$2,$1,now()+interval '10 minutes',now())",
      [session, target],
    );
    const pause = () =>
      pool.query(
        "select access_pause($1,$2,'web',null,$3,'app','purchasing',true)",
        [target, session, randomUUID()],
      );
    // The session is good until somebody views through it.
    await pause();
    expect(await held()).toHaveLength(1);
    await migrator.query("delete from paused");
    await migrator.query(
      "insert into access_impersonation(actor_person_id,target_person_id,actor_session_id,target_session_id,expires_at) values($1,$2,$3,$4,now()+interval '10 minutes')",
      [admin.id, target, admin.session, session],
    );
    await expect(pause()).rejects.toMatchObject({ code: "42501" });
    await expect(
      change({
        kind: "person",
        id: target,
        roles: ["viewer"],
        attributes: {},
        via: "browser",
        client_id: null,
        connection: { kind: "session", id: session },
      }),
    ).rejects.toMatchObject({ status: 403 });
    expect(await held()).toEqual([]);
  });
});

describe("the table", () => {
  it("refuses a name no file can have, a pause by nobody and one without a time", async () => {
    for (const [values, constraint] of [
      ["('Shop','x',now())", "paused_name_check"],
      ["('1shop','x',now())", "paused_name_check"],
      ["('','x',now())", "paused_name_check"],
      [`('${"a".repeat(64)}','x',now())`, "paused_name_check"],
      ["('shop','',now())", "paused_by_check"],
      [`('shop','${"x".repeat(257)}',now())`, "paused_by_check"],
      ["('shop','x','infinity')", "paused_at_check"],
    ] as const)
      await expect(
        migrator.query(
          `insert into paused(name,paused_by,paused_at) values${values}`,
        ),
      ).rejects.toMatchObject({ code: "23514", constraint });
    await expect(
      migrator.query("insert into paused(name) values('shop')"),
    ).rejects.toMatchObject({ code: "23502" });
    await migrator.query(
      "insert into paused(name,paused_by) values('shop','x')",
    );
    // One name is paused once, whatever kind it is.
    await expect(
      migrator.query("insert into paused(name,paused_by) values('shop','y')"),
    ).rejects.toMatchObject({ code: "23505" });
  });

  it("is written by nobody who reads it, and its function takes nothing unsaid", async () => {
    for (const role of ["api_rw", "jobs_rw"] as const) {
      const reader = new pg.Client({ connectionString: roleUrl(role) });
      await reader.connect();
      try {
        await reader.query("select name from paused");
        for (const statement of [
          "insert into paused(name,paused_by) values('shop','x')",
          "update paused set paused_by='x'",
          "delete from paused",
          "truncate paused",
        ])
          await expect(reader.query(statement)).rejects.toMatchObject({
            code: "42501",
          });
      } finally {
        await reader.end();
      }
    }
    for (const [kind, name, hold, code] of [
      ["team", "purchasing", true, "23514"],
      [null, "purchasing", true, "23514"],
      ["app", "purchasing", null, "23514"],
      ["app", "Not a name", true, "23514"],
      ["app", null, true, "23502"],
    ] as const)
      await expect(
        pool.query("select access_pause($1,$2,'web',null,$3,$4,$5,$6)", [
          admin.id,
          admin.session,
          randomUUID(),
          kind,
          name,
          hold,
        ]),
      ).rejects.toMatchObject({ code });
    await expect(
      pool.query("select access_pause($1,$2,'web',null,$3,'app','shop',true)", [
        admin.id,
        "no-session",
        randomUUID(),
      ]),
    ).rejects.toMatchObject({ code: "42501" });
    expect(await held()).toEqual([]);
  });
});
