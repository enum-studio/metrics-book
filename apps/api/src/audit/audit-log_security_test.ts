import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, expect, it } from "vitest";
import { createCliDatabase, roleUrl } from "../../test/database.js";
import { sha256 } from "../services/audit-name.js";
import { createAuditLog } from "./audit-log.js";

const writer = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const reader = new pg.Pool({ connectionString: roleUrl("migrator") });
const accessPool = new pg.Pool({ connectionString: roleUrl("api_rw") });
const audit = createAuditLog(writer, accessPool);
const requests: string[] = [];
const people: string[] = [];
afterAll(async () => {
  await reader.query(
    "delete from audit_event where request_id = any($1::uuid[])",
    [requests],
  );
  await reader.query('delete from "user" where id=any($1::text[])', [people]);
  await Promise.all([writer.end(), reader.end()]);
});

it.each(["token", "path", "url", "wrapped"])(
  "digests repeated CSV credentials in every audit string and metrics array (%s)",
  async (form) => {
    const token = `mb_dl_${randomUUID().replaceAll("-", "")}`;
    const value =
      form === "token"
        ? token
        : form === "path"
          ? `/api/v1/downloads/${token}.csv`
          : form === "url"
            ? `https://metrics.example/api/v1/downloads/${token}.csv`
            : `before ${token} after`;
    const requestId = randomUUID();
    requests.push(requestId);
    await audit.record({
      principal: {
        kind: "person",
        id: value,
        via: "mcp",
        roles: [],
        attributes: {},
        client_id: value,
        sid: value,
      },
      requestId,
      action: value,
      resource: { kind: value, id: value },
      decision: "deny",
      reason: value,
      dataset: value,
      metrics: ["ordinary_metric", value],
      aqlHash: value,
      sqlHash: value,
      rows: 7,
      bytes: 123,
      durationMs: 9,
      status: value,
      error: value,
    });
    const stored = await reader.query<{
      leaked: boolean;
      strings: string[];
      metrics: string[];
      rows: number;
      bytes: string;
      duration_ms: number;
    }>(
      "select row_to_json(audit_event)::text like $2 as leaked, array[principal_id,client_id,session_id,action,resource_kind,resource_id,reason,dataset,aql_hash,sql_hash,status,error] as strings, metrics,rows,bytes,duration_ms from audit_event where request_id=$1",
      [requestId, "%" + token + "%"],
    );
    expect(stored.rows[0]?.leaked).toBe(false);
    expect(stored.rows[0]?.strings).toEqual(
      Array.from({ length: 12 }, () => sha256(value)),
    );
    expect(stored.rows[0]?.metrics).toEqual(["ordinary_metric", sha256(value)]);
    expect(stored.rows[0]).toMatchObject({
      rows: 7,
      bytes: "123",
      duration_ms: 9,
    });
  },
);

afterAll(() => accessPool.end());

it("keeps preview decisions on the recipient and records the admin separately without changing concurrent audits", async () => {
  const recipient = {
    kind: "person" as const,
    id: "recipient",
    roles: ["viewer"],
    attributes: {},
    via: "alert_check" as const,
    client_id: randomUUID(),
  };
  const adminId = randomUUID();
  await reader.query(
    'insert into "user"(id,name,email,provider) values($1,$3,$2,$4)',
    [adminId, `preview-${adminId}@example.com`, "Preview admin", "dev"],
  );
  people.push(adminId);
  const admin = {
    ...recipient,
    id: adminId,
    roles: ["admin"],
    via: "alert_test" as const,
  };
  const preview = randomUUID();
  const ordinary = randomUUID();
  requests.push(preview, ordinary);
  const event = {
    principal: recipient,
    action: "query",
    resource: { kind: "dataset", id: "sales" },
    decision: "allow" as const,
  };
  await Promise.all([
    audit.record({
      ...event,
      principal: {
        ...recipient,
        via: "alert_test",
        alert_test: { actor: admin, request_id: preview },
      },
      requestId: randomUUID(),
    }),
    audit.record({ ...event, requestId: ordinary }),
  ]);
  const rows = await reader.query(
    "select request_id,principal_id,via,roles,actor_person_id,preview_actor_id from audit_event where request_id=any($1::uuid[]) order by via",
    [[preview, ordinary]],
  );
  expect(rows.rows).toEqual([
    {
      request_id: ordinary,
      principal_id: "recipient",
      via: "alert_check",
      roles: ["viewer"],
      actor_person_id: null,
      preview_actor_id: null,
    },
    {
      request_id: preview,
      principal_id: "recipient",
      via: "alert_test",
      roles: ["viewer"],
      actor_person_id: null,
      preview_actor_id: adminId,
    },
  ]);
});

