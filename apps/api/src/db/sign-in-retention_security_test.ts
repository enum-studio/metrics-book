import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, expect, it } from "vitest";
import { roleUrl } from "../../test/database.js";
import { signIn, auth, app, send } from "../../test/mcp-harness.js";
const migrator = new pg.Pool({ connectionString: roleUrl("migrator") });
const jobs = new pg.Pool({ connectionString: roleUrl("jobs_rw") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const writer = new pg.Pool({ connectionString: roleUrl("audit_writer") });
afterAll(() =>
  Promise.all([migrator.end(), jobs.end(), api.end(), writer.end()]),
);

it("lets only jobs execute sign-in anonymization while direct audit updates stay refused", async () => {
  for (const caller of [api, writer])
    await expect(
      caller.query("select anonymize_refused_sign_ins()"),
    ).rejects.toMatchObject({ code: "42501" });
  await expect(
    jobs.query("update audit_event set principal_id = 'falsified' where false"),
  ).rejects.toMatchObject({ code: "42501" });
  await expect(
    writer.query(
      "update audit_event set principal_id = 'falsified' where false",
    ),
  ).rejects.toMatchObject({ code: "42501" });
  expect(
    (await jobs.query("select anonymize_refused_sign_ins() as changed"))
      .rowCount,
  ).toBe(1);
});

it("anonymizes old refused non-users, keeps existing people and counts, and hides anonymized rows from people", async () => {
  const person = await signIn();
  const admin = await signIn(["admin"]);
  const address = `${randomUUID()}@expired-refusal.example.com`;
  const events = [
    [address, "deny", "sign_in", 91],
    [person.email, "deny", "sign_in", 91],
    [address, "allow", "sign_in", 91],
    [address, "deny", "query", 91],
    [address, "deny", "sign_in", 89],
  ];
  const ids: string[] = [];
  try {
    for (const [email, decision, action, days] of events) {
      const inserted = await migrator.query<{ id: string }>(
        `insert into audit_event (at, principal_kind, principal_id, via, request_id, action, resource_kind, resource_id, decision, status, reason)
        values (now() - make_interval(days => $1), 'person', $2, 'browser', $3, $4, 'person', 'sign_in', $5, 'refused', '{"rules":[],"roles":[]}') returning id::text`,
        [days, email, randomUUID(), action, decision],
      );
      ids.push(String(inserted.rows[0]?.id));
    }
    const before = (
      await api.query<{ count: number }>(
        "select count(*)::int as count from audit_event where id = any($1::bigint[])",
        [ids],
      )
    ).rows;
    await jobs.query("select anonymize_refused_sign_ins()");
    const rows = (
      await api.query<{ id: string; principal_id: string }>(
        "select id::text, principal_id from audit_event where id = any($1::bigint[]) order by id",
        [ids],
      )
    ).rows;
    expect(rows[0]?.principal_id).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(rows.slice(1).map((row) => row.principal_id)).toEqual([
      person.email,
      address,
      address,
      address,
    ]);
    expect(
      (
        await api.query(
          "select count(*)::int as count from audit_event where id = any($1::bigint[])",
          [ids],
        )
      ).rows,
    ).toEqual(before);
    const firstHash = rows[0]?.principal_id;
    await jobs.query("select anonymize_refused_sign_ins()");
    expect(
      (
        await api.query<{ principal_id: string }>(
          "select principal_id from audit_event where id = $1",
          [ids[0]],
        )
      ).rows[0]?.principal_id,
    ).toBe(firstHash);
    const response = await send(
      "/api/v1/admin/people?limit=200",
      { headers: { cookie: admin.cookie } },
      undefined,
      app,
    );
    expect(response.status).toBe(200);
    expect(await response.text()).not.toContain(firstHash);
    expect(
      await auth.api.getSession({
        headers: new Headers({ cookie: person.cookie }),
      }),
    ).not.toBeNull();
  } finally {
    await migrator.query(
      "delete from audit_event where id = any($1::bigint[])",
      [ids],
    );
  }
});

it("replaces repeated addresses independently, preserves service-account events and never rerandomizes", async () => {
  const address = `${randomUUID()}@unlinkable.example.com`;
  const inserted = await migrator.query<{ id: string }>(
    `insert into audit_event (at,principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,status)
 select now()-interval '91 days', kind, $1, 'api', gen_random_uuid(), 'sign_in', 'person', 'sign_in', 'deny', 'refused'
 from unnest(array['person','person','service_account']) as kind returning id::text`,
    [address],
  );
  const ids = inserted.rows.map((row) => row.id);
  const read = async () =>
    (
      await api.query<{ principal_kind: string; principal_id: string }>(
        "select principal_kind,principal_id from audit_event where id=any($1::bigint[]) order by id",
        [ids],
      )
    ).rows;
  try {
    await jobs.query("select anonymize_refused_sign_ins()");
    const rows = await read();
    expect(rows[0]?.principal_id).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(rows[1]?.principal_id).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(rows[0]?.principal_id).not.toBe(rows[1]?.principal_id);
    expect(rows[2]).toEqual({
      principal_kind: "service_account",
      principal_id: address,
    });
    await jobs.query("select anonymize_refused_sign_ins()");
    expect(await read()).toEqual(rows);
    expect(
      (
        await api.query<{ proconfig: string[] }>(
          "select proconfig from pg_proc where oid='anonymize_refused_sign_ins()'::regprocedure",
        )
      ).rows[0]?.proconfig,
    ).toEqual(["search_path=pg_catalog, pg_temp"]);
  } finally {
    await migrator.query("delete from audit_event where id=any($1::bigint[])", [
      ids,
    ]);
  }
});
