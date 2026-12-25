import { withheld } from "../../test/assistant-ceiling.js";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import { datasetAttributes } from "../../test/project-catalog.js";
import { noLimit } from "../../test/no-limit.js";
import { z } from "zod";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it, onTestFinished } from "vitest";
import {
  BASE,
  body,
  build,
  from,
  migrator,
  pool,
  signIn,
} from "../../test/service-account.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import {
  addRecordWriter,
  publishRecordRowPolicy,
  RECORD_TYPES,
} from "../../test/records.js";
import type { Principal } from "../access/principal.js";
import { logger } from "../../test/log-sink.js";
import { createApp } from "../app.js";
import { createLogger } from "../log.js";
import { createAuthorizer } from "../access/authorize.js";
import type { CatalogAction } from "../access/page-catalog.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import { createAuditLog } from "../audit/audit-log.js";
import { deployRecordTypes } from "../db/migrate.js";
import type { DatasetCatalog } from "../services/query.js";
import { createActionService } from "../services/actions.js";
import { createRecordService } from "../services/records.js";
import { createRecordStore } from "../services/record-store.js";

const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const authorizer = createAuthorizer(cerbosUrl());
const noteFields = RECORD_TYPES[0]?.fields;
if (noteFields === undefined)
  throw new Error("partner_note fixture is missing");
