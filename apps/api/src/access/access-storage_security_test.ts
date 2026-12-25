import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, expect, it } from "vitest";
import { createCliDatabase, roleUrl } from "../../test/database.js";

const owner = new pg.Pool({ connectionString: roleUrl("migrator") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const audit = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const jobs = new pg.Pool({ connectionString: roleUrl("jobs_rw") });
afterAll(() =>
  Promise.all([owner, api, audit, jobs].map((pool) => pool.end())),
);

async function transaction(work: (client: pg.PoolClient) => Promise<void>) {
  const client = await owner.connect();
  try {
    await client.query("begin");
    await work(client);
  } finally {
    await client.query("rollback");
    client.release();
  }
}

async function refused(
  client: pg.PoolClient,
  sql: string,
  values: unknown[] = [],
) {
  await client.query("savepoint refusal");
  try {
    await client.query(sql, values);
    return null;
  } catch (error) {
    return error;
  } finally {
    await client.query("rollback to savepoint refusal");
  }
}

const INSERT = `insert into access_assignment(domain,provider,roles,attributes,created_by)
  values ('example.com','oidc',$1,$2,'operator')`;
const PERSON = `insert into "user"(id,name,email,provider,email_verified_at_sign_in,updated_at)
  values ($1,'Access test',$2,'oidc',true,now())`;

it("enforces role and attribute element shapes without losing empty or prototype keys", async () => {
  await transaction(async (client) => {
    for (const roles of [[], [null], ["Admin"], ["a\nb"], [["admin"]]]) {
      expect(await refused(client, INSERT, [roles, {}])).toMatchObject({
        constraint: "access_assignment_roles_check",
      });
    }
    for (const attributes of [
      [],
      null,
      { region: "DK" },
      { region: [1] },
      { region: [null] },
      { limit: "1000" },
      { limit: [1000] },
      { limit: true },
      { limit: null },
      { limit: { at_most: 1000 } },
      { limit: 2 ** 53 },
      { limit: -(2 ** 53) },
    ]) {
      expect(
        await refused(client, INSERT, [["viewer"], JSON.stringify(attributes)]),
      ).toMatchObject({
        constraint: "access_assignment_attributes_check",
      });
    }
    await client.query(INSERT, [
      ["viewer", "custom_role"],
      '{"__proto__":[],"region":["DK"]}',
    ]);
    expect(
      (
        await client.query(
          "select attributes from access_assignment where domain='example.com'",
        )
      ).rows,
    ).toEqual([
      {
        attributes: Object.fromEntries<string[]>([
          ["__proto__", []],
          ["region", ["DK"]],
        ]),
      },
    ]);
    expect(await refused(client, INSERT, [["viewer"], {}])).toMatchObject({
      code: "23505",
    });
  });
});

it("gives the largest number, the union of lists, and nothing for a name that is both", async () => {
  await transaction(async (client) => {
    const assign = (group: string, attributes: unknown) =>
      client.query(
        `insert into access_assignment(idp_group,provider,roles,attributes,created_by)
          values($1,'oidc',array['viewer'],$2,'operator')`,
        [group, JSON.stringify(attributes)],
      );
    await assign("support", {
      refund_limit: 1000,
      floor: -5,
      share: 0.5,
      markets: ["DK"],
      none: [],
      both: 7,
      both_empty: [],
      largest: 2 ** 53 - 1,
    });
    await assign("leads", {
      refund_limit: 5000,
      floor: -2,
      markets: ["DK", "SE"],
      both: ["DK"],
      both_empty: 3,
    });
    await assign("others", { refund_limit: 9000, both_empty: 9 });
    await client.query("set local role access_owner");
    const held = async (groups: string[]) =>
      (
        await client.query<{ attributes: unknown }>(
          `select access_person('ida@example.com','oidc',true,true,$1,false,false)->'attributes' as attributes`,
          [groups],
        )
      ).rows[0]?.attributes;
    expect(await held(["support", "leads"])).toEqual({
      refund_limit: 5000,
      floor: -2,
      share: 0.5,
      markets: ["DK", "SE"],
      none: [],
      largest: 2 ** 53 - 1,
    });
    expect(await held(["support"])).toMatchObject({
      refund_limit: 1000,
      both: 7,
      both_empty: [],
    });
    expect(await held([])).toEqual({});
  });
});

it("refuses malformed matchers, public domains and invalid invitation lifetimes", async () => {
  await transaction(async (client) => {
    for (const email of [
      "x\u00a0@example.com",
      "x\ufeff@example.com",
      "x\u2028@example.com",
    ]) {
      expect(
        await refused(
          client,
          "insert into access_assignment(email,provider,roles,created_by,state,expires_at) values($1,'oidc','{viewer}','test','pending',now()+interval '1 day')",
          [email],
        ),
      ).toMatchObject({ constraint: "access_assignment_matcher_check" });
    }
    for (const group of [
      "\u00a0finance",
      "finance\ufeff",
      "finance\nadmin",
      "finance\u2028admin",
    ]) {
      expect(
        await refused(
          client,
          "insert into access_assignment(idp_group,provider,roles,created_by) values($1,'oidc','{viewer}','test')",
          [group],
        ),
      ).toMatchObject({ constraint: "access_assignment_matcher_check" });
    }
    for (const domain of [
      "gmail.com",
      "outlook.com",
      "EXAMPLE.COM",
      "a",
      "x\ny.com",
      " example.com",
    ]) {
      expect(
        await refused(
          client,
          "insert into access_assignment(domain,provider,roles,created_by) values($1,'oidc','{viewer}','operator')",
          [domain],
        ),
      ).toMatchObject({ constraint: "access_assignment_matcher_check" });
    }
    for (const sql of [
      "insert into access_assignment(email,domain,provider,roles,created_by) values('x@example.com','example.com','oidc','{viewer}','operator')",
      "insert into access_assignment(email,provider,roles,created_by,state,expires_at) values('x@example.com','oidc','{viewer}','operator','pending',now()+interval '8 days')",
      "insert into access_assignment(domain,provider,roles,created_by,state,expires_at) values('example.com','oidc','{viewer}','operator','pending',now()+interval '1 day')",
      "insert into access_assignment(email,provider,roles,created_by) values('x@example.com','oidc','{viewer}','operator')",
    ])
      expect(await refused(client, sql)).toMatchObject({ code: "23514" });
    await client.query(
      "insert into access_assignment(email,provider,roles,created_by,state,expires_at) values('Alice@Example.com','oidc','{viewer}','operator','pending',now()+interval '1 day')",
    );
    expect(
      await refused(
        client,
        "insert into access_assignment(email,provider,roles,created_by,state,expires_at) values('alice@example.com','oidc','{viewer}','operator','pending',now()+interval '1 day')",
      ),
    ).toMatchObject({ code: "23505" });
  });
});

it("counts only verified active direct admins and guards the final transaction state", async () => {
  await transaction(async (client) => {
    await client.query(PERSON, ["access-anchor", "admin@example.com"]);
    await client.query(
      "insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at) values('admin@example.com','oidc','{admin}','operator','access-anchor',now())",
    );
    await client.query("set constraints all immediate");
    expect(
      (await client.query("select initialized from access_state")).rows,
    ).toEqual([{ initialized: true }]);
    for (const sql of [
      "update access_assignment set state='revoked',revoked_at=now() where email='admin@example.com'",
      "update \"user\" set banned=true,ban_reason='Test suspension' where id='access-anchor'",
      "update \"user\" set email='renamed@example.com' where id='access-anchor'",
      "update \"user\" set provider='other' where id='access-anchor'",
      "update \"user\" set email_verified_at_sign_in=false where id='access-anchor'",
      "update access_state set initialized=false",
    ])
      expect(await refused(client, sql)).toMatchObject({
        constraint: "access_last_admin_check",
      });
    await client.query("set constraints all deferred");
    await client.query(PERSON, ["access-replacement", "next@example.com"]);
    await client.query(
      "update access_assignment set state='revoked',revoked_at=now() where email='admin@example.com'",
    );
    await client.query(
      "insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at) values('next@example.com','oidc','{admin}','operator','access-replacement',now())",
    );
    await client.query("set constraints all immediate");
  });
});

it("keeps runtime roles away from assignment writes, suspension and the function owner", async () => {
  for (const pool of [api, jobs, audit]) {
    for (const sql of [
      "update access_assignment set roles='{admin}'",
      "update access_state set initialized=false",
      'update "user" set banned=false',
      "set role access_owner",
      "select access_local_claim('x@example.com','oidc','operator','recover')",
      "select access_accept_local_claim(gen_random_uuid(),'forged')",
    ])
      await expect(pool.query(sql)).rejects.toMatchObject({ code: "42501" });
  }
  expect(
    (
      await owner.query(
        "select rolcanlogin,rolinherit,rolsuper,rolbypassrls from pg_roles where rolname='access_owner'",
      )
    ).rows,
  ).toEqual([
    {
      rolcanlogin: false,
      rolinherit: false,
      rolsuper: false,
      rolbypassrls: false,
    },
  ]);
  expect(
    (
      await owner.query(
        "select has_table_privilege('access_owner','audit_event','UPDATE') as update,has_schema_privilege('access_owner','public','CREATE') as create",
      )
    ).rows,
  ).toEqual([{ update: false, create: false }]);
});

it("refuses forged reserved audit events and actor context from audit_writer", async () => {
  for (const [action, actor] of [
    ["access_change", null],
    ["impersonation_start", null],
    ["query", "forged"],
  ]) {
    await expect(
      audit.query(
        `insert into audit_event(principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,actor_person_id)
      values('person','forged','cli',$1,$2,'person','target','allow',$3)`,
        [randomUUID(), action, actor],
      ),
    ).rejects.toMatchObject({ code: "42501" });
  }
});

it("audits local claims atomically and never uses recovery to remove an initialized guard", async () => {
  await transaction(async (client) => {
    const result = await client.query<{ id: string }>(
      "select access_local_claim('recovery@example.com','oidc','local operator','bootstrap') as id",
    );
    expect(
      (
        await client.query(
          "select state,claim_kind from access_assignment where id=$1",
          [result.rows[0]?.id],
        )
      ).rows,
    ).toEqual([{ state: "pending", claim_kind: "local" }]);
    expect(
      (
        await client.query(
          "select action from audit_event where resource_id=$1",
          [result.rows[0]?.id],
        )
      ).rows,
    ).toEqual([{ action: "access_bootstrap" }]);
    expect(
      await refused(
        client,
        "select access_local_claim('other@example.com','oidc','operator','')",
      ),
    ).toMatchObject({ code: "23514" });
    expect(
      await refused(
        client,
        "select access_local_claim('second@example.com','oidc','operator','bootstrap')",
      ),
    ).toMatchObject({ constraint: "access_bootstrap_pending_check" });
  });
});

it("rolls back a local claim if its reserved audit row cannot be appended", async () => {
  await transaction(async (client) => {
    await client.query("revoke insert on audit_event from access_owner");
    expect(
      await refused(
        client,
        "select access_local_claim('audit-failure@example.com','oidc','operator','bootstrap')",
      ),
    ).toMatchObject({ code: "42501" });
    expect(
      (
        await client.query(
          "select id from access_assignment where email='audit-failure@example.com'",
        )
      ).rows,
    ).toEqual([]);
  });
});

it("stages recovery beside a live address without weakening uniqueness or the last-admin guard", async () => {
  await transaction(async (client) => {
    await client.query(PERSON, ["recovery-anchor", "anchor@example.com"]);
    await client.query(PERSON, ["recovery-person", "recover@example.com"]);
    await client.query(
      "insert into access_assignment(email,provider,roles,attributes,created_by,accepted_user_id,accepted_at) values('anchor@example.com','oidc','{admin}','{}','test','recovery-anchor',now()),('recover@example.com','oidc','{viewer}','{\"region\":[\"DK\"]}','test','recovery-person',now())",
    );
    const live = (
      await client.query<{ id: string }>(
        "select id from access_assignment where email='recover@example.com'",
      )
    ).rows[0];
    const claim = (
      await client.query<{ id: string }>(
        "select access_local_claim('RECOVER@example.com','oidc','operator','lost provider access') as id",
      )
    ).rows[0];
    expect(claim?.id).toBeDefined();
    expect(
      (
        await client.query(
          "select state,roles from access_assignment where id=$1",
          [live?.id],
        )
      ).rows,
    ).toEqual([{ state: "active", roles: ["viewer"] }]);
    expect(
      await refused(
        client,
        "select access_local_claim('recover@example.com','oidc','operator','second claim')",
      ),
    ).toMatchObject({
      code: "23505",
      constraint: "access_assignment_pending_recovery_key",
    });
    expect(
      await refused(
        client,
        "insert into access_assignment(email,provider,roles,created_by,state,expires_at) values('recover@example.com','oidc','{viewer}','test','pending',now()+interval '1 day')",
      ),
    ).toMatchObject({
      code: "23505",
      constraint: "access_assignment_live_matcher_key",
    });
    // A pending recovery grants nothing and cannot replace the counted anchor.
    await client.query("savepoint anchor_removal");
    await client.query(
      "update access_assignment set state='revoked',revoked_at=now() where email='anchor@example.com'",
    );
    await expect(
      client.query("set constraints all immediate"),
    ).rejects.toMatchObject({ constraint: "access_last_admin_check" });
    await client.query("rollback to savepoint anchor_removal");
    const accepted = await client.query<{ id: string }>(
      "select access_accept_local_claim($1,'recovery-person') as id",
      [claim?.id],
    );
    expect(accepted.rows).toEqual([{ id: live?.id }]);
    expect(
      (
        await client.query(
          "select roles,attributes,revision from access_assignment where id=$1",
          [live?.id],
        )
      ).rows,
    ).toEqual([
      {
        roles: ["admin", "viewer"],
        attributes: { region: ["DK"] },
        revision: "2",
      },
    ]);
    expect(
      (
        await client.query(
          "select state,accepted_user_id,accepted_at is not null as accepted from access_assignment where id=$1",
          [claim?.id],
        )
      ).rows,
    ).toEqual([
      { state: "revoked", accepted_user_id: "recovery-person", accepted: true },
    ]);
    expect(
      (
        await client.query(
          "select initialized,access_has_anchor() as anchor from access_state",
        )
      ).rows,
    ).toEqual([{ initialized: true, anchor: true }]);
  });
});

it("accepts a recovery claim only once when verified acceptance races", async () => {
  const isolated = await createCliDatabase();
  const database = new pg.Pool({
    connectionString: isolated.url("migrator"),
    statement_timeout: 3000,
  });
  try {
    await database.query(PERSON, [
      "concurrent-recovery",
      "concurrent@example.com",
    ]);
    const live = (
      await database.query<{ id: string }>(
        "insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at) values('concurrent@example.com','oidc','{admin,viewer}','test','concurrent-recovery',now()) returning id",
      )
    ).rows[0];
    const claim = (
      await database.query<{ id: string }>(
        "select access_local_claim('concurrent@example.com','oidc','operator','recovery') as id",
      )
    ).rows[0];
    const accepted = await Promise.all([
      database.query<{ id: string }>(
        "select access_accept_local_claim($1,'concurrent-recovery') as id",
        [claim?.id],
      ),
      database.query<{ id: string }>(
        "select access_accept_local_claim($1,'concurrent-recovery') as id",
        [claim?.id],
      ),
    ]);
    expect(accepted.map((result) => result.rows)).toEqual([
      [{ id: live?.id }],
      [{ id: live?.id }],
    ]);
    expect(
      (
        await database.query(
          "select count(*)::int as count from audit_event where action='access_accept' and resource_id=$1",
          [live?.id],
        )
      ).rows,
    ).toEqual([{ count: 1 }]);
    expect(
      (
        await database.query(
          "select revision from access_assignment where id=$1",
          [live?.id],
        )
      ).rows,
    ).toEqual([{ revision: "2" }]);
    await database.query(PERSON, ["replacement-anchor", "other@example.com"]);
    await database.query(
      "insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at) values('other@example.com','oidc','{admin}','test','replacement-anchor',now())",
    );
    await database.query(
      "update access_assignment set state='revoked',revoked_at=now() where id=$1",
      [live?.id],
    );
    await database.query(
      "insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at) values('concurrent@example.com','oidc','{viewer}','test','concurrent-recovery',now())",
    );
    expect(
      (
        await database.query(
          "select access_accept_local_claim($1,'concurrent-recovery') as id",
          [claim?.id],
        )
      ).rows,
    ).toEqual([{ id: null }]);
    expect(
      (
        await database.query(
          "select roles from access_assignment where email='concurrent@example.com' and state='active'",
        )
      ).rows,
    ).toEqual([{ roles: ["viewer"] }]);
  } finally {
    await database.end();
    await isolated.close();
  }
});

it("refuses staging a recovery claim outside the local function", async () => {
  await transaction(async (client) => {
    expect(
      await refused(
        client,
        "insert into access_assignment(email,provider,roles,created_by,state,claim_kind,expires_at) values('forged-recovery@example.com','oidc','{admin}','test','pending','recovery',now()+interval '1 day')",
      ),
    ).toMatchObject({ code: "42501" });
  });
});

it("does not revive expired ordinary invite privileges during recovery", async () => {
  await transaction(async (client) => {
    await client.query(PERSON, ["expiry-anchor", "anchor@example.com"]);
    await client.query(PERSON, ["expired-recovery", "expired@example.com"]);
    await client.query(
      "insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at) values('anchor@example.com','oidc','{admin}','test','expiry-anchor',now())",
    );
    await client.query(
      "insert into access_assignment(email,provider,roles,attributes,created_by,state,created_at,expires_at) values('expired@example.com','oidc','{editor}','{\"region\":[\"secret\"]}','test','pending',now()-interval '2 days',now()-interval '1 day')",
    );
    const claim = (
      await client.query<{ id: string }>(
        "select access_local_claim('expired@example.com','oidc','operator','recover') as id",
      )
    ).rows[0];
    await client.query(
      "select access_accept_local_claim($1,'expired-recovery')",
      [claim?.id],
    );
    expect(
      (
        await client.query(
          "select roles,attributes from access_assignment where email='expired@example.com' and state='active'",
        )
      ).rows,
    ).toEqual([{ roles: ["admin"], attributes: {} }]);
  });
});

it("rolls back recovery acceptance and unsuspension when its audit fails", async () => {
  await transaction(async (client) => {
    await client.query(PERSON, ["suspension-anchor", "anchor@example.com"]);
    await client.query(PERSON, ["suspended-recovery", "suspended@example.com"]);
    await client.query(
      "insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at) values('anchor@example.com','oidc','{admin}','test','suspension-anchor',now()),('suspended@example.com','oidc','{viewer}','test','suspended-recovery',now())",
    );
    await client.query(
      "update \"user\" set banned=true,ban_reason='operator suspension' where id='suspended-recovery'",
    );
    const claim = (
      await client.query<{ id: string }>(
        "select access_local_claim('suspended@example.com','oidc','operator','authorized recovery') as id",
      )
    ).rows[0];
    expect(
      await refused(
        client,
        "update access_assignment set claim_kind='ordinary' where id=$1",
        [claim?.id],
      ),
    ).toMatchObject({ code: "42501" });
    await client.query("revoke insert on audit_event from access_owner");
    expect(
      await refused(
        client,
        "select access_accept_local_claim($1,'suspended-recovery')",
        [claim?.id],
      ),
    ).toMatchObject({ code: "42501" });
    expect(
      (
        await client.query(
          "select banned from \"user\" where id='suspended-recovery'",
        )
      ).rows,
    ).toEqual([{ banned: true }]);
    expect(
      (
        await client.query("select state from access_assignment where id=$1", [
          claim?.id,
        ])
      ).rows,
    ).toEqual([{ state: "pending" }]);
    await client.query("grant insert on audit_event to access_owner");
    await client.query(
      "select access_accept_local_claim($1,'suspended-recovery')",
      [claim?.id],
    );
    expect(
      (
        await client.query(
          "select banned,ban_reason from \"user\" where id='suspended-recovery'",
        )
      ).rows,
    ).toEqual([{ banned: false, ban_reason: null }]);
    expect(
      (
        await client.query(
          "select \"before\"->'banned' as before,\"after\"->'banned' as after from audit_event where action='access_accept' and principal_id='suspended-recovery'",
        )
      ).rows,
    ).toEqual([{ before: true, after: false }]);
  });
});

it("refuses incomplete impersonation ends and lifetimes above fifteen minutes", async () => {
  await transaction(async (client) => {
    await client.query(PERSON, ["imp-actor", "actor@example.com"]);
    await client.query(PERSON, ["imp-target", "target@example.com"]);
    await client.query(
      "insert into session(id,user_id,token,updated_at,expires_at) values('imp-actor-session','imp-actor','test-actor',now(),now()+interval '1 day'),('imp-target-session','imp-target','test-target',now(),now()+interval '1 day')",
    );
    for (const [expiry, endedAt, reason] of [
      [901, null, null],
      [900, null, "return"],
      [900, new Date(), null],
    ]) {
      expect(
        await refused(
          client,
          `insert into access_impersonation(actor_person_id,target_person_id,actor_session_id,target_session_id,expires_at,ended_at,end_reason)
        values('imp-actor','imp-target','imp-actor-session','imp-target-session',now()+$1*interval '1 second',$2,$3)`,
          [expiry, endedAt, reason],
        ),
      ).toMatchObject({ constraint: "access_impersonation_context_check" });
    }
  });
});

it("keeps the last admin when concurrent repeatable-read snapshots suspend different people", async () => {
  const isolated = await createCliDatabase();
  const database = new pg.Pool({
    connectionString: isolated.url("migrator"),
    statement_timeout: 3000,
  });
  const clients = await Promise.all([database.connect(), database.connect()]);
  try {
    await database.query(PERSON, ["rr-one", "one@example.com"]);
    await database.query(PERSON, ["rr-two", "two@example.com"]);
    await database.query(
      "insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at) values('one@example.com','oidc','{admin}','test','rr-one',now()),('two@example.com','oidc','{admin}','test','rr-two',now())",
    );
    for (const client of clients) {
      await client.query("begin isolation level repeatable read");
      await client.query('select id from "user"');
    }
    const results = await Promise.allSettled(
      clients.map(async (client, index) => {
        try {
          await client.query(
            `update "user" set banned=true,ban_reason='Test suspension' where id=$1`,
            [index === 0 ? "rr-one" : "rr-two"],
          );
          await client.query("commit");
        } finally {
          await client.query("rollback");
        }
      }),
    );
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    const failure = results.find((result) => result.status === "rejected");
    expect(
      failure?.status === "rejected" ? failure.reason : null,
    ).toMatchObject({ code: "40001" });
    expect(
      (await database.query("select access_has_anchor() as present")).rows,
    ).toEqual([{ present: true }]);
  } finally {
    clients.forEach((client) => {
      client.release();
    });
    await database.end();
    await isolated.close();
  }
});

it("takes the singleton before a provider-proof UPDATE can acquire tuple locks", async () => {
  const blocker = await owner.connect();
  const writer = await api.connect();
  const id = randomUUID();
  try {
    await owner.query(PERSON, [id, `${id}@example.com`]);
    const backend = (
      await writer.query<{ pid: number }>("select pg_backend_pid() as pid")
    ).rows[0];
    if (!backend) throw new Error("Missing writer backend");
    await blocker.query("begin");
    await blocker.query("select lock_access_state()");
    await writer.query("set statement_timeout='2s'");
    const update = writer.query(
      'update "user" set email_verified_at_sign_in=false where id=$1',
      [id],
    );
    let waiting = 0;
    for (let attempt = 0; attempt < 100 && waiting === 0; attempt++) {
      waiting =
        (
          await blocker.query<{ count: number }>(
            "select count(*)::int as count from pg_locks where pid=$1 and not granted",
            [backend.pid],
          )
        ).rows[0]?.count ?? 0;
    }
    expect(waiting).toBe(1);
    await blocker.query('select id from "user" where id=$1 for update nowait', [
      id,
    ]);
    await blocker.query("commit");
    await update;
  } finally {
    await blocker.query("rollback");
    await owner.query('delete from "user" where id=$1', [id]);
    blocker.release();
    writer.release();
  }
});

it("serializes concurrent removals of different admins and refuses the second commit", async () => {
  const isolated = await createCliDatabase();
  const database = new pg.Pool({
    connectionString: isolated.url("migrator"),
    statement_timeout: 3000,
  });
  try {
    await database.query(PERSON, ["anchor-one", "one@example.com"]);
    await database.query(PERSON, ["anchor-two", "two@example.com"]);
    await database.query(
      "insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at) values('one@example.com','oidc','{admin}','test','anchor-one',now()),('two@example.com','oidc','{admin}','test','anchor-two',now())",
    );
    const results = await Promise.allSettled([
      database.query(
        "update access_assignment set state='revoked',revoked_at=now() where email='one@example.com'",
      ),
      database.query(
        "update \"user\" set banned=true,ban_reason='Test suspension' where id='anchor-two'",
      ),
    ]);
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(
      rejected?.status === "rejected" ? rejected.reason : null,
    ).toMatchObject({ constraint: "access_last_admin_check" });
    expect(
      (await database.query("select access_has_anchor() as present")).rows,
    ).toEqual([{ present: true }]);
    expect(
      (await database.query("select initialized from access_state")).rows,
    ).toEqual([{ initialized: true }]);
  } finally {
    await database.end();
    await isolated.close();
  }
});

it("keeps the translate inlined in access_person the same as access_fold's", async () => {
  const { rows } = await owner.query<{ name: string; src: string }>(
    `select proname as name, prosrc as src from pg_proc
     where pronamespace='public'::regnamespace and proname in ('access_fold','access_person')`,
  );
  const source = (name: string) =>
    rows.filter((row) => row.name === name).map((row) => row.src);
  const fold = source("access_fold");
  expect(fold).toHaveLength(1);
  const call = /translate\(\s*value,\s*('[^']*')\s*,\s*('[^']*')\s*\)/.exec(
    fold[0] ?? "",
  );
  const from = call?.[1] ?? "";
  const to = call?.[2] ?? "";
  expect(to).toBe("'abcdefghijklmnopqrstuvwxyz'");
  expect(from).toBe("'ABCDEFGHIJKLMNOPQRSTUVWXYZ'");
  const person = source("access_person").find((src) =>
    src.includes("access_assignment"),
  );
  expect(person).toBeDefined();
  for (const operand of ["a.email", "address"]) {
    expect(person).toContain(`pg_catalog.translate(${operand},${from},${to})`);
  }
});