it("requires a real preview actor exactly on alert test audit rows", async () => {
  const actor = randomUUID();
  await reader.query(
    'insert into "user"(id,name,email,provider) values($1,$2,$3,$4)',
    [actor, "Preview admin", `preview-${actor}@example.com`, "dev"],
  );
  people.push(actor);
  for (const [via, actorId] of [
    ["alert_test", null],
    ["api", actor],
  ]) {
    await expect(
      writer.query(
        "insert into audit_event(principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,preview_actor_id) values('person','recipient',$1,$2,'query','dataset','sales','allow',$3)",
        [via, randomUUID(), actorId],
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "audit_event_preview_actor_check",
    });
  }
  await expect(
    writer.query(
      "insert into audit_event(principal_kind,principal_id,via,request_id,action,resource_kind,resource_id,decision,preview_actor_id) values('person','recipient','alert_test',$1,'query','dataset','sales','allow',$2)",
      [randomUUID(), randomUUID()],
    ),
  ).rejects.toMatchObject({
    code: "23503",
    constraint: "audit_event_preview_actor_id_user_id_fk",
  });
});

it("keeps the unmasked and masked policy tags of a data request, and nothing when none is given", async () => {
  const plain = randomUUID();
  const tagged = randomUUID();
  requests.push(plain, tagged);
  const base = {
    principal: {
      kind: "person" as const,
      id: "masking-audit",
      via: "api" as const,
      roles: ["viewer"],
      attributes: {},
      client_id: null,
    },
    action: "query",
    resource: { kind: "dataset", id: "orders" },
    decision: "allow" as const,
  };
  await audit.record({ ...base, requestId: plain });
  await audit.record({
    ...base,
    requestId: tagged,
    masking: { unmasked: ["pii"], masked: ["health", "salary"] },
  });
  const { rows } = await reader.query<{ request_id: string; after: unknown }>(
    "select request_id, after from audit_event where request_id = any($1::uuid[])",
    [[plain, tagged]],
  );
  const byRequest = new Map(rows.map((row) => [row.request_id, row.after]));
  expect(byRequest.get(plain)).toBeNull();
  expect(byRequest.get(tagged)).toEqual({
    unmasked: ["pii"],
    masked: ["health", "salary"],
  });
});

it("keeps the policy tags of an impersonated data request in its impersonation row", async () => {
  const isolated = await createCliDatabase();
  const owner = new pg.Pool({ connectionString: isolated.url("migrator") });
  const api = new pg.Pool({ connectionString: isolated.url("api_rw") });
  const auditWriter = new pg.Pool({
    connectionString: isolated.url("audit_writer"),
  });
  try {
    await owner.query(`insert into "user"(id,name,email,provider,email_verified_at_sign_in) values
      ('admin','Admin','admin@example.com','dev',true),
      ('member','Member','member@example.com','dev',true)`);
    await owner.query(`insert into access_assignment(email,provider,roles,created_by,accepted_user_id,accepted_at) values
      ('admin@example.com','dev','{admin}','test','admin',now()),
      ('member@example.com','dev','{viewer}','test','member',now())`);
    await owner.query(`insert into session(id,user_id,token,expires_at,updated_at) values
      ('admin','admin','admin',now()+interval '1 hour',now()),
      ('member','member','member',now()+interval '10 minutes',now())`);
    const context = (
      await api.query<{ id: string }>(
        "select impersonation_start('admin','member',$1) as id",
        [randomUUID()],
      )
    ).rows[0]?.id;
    expect(context).toBeTruthy();
    const log = createAuditLog(auditWriter, api);
    const base = {
      principal: {
        kind: "person" as const,
        id: "member",
        via: "browser" as const,
        roles: ["viewer"],
        attributes: {},
        client_id: null,
        connection: { kind: "session" as const, id: "member" },
        impersonation: {
          id: String(context),
          actor_person_id: "admin",
          actor_session_id: "admin",
          expires_at: "2099-01-01T00:00:00.000Z",
        },
      },
      action: "query",
      resource: { kind: "dataset", id: "orders" },
      decision: "allow" as const,
    };
    const plain = randomUUID();
    const tagged = randomUUID();
    await log.record({ ...base, requestId: plain });
    await log.record({
      ...base,
      requestId: tagged,
      masking: { unmasked: [], masked: ["pii", "salary"] },
    });
    const { rows } = await owner.query<{
      request_id: string;
      after: unknown;
      actor_person_id: string;
      impersonation_id: string;
    }>(
      "select request_id, after, actor_person_id, impersonation_id from audit_event where request_id = any($1::uuid[])",
      [[plain, tagged]],
    );
    const byRequest = new Map(rows.map((row) => [row.request_id, row]));
    expect(byRequest.get(plain)).toMatchObject({
      after: null,
      actor_person_id: "admin",
      impersonation_id: context,
    });
    expect(byRequest.get(tagged)).toMatchObject({
      after: { unmasked: [], masked: ["pii", "salary"] },
      actor_person_id: "admin",
      impersonation_id: context,
    });
  } finally {
    await Promise.all([owner.end(), api.end(), auditWriter.end()]);
    await isolated.close();
  }
});