const action: CatalogAction = {
  name: "add_partner_note",
  label: "Add note",
  entity: "partners.partner",
  target: { records: "partner_note" },
  roles: ["account_manager"],
  fields: noteFields,
};
const actions: CatalogAction[] = [
  action,
  {
    ...action,
    name: "constructor_required",
    fields: [
      ...action.fields,
      { name: "constructor", type: "text", required: true },
    ],
  },
  {
    ...action,
    name: "strict_note",
    fields: action.fields.map((f) => ({ ...f, required: f.name === "kind" })),
  },
  {
    ...action,
    name: "send_task",
    target: { connection: "crm", operation: "create_task" },
  },
  { ...action, name: "receipt", target: { records: "partner_receipt" } },
  {
    ...action,
    name: "short_receipt",
    target: { records: "partner_receipt" },
    fields: [{ name: "text", type: "text", min: 3, max: 20 }],
  },
  {
    ...action,
    name: "narrow_note",
    fields: [
      { name: "text", type: "text", required: true, max: 10 },
      { name: "kind", type: "choice", options: ["call"] },
      { name: "score", type: "number", min: 2, max: 5 },
    ],
  },
  { ...action, name: "annotation", target: { records: "annotation" } },
  {
    ...action,
    name: "missing_type",
    roles: ["admin"],
    target: { records: "missing" },
  },
];
const records = createRecordStore(pool, authorizer, {
  actions,
  record_types: RECORD_TYPES,
});
const built = build([]);
function application(
  audit = createAuditLog(auditPool, pool),
  tags = ["domain:sales"],
  catalog: DatasetCatalog = {
    names: () => ["partners", "sales"],
    attributes: (name) =>
      Promise.resolve(
        ["partners", "sales"].includes(name) ? datasetAttributes(tags) : null,
      ),
  },
  store = records,
  access = authorizer,
  log = logger,
) {
  return createApp({
    pool,
    auth: built.auth,
    logger: log,
    gitSha: "test",
    apiKeys: apiKeyRuntime(pool),
    recordService: createRecordService({
      store,
      authorizer: access,
      catalog,
      recordTypes: RECORD_TYPES,
      pool,
      audit,
    }),
    actionService: createActionService({
      assistants: "run_at_once",
      limiter: noLimit,
      actions,
      connections: [
        {
          name: "crm",
          kind: "http",
          origin: "https://crm.example.test",
          secret_names: ["CONNECTION__CRM__TOKEN"],
          allow: [{ operation: "create_task", method: "POST", path: "/tasks" }],
        },
      ],
      recordTypes: RECORD_TYPES,
      authorizer: access,
      logger: log,
      pool,
      audit,
      records: store,
      catalog,
    }),
  });
}
const app = application();
let writer: string;
const createBody = (text = "called") => ({
  entity_key: randomUUID(),
  fields: { text },
});
/** An action on a connection names its press. */
const pressBody = () => ({ ...createBody(), press_id: randomUUID() });
const post = (
  name: string,
  payload: unknown,
  cookie: string = writer,
  target = app,
  headers = {},
) =>
  from(target, `/api/v1/actions/${name}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: BASE,
      cookie,
      ...headers,
    },
    body: JSON.stringify(payload),
  });
const count = async (key: string) =>
  (
    await migrator.query<{ count: number }>(
      "select count(*)::int as count from record where entity_key=$1",
      [key],
    )
  ).rows[0]?.count;

beforeAll(async () => {
  await deployRecordTypes(roleUrl("migrator"), RECORD_TYPES);
  await migrator.query(
    "insert into catalog_node(id,kind,layer,name,datasets) values ('dimension:partners.partner','dimension','semantic','partner',ARRAY['sales']) on conflict(id) do update set name=excluded.name,datasets=excluded.datasets",
  );
  writer = await signIn(built, ["account_manager", "viewer"]);
});
afterAll(async () => {
  await migrator.query("delete from action_send_grant");
  await migrator.query("delete from action_send");
  await auditPool.end();
});

it("requires a credential", async () => {
  const response = await from(app, "/api/v1/actions/add_partner_note", {
    method: "POST",
    body: "{}",
  });
  expect(response.status).toBe(401);
});
it("answers a hidden action exactly like a missing action, including for admin", async () => {
  for (const roles of [["viewer"], ["admin"]]) {
    const cookie = await signIn(built, roles);
    const hidden = await post(
      "add_partner_note",
      { fields: { unknown: true } },
      cookie,
    );
    const missing = await post("missing", {}, cookie);
    expect(hidden.status).toBe(404);
    expect(await body(hidden)).toEqual(await body(missing));
  }
});
it("answers a question about limits with a NUL alike for a hidden and an absent action", async () => {
  const cookie = await signIn(built, ["viewer"]);
  for (const query of ["metric=%00", "entity_key=a%00", "metric=net_sales"]) {
    const [hidden, absent] = await Promise.all(
      ["annotation", "absent"].map(async (name) => {
        const response = await from(app, `/api/v1/actions/${name}?${query}`, {
          headers: { cookie },
        });
        return [response.status, await body(response)] as const;
      }),
    );
    expect(hidden).toEqual(absent);
    expect(hidden?.[0]).toBe(query.includes("%00") ? 400 : 404);
  }
});
it("requires query on the dataset containing the entity, whose name differs from its model", async () => {
  const payload = createBody();
  const response = await post(
    "add_partner_note",
    payload,
    writer,
    application(undefined, ["domain:finance"]),
  );
  expect(response.status).toBe(404);
  expect(await count(payload.entity_key)).toBe(0);
});
it("refuses cross-site requests and oversized bodies", async () => {
  expect(
    (
      await post("add_partner_note", createBody(), writer, app, {
        "sec-fetch-site": "cross-site",
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await post("add_partner_note", {
        fields: { text: "x".repeat(2 * 1024 * 1024) },
      })
    ).status,
  ).toBe(413);
});
it("holds an action's own limits where they are stricter than the record type's", async () => {
  // Each value fits the record type: text to 200 or 20, any option, 0 to 10.
  const cases = [
    ["short_receipt", { text: "x".repeat(48) }, "records.field_too_long"],
    ["short_receipt", { text: "no" }, "records.field_out_of_range"],
    ["narrow_note", { text: "x".repeat(11) }, "records.field_too_long"],
    ["narrow_note", { text: "ok", kind: "visit" }, "records.choice_unknown"],
    ["narrow_note", { text: "ok", score: 1 }, "records.field_out_of_range"],
    ["narrow_note", { text: "ok", score: 9 }, "records.field_out_of_range"],
  ] as const;
  for (const [name, fields, code] of cases)
    for (const query of ["", "?dry_run=true"]) {
      const entity_key = randomUUID();
      const response = await post(`${name}${query}`, { entity_key, fields });
      expect([name, fields, response.status]).toEqual([name, fields, 400]);
      expect(await body(response)).toMatchObject({ error: code });
      expect(await count(entity_key)).toBe(0);
    }
  // Characters count as the database counts them, not as UTF-16 units.
  const atLimit = await post("short_receipt", {
    entity_key: randomUUID(),
    fields: { text: "🙂".repeat(20) },
  });
  expect(atLimit.status).toBe(200);
});
it("holds the action's limits on a new version, and audits the refusal", async () => {
  const created = await body(
    await post("add_partner_note", createBody("fits")),
  );
  const { id } = created.record as { id: string };
  const refused = await post("narrow_note", {
    record_id: id,
    fields: { text: "x".repeat(11) },
  });
  expect(refused.status).toBe(400);
  const versions = await migrator.query(
    "select version from record_version where record_id=$1",
    [id],
  );
  expect(versions.rows).toHaveLength(1);
  const audit = await migrator.query(
    "select decision,status from audit_event where resource_kind='action' and resource_id='narrow_note' order by id desc limit 1",
  );
  expect(audit.rows).toEqual([
    { decision: "deny", status: "records.field_too_long" },
  ]);
});
it.each([
  {
    rule: 'R.attr.kind == "record_type" && R.attr.name == "partner_note"',
    code: "forbidden",
  },
  {
    rule: 'R.attr.action == "add_partner_note"',
    code: "action_not_found",
  },
])(
  "refuses an assistant's press where the ceiling says $rule",
  async ({ rule, code }) => {
    const lower = startCerbosPolicy({
      "assistant.yaml": withheld(rule, "ask"),
    });
    onTestFinished(() => {
      lower.close();
    });
    const by = createAuthorizer(lower.url);
    const service = createActionService({
      assistants: "run_at_once",
      limiter: noLimit,
      actions,
      connections: [],
      recordTypes: RECORD_TYPES,
      authorizer: by,
      logger,
      pool,
      audit: createAuditLog(auditPool, pool),
      records: createRecordStore(pool, by, {
        actions,
        record_types: RECORD_TYPES,
      }),
      catalog: {
        names: () => ["partners", "sales"],
        attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
      },
    });
    // The database writes a record only for a sign-in that is live.
    await signIn(built, ["account_manager", "viewer"]);
    const { rows } = await migrator.query<{ id: string; user_id: string }>(
      "select id,user_id from session order by created_at desc limit 1",
    );
    const session = rows[0]?.id ?? "";
    const person: Principal = {
      kind: "person",
      id: rows[0]?.user_id ?? "",
      roles: ["account_manager", "viewer"],
      attributes: {},
      via: "browser",
      client_id: null,
      connection: { kind: "session", id: session },
    };
    const assistant: Principal = {
      ...person,
      via: "api",
      client_id: "mb-cli",
      sid: session,
      connection: {
        kind: "oauth",
        id: "mb-cli",
        sessionId: session,
        issuedAt: 0,
        expiresAt: 4_102_444_800,
      },
    };
    const press = (who: Principal) =>
      service.run(who, randomUUID(), "add_partner_note", createBody(), true);
    await expect(press(person)).resolves.toBeDefined();
    await expect(press(assistant)).rejects.toMatchObject({ code });
  },
  120_000,
);

it("creates, versions and hides through one endpoint", async () => {
  const payload = createBody();
  const created = await post("add_partner_note", payload);
  expect(created.status).toBe(200);
  const answer = await body(created);
  const record = answer.record as { id: string; version: number };
  expect(record.version).toBe(1);
  expect(
    await body(
      await post("add_partner_note", {
        record_id: record.id,
        fields: { text: "visited" },
      }),
    ),
  ).toEqual({ status: "done", record: { id: record.id, version: 2 } });
  expect(
    (await post("add_partner_note", { record_id: record.id, hide: true }))
      .status,
  ).toBe(200);
  expect(
    await records.currentByKeys("partner_note", [payload.entity_key]),
  ).toEqual([]);
});
/** What a trend's "Add note" sends: the attach shape of the declared annotation action. */
const noteBody = (day: string, text = "campaign") => ({
  attach_metric: "net_sales",
  attach_from: day,
  fields: { text },
});
const notesOn = async (day: string) =>
  (
    await migrator.query<{ count: number }>(
      "select count(*)::int as count from record where type='annotation' and attach_from=$1",
      [day],
    )
  ).rows[0]?.count;
it("writes a trend note only for a role the annotation action names, and answers anyone else like a missing action", async () => {
  const day = "2031-06-01";
  // The record type takes net_sales of the orders dataset, as a page names it.
  const metricId = `metric:orders.net_sales_${randomUUID()}`;
  await migrator.query(
    "insert into catalog_node (id, kind, layer, name, dataset, datasets) values ($1, 'metric', 'semantic', 'net_sales', 'orders', array['orders'])",
    [metricId],
  );
  onTestFinished(async () => {
    await migrator.query("delete from catalog_node where id = $1", [metricId]);
  });
  const trend = application(undefined, undefined, {
    names: () => ["orders", "partners", "sales"],
    attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
  });
  const send = (name: string, payload: unknown, cookie: string) =>
    post(name, payload, cookie, trend);
  const missing = await body(await send("missing", noteBody(day), writer));
  for (const roles of [["viewer"], ["admin"]]) {
    const cookie = await signIn(built, roles);
    const refused = await send("annotation", noteBody(day), cookie);
    expect(refused.status).toBe(404);
    expect(await body(refused)).toEqual(missing);
  }
  expect(await notesOn(day)).toBe(0);
  const written = await send("annotation", noteBody(day), writer);
  expect(written.status).toBe(200);
  const record = (await body(written)).record as { id: string };
  expect(await notesOn(day)).toBe(1);
  // The page's Edit and Hide send these two shapes; the same roles gate them.
  const other = await signIn(built, ["viewer"]);
  for (const change of [
    { record_id: record.id, hide: true },
    { record_id: record.id, fields: { text: "rewritten" } },
  ])
    expect((await send("annotation", change, other)).status).toBe(404);
  expect(
    (await send("annotation", { record_id: record.id, hide: true }, writer))
      .status,
  ).toBe(200);
});
it("dry-run checks database values and leaves only dry-run audit rows", async () => {
  const payload = createBody();
  const response = await post("add_partner_note?dry_run=true", payload);
  expect(response.status).toBe(200);
  expect(await count(payload.entity_key)).toBe(0);
  const audit = await migrator.query(
    "select action from audit_event where request_id=$1",
    [response.headers.get("x-request-id")],
  );
  expect(audit.rows).toEqual([{ action: "dry_run" }]);
  expect(
    (
      await body(
        await post("add_partner_note?dry_run=true", createBody("x".repeat(21))),
      )
    ).error,
  ).toBe("records.field_too_long");
});
it("refuses another author's edit: own record", async () => {
  const created = await body(await post("add_partner_note", createBody()));
  const other = await signIn(built, ["account_manager", "viewer"]);
  expect(
    await body(
      await post(
        "add_partner_note",
        {
          record_id: (created.record as { id: string }).id,
          fields: { text: "theirs" },
        },
        other,
      ),
    ),
  ).toMatchObject({ error: "records.edit_own", field: "id" });
});
it("fails closed when the action audit cannot be written", async () => {
  const dead = new pg.Pool({ connectionString: roleUrl("api_rw") });
  await dead.end();
  const payload = createBody();
  expect(
    (
      await post(
        "add_partner_note",
        payload,
        writer,
        application(createAuditLog(dead, pool)),
      )
    ).status,
  ).toBe(503);
  expect(await count(payload.entity_key)).toBe(0);
});
it("rolls back the record when its transactional audit fails", async () => {
  await migrator.query(
    "create function reject_action_record_audit() returns trigger language plpgsql as $$ begin if new.resource_kind='record' then raise exception 'audit unavailable'; end if; return new; end $$",
  );
  await migrator.query(
    "create trigger reject_action_record_audit before insert on audit_event for each row execute function reject_action_record_audit()",
  );
  const payload = createBody();
  try {
    expect(
      (await post("add_partner_note", payload)).status,
    ).toBeGreaterThanOrEqual(500);
    expect(await count(payload.entity_key)).toBe(0);
  } finally {
    await migrator.query(
      "drop trigger reject_action_record_audit on audit_event",
    );
    await migrator.query("drop function reject_action_record_audit()");
  }
});
it.each([
  [{ unknown: "x" }, "actions.field_unknown", "unknown"],
  [{}, "actions.field_required", "text"],
  [{ text: 1 }, "records.field_type", "text"],
  [{ text: "x".repeat(21) }, "records.field_too_long", "text"],
  [{ text: "x", score: 11 }, "records.field_out_of_range", "score"],
  [{ text: "x", kind: "vist" }, "records.choice_unknown", "kind"],
  [{ text: "x", owner: "nobody" }, "records.person_unknown", "owner"],
])("surfaces %s with the refusing field", async (fields, code, field) => {
  const response = await post("add_partner_note", {
    entity_key: randomUUID(),
    fields,
  });
  const refusal = await body(response);
  expect(refusal).toMatchObject({ error: code, field });
  expect(refusal.rule).toBeTypeOf("string");
  expect(refusal.suggestion).toBeTypeOf("string");
});
it("checks the action's stricter required fields and audits queued connections", async () => {
  expect(await body(await post("strict_note", createBody()))).toMatchObject({
    error: "actions.field_required",
    field: "kind",
  });
  const response = await post("send_task", pressBody());
  expect(response.status).toBe(202);
  const sent = await body(response);
  const stringValue: unknown = expect.any(String);
  expect(sent).toMatchObject({
    status: "pending",
    send_id: stringValue,
  });
  expect(
    (
      await migrator.query(
        "select s.status,g.audit_id from action_send s join action_send_grant g on g.send_id=s.id where s.id=$1",
        [sent.send_id],
      )
    ).rows,
  ).toEqual([{ status: "pending", audit_id: stringValue }]);
});

it("reauthorizes an action send status against the current dataset and row rules", async () => {
  const response = await post("send_task", pressBody());
  expect(response.status).toBe(202);
  const id = z.string().parse((await body(response)).send_id);
  const status = (
    target: ReturnType<typeof application>,
    send: string,
    cookie = writer,
  ) => from(target, `/api/v1/actions/sends/${send}`, { headers: { cookie } });
  const requested: unknown = expect.stringMatching(/^\d{4}-/);
  expect(await body(await status(app, id))).toEqual({
    send_id: id,
    status: "pending",
    effect: null,
    reason: null,
    advice: null,
    requested_at: requested,
    started_at: null,
    finished_at: null,
  });
  const missing = await body(await status(app, randomUUID()));
  const outsider = await signIn(built, ["account_manager", "viewer"]);
  const otherSend = await status(app, id, outsider);
  expect(otherSend.status).toBe(404);
  expect(await body(otherSend)).toEqual(missing);
  const scoped = application(undefined, undefined, {
    names: () => ["sales"],
    attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
    rowRules: () => [{ field: "sales.region", attribute: "regions" }],
  });
  const datasetRevoked = application(undefined, ["domain:finance"]);
  for (const target of [scoped, datasetRevoked]) {
    const refused = await status(target, id);
    expect(refused.status).toBe(404);
    const refusedBody = await body(refused);
    expect(refusedBody.error).toBe(missing.error);
  }
  onTestFinished(
    await publishRecordRowPolicy(migrator, "sales", "a".repeat(64)),
  );
  const stale = await status(app, id);
  expect(stale.status).toBe(404);
  expect((await body(stale)).error).toBe(missing.error);
});

it("requires an own property for a required field named constructor", async () => {
  const response = await post("constructor_required", createBody());
  expect(await body(response)).toMatchObject({
    error: "actions.field_required",
    field: "constructor",
  });
});
it("audits the store's refused dry run outside its rolled-back transaction", async () => {
  const response = await post(
    "add_partner_note?dry_run=true",
    createBody("x".repeat(21)),
  );
  expect(await body(response)).toMatchObject({
    error: "records.field_too_long",
  });
  const { rows } = await migrator.query(
    "select decision,status,action from audit_event where request_id=$1 order by id",
    [response.headers.get("x-request-id")],
  );
  expect(rows).toEqual([
    { decision: "allow", status: "accepted", action: "dry_run" },
    { decision: "deny", status: "records.field_too_long", action: "dry_run" },
  ]);
});
it("answers a broken catalog like a missing action and audits the refusal", async () => {
  const dead = new pg.Pool({ connectionString: roleUrl("api_rw") });
  await dead.end();
  const target = application(undefined, undefined, {
    names: () => ["partners"],
    attributes: async () => {
      await dead.query("select 1");
      return null;
    },
  });
  const known = await post("add_partner_note", createBody(), writer, target);
  const missing = await post("missing", createBody(), writer, target);
  expect(known.status).toBe(404);
  expect(await body(known)).toEqual(await body(missing));
  const { rows } = await migrator.query(
    "select decision,status from audit_event where request_id=$1",
    [known.headers.get("x-request-id")],
  );
  expect(rows).toEqual([{ decision: "deny", status: "action_not_found" }]);
});

it("keeps the record type's dry-run deny after record_apply rolls back", async () => {
  const deniedStore = createRecordStore(pool, authorizer, {
    actions: [],
    record_types: RECORD_TYPES,
  });
  const target = application(undefined, undefined, undefined, deniedStore);
  const response = await post(
    "add_partner_note?dry_run=true",
    createBody(),
    writer,
    target,
  );
  expect(await body(response)).toMatchObject({ error: "forbidden" });
  const { rows } = await migrator.query(
    "select decision,status,action from audit_event where request_id=$1 order by id",
    [response.headers.get("x-request-id")],
  );
  expect(rows).toEqual([
    { decision: "allow", status: "accepted", action: "dry_run" },
    { decision: "deny", status: "forbidden", action: "dry_run" },
  ]);
});

it("audits a real record value refusal after record_apply rolls back", async () => {
  const payload = createBody("x".repeat(21));
  const response = await post("add_partner_note", payload);
  expect(await body(response)).toMatchObject({
    error: "records.field_too_long",
  });
  const { rows } = await migrator.query(
    "select decision,status,action from audit_event where request_id=$1 order by id",
    [response.headers.get("x-request-id")],
  );
  expect(rows).toEqual([
    { decision: "allow", status: "accepted", action: "run" },
    { decision: "deny", status: "records.field_too_long", action: "run" },
  ]);
  expect(await count(payload.entity_key)).toBe(0);
});
it("answers an unavailable Cerbos like a missing action and audits both denials", async () => {
  const target = application(
    undefined,
    undefined,
    undefined,
    undefined,
    createAuthorizer(new URL("http://127.0.0.1:9")),
  );
  const payload = createBody();
  const known = await post("add_partner_note", payload, writer, target);
  const missing = await post("missing", payload, writer, target);
  expect(known.status).toBe(404);
  expect(missing.status).toBe(404);
  expect(await body(known)).toEqual(await body(missing));
  const { rows } = await migrator.query(
    "select decision,status from audit_event where request_id=any($1::uuid[]) order by id",
    [[known.headers.get("x-request-id"), missing.headers.get("x-request-id")]],
  );
  expect(rows).toEqual([
    { decision: "deny", status: "action_not_found" },
    { decision: "deny", status: "action_not_found" },
  ]);
  expect(await count(payload.entity_key)).toBe(0);
});
it("logs a catalog failure's cause category without request values", async () => {
  const dead = new pg.Pool({ connectionString: roleUrl("api_rw") });
  await dead.end();
  const lines: string[] = [];
  const log = createLogger("error", (line) => lines.push(line));
  const target = application(
    undefined,
    undefined,
    {
      names: () => ["partners"],
      attributes: async () => {
        await dead.query("select 1");
        return null;
      },
    },
    undefined,
    undefined,
    log,
  );
  const response = await post(
    "add_partner_note",
    createBody("private request value"),
    writer,
    target,
  );
  expect(response.status).toBe(404);
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0] ?? "null")).toMatchObject({
    msg: "Action dataset lookup failed",
    error: "Error",
    request_id: response.headers.get("x-request-id"),
  });
  expect(lines.join("\n")).not.toContain("private request value");
});

it.each([false, true])(
  "requires every containing dataset for records and actions (both allowed: %s)",
  async (both) => {
    const seeded = await post("add_partner_note", createBody());
    expect(seeded.status).toBe(200);
    const historyId = z
      .object({ record: z.object({ id: z.uuid() }) })
      .parse(await body(seeded)).record.id;
    await migrator.query("update catalog_node set datasets=$1 where id=$2", [
      ["partners", "sales"],
      "dimension:partners.partner",
    ]);
    const catalog: DatasetCatalog = {
      names: () => ["partners", "sales"],
      attributes: (name) =>
        Promise.resolve(
          datasetAttributes(
            !both && name === "sales" ? ["domain:finance"] : ["domain:sales"],
          ),
        ),
    };
    const datasetsAsked: string[][] = [];
    const access: typeof authorizer = {
      ...authorizer,
      authorize: (person, operation, resources, options) => {
        datasetsAsked.push(
          resources
            .filter((resource) => resource.kind === "dataset")
            .map((resource) => resource.id),
        );
        return authorizer.authorize(person, operation, resources, options);
      },
    };
    const target = application(
      undefined,
      undefined,
      catalog,
      undefined,
      access,
    );
    const payload = createBody();
    try {
      const written = await post("add_partner_note", payload, writer, target);
      expect(written.status).toBe(both ? 200 : 404);
      expect(await count(payload.entity_key)).toBe(both ? 1 : 0);
      const read = await from(
        target,
        `/api/v1/records/partner_note?keys=${payload.entity_key}`,
        { headers: { cookie: writer, origin: BASE } },
      );
      expect(read.status).toBe(both ? 200 : 404);
      const history = await from(
        target,
        `/api/v1/records/partner_note/${historyId}/history`,
        { headers: { cookie: writer, origin: BASE } },
      );
      expect(history.status).toBe(both ? 200 : 404);
      if (both)
        expect(await body(history)).toMatchObject({
          records: [{ id: historyId, version: 1 }],
        });
      if (both)
        expect(await body(read)).toMatchObject({
          records: [{ key: payload.entity_key, fields: payload.fields }],
        });
      expect(datasetsAsked.filter((batch) => batch.length > 0)).toEqual([
        ["partners", "sales"],
        ["partners", "sales"],
        ["partners", "sales"],
      ]);
    } finally {
      await migrator.query("update catalog_node set datasets=$1 where id=$2", [
        ["sales"],
        "dimension:partners.partner",
      ]);
    }
  },
);

it.each(["missing", "model_without_memberships"])(
  "refuses %s beside a dataset with the model's name for reads, history and writes",
  async (state) => {
    const seeded = await post("add_partner_note", createBody());
    expect(seeded.status).toBe(200);
    const historyId = z
      .object({ record: z.object({ id: z.uuid() }) })
      .parse(await body(seeded)).record.id;
    const inserted = await migrator.query<{ id: string }>(
      "insert into catalog_node(id,kind,layer,name) values ($1,'dataset','semantic','partners') on conflict do nothing returning id",
      ["dataset:partners"],
    );
    const createdNodes = inserted.rows.map((row) => row.id);
    const payload = createBody();
    try {
      await migrator.query("delete from catalog_node where id=$1", [
        "dimension:partners.partner",
      ]);
      if (state === "model_without_memberships") {
        await migrator.query(
          "insert into catalog_node(id,kind,layer,name,datasets) values ($1,'dimension','semantic','partner','{}')",
          ["dimension:partners.partner"],
        );
        const model = await migrator.query<{ id: string }>(
          "insert into catalog_node(id,kind,layer,name) values ($1,'model','semantic','partners') on conflict do nothing returning id",
          ["model:partners"],
        );
        createdNodes.push(...model.rows.map((row) => row.id));
        await migrator.query(
          "insert into catalog_edge(child_id,parent_id,level,edge_type) values ($1,$2,'column','contains')",
          ["dimension:partners.partner", "model:partners"],
        );
      }
      const written = await post("add_partner_note", payload);
      const read = await from(
        app,
        `/api/v1/records/partner_note?keys=${payload.entity_key}`,
        { headers: { cookie: writer, origin: BASE } },
      );
      const history = await from(
        app,
        `/api/v1/records/partner_note/${historyId}/history`,
        { headers: { cookie: writer, origin: BASE } },
      );
      expect(written.status).toBe(404);
      expect(read.status).toBe(404);
      expect(history.status).toBe(404);
      expect(await count(payload.entity_key)).toBe(0);
      const { rows } = await migrator.query(
        "select resource_kind,decision,status from audit_event where request_id=any($1::uuid[]) order by resource_kind",
        [
          [
            written.headers.get("x-request-id"),
            read.headers.get("x-request-id"),
            history.headers.get("x-request-id"),
          ],
        ],
      );
      expect(rows).toEqual([
        {
          resource_kind: "action",
          decision: "deny",
          status: "action_not_found",
        },
        {
          resource_kind: "record_read",
          decision: "deny",
          status: "record_type_not_found",
        },
        {
          resource_kind: "record_read",
          decision: "deny",
          status: "record_type_not_found",
        },
      ]);
    } finally {
      await migrator.query("delete from catalog_node where id=$1", [
        "dimension:partners.partner",
      ]);
      await migrator.query(
        "delete from catalog_node where id=any($1::text[])",
        [createdNodes],
      );
      await migrator.query(
        "insert into catalog_node(id,kind,layer,name,datasets) values ($1,'dimension','semantic','partner',$2)",
        ["dimension:partners.partner", ["sales"]],
      );
    }
  },
);

it("refuses a narrow on a masked key before the row rule, so a value inside the rule and one outside it get one answer", async () => {
  const customer = "orders.customer_id";
  const types = RECORD_TYPES.map((type) =>
    type.name === "annotation" && type.attach
      ? {
          ...type,
          attach: { ...type.attach, narrow_by: ["orders.country", customer] },
        }
      : type,
  );
  await deployRecordTypes(roleUrl("migrator"), types);
  onTestFinished(async () => {
    await migrator.query(
      "delete from catalog_node where id = any($1::text[])",
      [[`dimension:${customer}`, "policy_tag:pii", metricId]],
    );
  });
  const metricId = `metric:orders.net_sales_${randomUUID()}`;
  await migrator.query(
    "insert into catalog_node (id, kind, layer, name, dataset, datasets) values ($1, 'metric', 'semantic', 'net_sales', 'orders', array['orders'])",
    [metricId],
  );
  await migrator.query(
    `insert into catalog_node (id, kind, layer, name, attrs, datasets) values
     ($1, 'dimension', 'semantic', 'customer_id', '{"policy_tags":["pii"]}'::jsonb, array['orders'])
     on conflict (id) do update set attrs = excluded.attrs`,
    [`dimension:${customer}`],
  );
  await migrator.query(
    `insert into catalog_node (id, kind, layer, name, description, attrs)
     values ('policy_tag:pii', 'policy_tag', 'semantic', 'pii', 'Identifies a person.',
       jsonb_build_object('name', 'pii', 'description', 'Identifies a person.',
         'applies_when', 'At the source.', 'examples', '["email"]'::jsonb,
         'not_examples', '[]'::jsonb, 'owner', null, 'mask', 'sha256',
         'aggregates', 'count_only'))
     on conflict (id) do update set attrs = excluded.attrs`,
  );
  const digest = "e".repeat(64);
  onTestFinished(await publishRecordRowPolicy(migrator, "orders", digest));
  const scoped = createActionService({
    assistants: "run_at_once",
    limiter: noLimit,
    actions,
    recordTypes: types,
    authorizer,
    logger,
    pool,
    audit: createAuditLog(auditPool, pool),
    records: createRecordStore(pool, authorizer, {
      actions,
      record_types: types,
    }),
    catalog: {
      names: () => ["orders", "partners", "sales"],
      attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
      semanticSourceDigest: digest,
      rowRules: (dataset) =>
        dataset === "orders"
          ? [{ field: customer, attribute: "customers" }]
          : [],
    },
  });
  const person = await addRecordWriter(migrator);
  const principal: Principal = {
    kind: "person",
    id: person.id,
    roles: ["account_manager", "viewer"],
    attributes: { customers: ["customer-4711"] },
    via: "browser",
    client_id: null,
  };
  const attempt = (value: string) =>
    scoped
      .run(
        principal,
        randomUUID(),
        "annotation",
        {
          attach_metric: "net_sales",
          attach_from: "2031-05-10",
          attach_to: "2031-05-12",
          narrow: { [customer]: value },
          fields: { text: "x" },
        },
        true,
      )
      .then(
        () => "answered",
        (error: unknown) =>
          error instanceof Error
            ? JSON.stringify(error, [
                "status",
                "code",
                "field",
                "value",
                "message",
              ])
            : "failed",
      );
  const inside = await attempt("customer-4711");
  const outside = await attempt("customer-0000");
  expect(inside).toContain("masked_field_filter");
  expect(outside).toBe(inside);
});
