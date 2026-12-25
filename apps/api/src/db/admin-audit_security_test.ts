import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createCliDatabase } from "../../test/database.js";

// These role checks catch API bugs that pass a non-admin's session. A compromised
// api_rw can insert sessions for any person; the database has no provider proof
// to distinguish them from real sign-ins. Session creation behind access_owner
// with provider proof is an open decision that Phase 8 does not implement.
let isolated: Awaited<ReturnType<typeof createCliDatabase>>;
let owner: pg.Pool;
let api: pg.Pool;
const claims: string[] = [];
beforeAll(async () => {
  isolated = await createCliDatabase();
  owner = new pg.Pool({ connectionString: isolated.url("migrator") });
  api = new pg.Pool({ connectionString: isolated.url("api_rw") });
  await owner.query(`insert into "user"(id,name,email,provider,email_verified_at_sign_in) values
    ('admin','Admin','admin@example.com','dev',true),
    ('member','Member','member@example.com','dev',true),
    ('unassigned','Unassigned','unassigned@example.com','dev',true)`);
  await owner.query(`insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at) values
    ('admin@example.com','dev','{admin}','test','admin',now()),('member@example.com','dev','{viewer}','test','member',now())`);
  await owner.query(`insert into session(id,user_id,token,expires_at,updated_at) values
    ('admin','admin','admin',now()+interval '1 hour',now()),
    ('member','member','member',now()+interval '1 hour',now())`);
  claims.push(
    ...(
      await owner.query<{ id: string }>(
        "select access_local_claim('local@example.com','dev','operator','bootstrap') as id",
      )
    ).rows.map((row) => row.id),
  );
  await owner.query("update access_state set initialized=true");
  claims.push(
    ...(
      await owner.query<{ id: string }>(
        "select access_local_claim('recovery@example.com','dev','operator','recover') as id",
      )
    ).rows.map((row) => row.id),
  );
});
afterAll(async () => {
  await Promise.all([owner.end(), api.end()]);
  await isolated.close();
});
async function target(person = "member") {
  const id = randomUUID();
  await api.query(
    "insert into session(id,user_id,token,expires_at,updated_at) values($1,$2,$1,now()+interval '10 minutes',now())",
    [id, person],
  );
  return id;
}
it("refuses api_rw inserting or updating admin attribution on a session", async () => {
  await expect(
    api.query(
      "insert into session(id,user_id,token,expires_at,updated_at,impersonated_by) values('forged','member','forged',now()+interval '10 minutes',now(),'admin')",
    ),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    api.query("update session set impersonated_by='admin' where id='member'"),
  ).rejects.toMatchObject({ code: "42501" });
});
it.each([
  "update session set created_at=created_at+interval '1 hour' where id=$1",
  "update session set user_id='admin' where id=$1",
  "update session set id=id||'_changed' where id=$1",
  "update session set token=token||'_changed' where id=$1",
])(
  "refuses api_rw changing session identity or creation time: %s",
  async (statement) => {
    await expect(api.query(statement, [await target()])).rejects.toMatchObject({
      code: "42501",
    });
  },
);
it.each([
  ["member", "member"],
  ["admin", "admin"],
  ["admin", "unassigned"],
])("refuses invalid impersonation roles: %s to %s", async (actor, person) => {
  await expect(
    api.query("select impersonation_start($1,$2,$3)", [
      actor,
      await target(person),
      randomUUID(),
    ]),
  ).rejects.toMatchObject({ code: "42501" });
});
it("sets attribution itself after checking roles", async () => {
  const session = await target();
  await api.query("select impersonation_start('admin',$1,$2)", [
    session,
    randomUUID(),
  ]);
  expect(
    (
      await owner.query("select impersonated_by from session where id=$1", [
        session,
      ])
    ).rows,
  ).toEqual([{ impersonated_by: "admin" }]);
});
it("admits only the API's read audit actions in a stored context", async () => {
  const session = await target();
  await owner.query("update session set impersonated_by='admin' where id=$1", [
    session,
  ]);
  await owner.query(
    "insert into access_impersonation(actor_person_id,target_person_id,actor_session_id,target_session_id,expires_at) values('admin','member','admin',$1,now()+interval '10 minutes')",
    [session],
  );
  const request = randomUUID();
  await api.query("select impersonation_record($1,$2,$3)", [
    session,
    request,
    {
      action: "query",
      resource_kind: "dataset",
      resource_id: "sales",
      decision: "allow",
      status: "ok",
    },
  ]);
  expect(
    (
      await owner.query(
        "select actor_person_id, after from audit_event where request_id=$1",
        [request],
      )
    ).rows,
  ).toEqual([{ actor_person_id: "admin", after: null }]);
  // An impersonated query keeps which policy tags it saw masked, as every query does.
  const masked = randomUUID();
  await api.query("select impersonation_record($1,$2,$3)", [
    session,
    masked,
    {
      action: "query",
      resource_kind: "dataset",
      resource_id: "sales",
      decision: "allow",
      status: "ok",
      masking: { unmasked: [], masked: ["pii"] },
    },
  ]);
  expect(
    (
      await owner.query("select after from audit_event where request_id=$1", [
        masked,
      ])
    ).rows,
  ).toEqual([{ after: { unmasked: [], masked: ["pii"] } }]);
  for (const action of [
    "forged_success",
    "sign_in",
    "access_create",
    "impersonation_start",
    null,
  ])
    await expect(
      api.query("select impersonation_record($1,$2,$3)", [
        session,
        randomUUID(),
        {
          action,
          resource_kind: "dataset",
          resource_id: "sales",
          decision: "allow",
        },
      ]),
    ).rejects.toMatchObject({ code: "42501" });
});
it("refuses access changes by a live non-admin", async () => {
  await expect(
    api.query("select access_apply('member','member','web',null,$1,$2)", [
      randomUUID(),
      {
        kind: "create",
        email: "new@example.com",
        provider: "dev",
        roles: ["viewer"],
        attributes: {},
      },
    ]),
  ).rejects.toMatchObject({ code: "42501" });
});
it.each(["update", "revoke"])(
  "hides local and recovery claims from access %s",
  async (kind) => {
    for (const targetId of [...claims, randomUUID()]) {
      const revision =
        (
          await owner.query<{ revision: string }>(
            "select revision::text from access_assignment where id=$1",
            [targetId],
          )
        ).rows[0]?.revision ?? "1";
      await expect(
        api.query("select access_apply('admin','admin','web',null,$1,$2)", [
          randomUUID(),
          { kind, id: targetId, revision, roles: ["admin"], attributes: {} },
        ]),
      ).rejects.toMatchObject({ code: "P0002" });
    }
  },
);
it.each([null, "missing", "member"])(
  "refuses access read attribution without the actor's live session: %s",
  async (session) => {
    await expect(
      api.query("select access_read('admin',$1,'web',null,$2,'people')", [
        session,
        randomUUID(),
      ]),
    ).rejects.toMatchObject({ code: "42501" });
  },
);
it("caps ordinary sessions at 24 hours", async () => {
  await expect(
    api.query(
      "insert into session(id,user_id,token,expires_at,updated_at) values('long','member','long',now()+interval '25 hours',now())",
    ),
  ).rejects.toMatchObject({ constraint: "session_lifetime_check" });
});
it("caps impersonation sessions at 15 minutes", async () => {
  const session = await target();
  await owner.query("update session set impersonated_by='admin' where id=$1", [
    session,
  ]);
  await expect(
    api.query(
      "update session set expires_at=created_at+interval '16 minutes' where id=$1",
      [session],
    ),
  ).rejects.toMatchObject({
    constraint: "session_impersonation_lifetime_check",
  });
});
it.each([
  [true, null],
  [false, "reason"],
  [true, ""],
])(
  "requires a suspension reason exactly when banned: %s, %s",
  async (banned, reason) => {
    await expect(
      owner.query(
        "update \"user\" set banned=$1,ban_reason=$2 where id='member'",
        [banned, reason],
      ),
    ).rejects.toMatchObject({ constraint: "user_ban_reason_check" });
  },
);
it("refuses a preview digest that does not describe its PNG", async () => {
  const run = await owner.query<{ id: string }>(
    "insert into run(job,trigger,git_sha,status) values('preview','manual','test','running') returning id",
  );
  await expect(
    owner.query(
      "insert into report_preview(report_path,role,theme,png,sha256,rendered_at,run_id) values('test.html','viewer','light',decode('89504e470d0a1a0a','hex'),repeat('0',64),now(),$1)",
      [run.rows[0]?.id],
    ),
  ).rejects.toMatchObject({ constraint: "report_preview_digest_check" });
});
it("places pg_temp last on every access_owner function", async () => {
  // These two name every table with its schema, so their path leaves public out.
  const functions = await owner.query<{
    without_public: boolean;
    proconfig: string[];
  }>(
    `select oid = any(array[
              'public.warehouse_resource_apply(text,text,text,text,uuid,text,bigint,jsonb)',
              'public.ask_in_search_limit_apply(text,text,text,text,uuid,jsonb)'
            ]::regprocedure[]) as without_public,
            proconfig from pg_proc where proowner='access_owner'::regrole
            and pronamespace='public'::regnamespace`,
  );
  expect(functions.rows.filter((fn) => fn.without_public)).toHaveLength(2);
  for (const { proconfig, without_public } of functions.rows)
    expect(proconfig).toContain(
      without_public
        ? "search_path=pg_catalog, pg_temp"
        : "search_path=pg_catalog, public, pg_temp",
    );
});
