import { datasetAttributes } from "../../test/project-catalog.js";
import { noLimit } from "../../test/no-limit.js";
import pg from "pg";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { logger } from "../../test/log-sink.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import {
  addRecordWriter,
  publishRecordRowPolicy,
  RECORD_TYPES,
} from "../../test/records.js";
import { createAuthorizer, type Question } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import type { CatalogAction } from "../access/page-catalog.js";
import { createAuditLog } from "../audit/audit-log.js";
import { deployRecordTypes } from "../db/migrate.js";
import { createRecordService, recordDatasets } from "./records.js";
import type { DatasetCatalog } from "./query.js";
import { createRecordStore } from "./record-store.js";
import { createActionService } from "./actions.js";
import { ServiceError } from "./query.js";

const owner = new pg.Pool({ connectionString: roleUrl("migrator") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const authorizer = createAuthorizer(cerbosUrl());
const fields = RECORD_TYPES[0]?.fields;
if (fields === undefined) throw new Error("partner_note fixture missing");
const actions: CatalogAction[] = [
  "partner_note",
  "partner_receipt",
  "annotation",
  "missing",
].map((type) => ({
  name: type,
  label: type,
  entity: "partners.partner",
  roles: ["admin"],
  target: { records: type },
  fields: [
    ...fields.map((f) => ({ ...f, required: false })),
    { name: "colour", type: "text" },
  ],
}));
/** Writes partner_note with limits narrower than the record type's. */
actions.push({
  name: "short_note",
  label: "Short note",
  entity: "partners.partner",
  roles: ["admin"],
  target: { records: "partner_note" },
  fields: [
    { name: "text", type: "text", required: true, min: 2, max: 5 },
    { name: "kind", type: "choice", options: ["call"] },
    { name: "score", type: "number", min: 2, max: 8 },
    { name: "due", type: "date", required: true },
  ],
});
const store = createRecordStore(api, authorizer, {
  actions,
  record_types: RECORD_TYPES,
});
const service = createActionService({
  assistants: "run_at_once",
  limiter: noLimit,
  logger,
  actions,
  recordTypes: RECORD_TYPES,
  pool: api,
  authorizer,
  records: store,
  audit: createAuditLog(auditPool, api),
  catalog: {
    names: () => ["partners", "sales", "orders"],
    attributes: (name) =>
      Promise.resolve(
        ["partners", "sales", "orders"].includes(name)
          ? datasetAttributes(["domain:sales"])
          : null,
      ),
  },
});
let principal: Principal;
const run = (name: string, fields: Record<string, unknown>) =>
  service.run(
    principal,
    randomUUID(),
    name,
    { entity_key: randomUUID(), fields },
    false,
  );
beforeAll(async () => {
  await deployRecordTypes(roleUrl("migrator"), RECORD_TYPES);
  const writer = await addRecordWriter(owner);
  principal = {
    kind: "person",
    id: writer.id,
    roles: ["admin"],
    attributes: {},
    via: "browser",
    client_id: null,
    connection: { kind: "session", id: writer.session },
  };
  await owner.query(
    "insert into catalog_node(id,kind,layer,name,datasets) values ('dimension:partners.partner','dimension','semantic','partner',ARRAY['partners','sales']) on conflict(id) do update set name=excluded.name,datasets=excluded.datasets",
  );
});
afterAll(async () => {
  await Promise.all([owner.end(), api.end(), auditPool.end()]);
});

it.each([
  [{ text: "x", colour: "red" }, "records.field_unknown", "colour"],
  [{}, "records.field_required", "text"],
  [{ text: 3 }, "records.field_type", "text"],
  [{ text: "x".repeat(21) }, "records.field_too_long", "text"],
  [{ text: "x", score: 11 }, "records.field_out_of_range", "score"],
  [{ text: "x", kind: "vist" }, "records.choice_unknown", "kind"],
  [{ text: "x", owner: "nobody" }, "records.person_unknown", "owner"],
])("preserves the database's %s refusal", async (fields, code, field) => {
  const caught: unknown = await run("partner_note", fields).catch(
    (error: unknown) => error,
  );
  expect(caught).toMatchObject({ code, field });
  if (!(caught instanceof ServiceError))
    throw new Error("expected database refusal", { cause: caught });
  expect(caught.rule).toBeTypeOf("string");
  expect(caught.suggestion).toBeTypeOf("string");
});
const short = { text: "short", due: "2026-01-01" };
it.each([
  [{ text: "sixsix" }, "records.field_too_long", "text", 6],
  [{ text: "x" }, "records.field_out_of_range", "text", 1],
  [{ score: 9 }, "records.field_out_of_range", "score", 9],
  [{ score: 1 }, "records.field_out_of_range", "score", 1],
  [{ kind: "visit" }, "records.choice_unknown", "kind", "visit"],
  [{ due: null }, "actions.field_required", "due", undefined],
])(
  "holds the action's own limits where the record type allows %j",
  async (given, code, field, value) => {
    const key = randomUUID();
    const request = randomUUID();
    await expect(
      service.run(
        principal,
        request,
        "short_note",
        { entity_key: key, fields: { ...short, ...given } },
        false,
      ),
    ).rejects.toMatchObject({
      code,
      field,
      ...(value !== undefined && { value }),
    });
    expect(await store.currentByKeys("partner_note", [key])).toEqual([]);
    const { rows } = await owner.query(
      "select decision,status from audit_event where request_id=$1",
      [request],
    );
    expect(rows).toEqual([{ decision: "deny", status: code }]);
  },
);

it("takes a value at the action's limits and holds them on a new version", async () => {
  // Five characters as Postgres counts them, ten UTF-16 units.
  const fields = { ...short, text: "👍👍👍👍👍", kind: "call", score: 8 };
  const created = await run("short_note", fields);
  if (created.record === null) throw new Error("create returned no record");
  const { id } = created.record;
  await expect(
    service.run(
      principal,
      randomUUID(),
      "short_note",
      { record_id: id, fields: { ...short, text: "sixsix" } },
      false,
    ),
  ).rejects.toMatchObject({ code: "records.field_too_long", field: "text" });
  expect(await store.history("partner_note", id)).toHaveLength(1);
});

it("preserves type, target, hidden-record and edit-none refusals", async () => {
  await expect(run("missing", { text: "x" })).rejects.toMatchObject({
    code: "records.type_unknown",
    field: null,
  });
  await expect(run("annotation", { text: "x" })).rejects.toMatchObject({
    code: "action_not_found",
    field: "action",
  });
  await expect(
    service.run(
      principal,
      randomUUID(),
      "partner_note",
      { record_id: randomUUID(), fields: { text: "x" } },
      false,
    ),
  ).rejects.toMatchObject({ code: "records.record_unknown", field: "id" });
  const created = await run("partner_receipt", { text: "x" });
  if (created.record === null) throw new Error("create returned no record");
  await expect(
    service.run(
      principal,
      randomUUID(),
      "partner_receipt",
      { record_id: created.record.id, hide: true },
      false,
    ),
  ).rejects.toMatchObject({ code: "records.edit_none", field: "id" });
});
it("preserves the retired type refusal and never writes through it", async () => {
  await owner.query(
    "update record_type set retired_at=now() where name='partner_note'",
  );
  try {
    await expect(run("partner_note", { text: "x" })).rejects.toBeInstanceOf(
      ServiceError,
    );
    await expect(run("partner_note", { text: "x" })).rejects.toMatchObject({
      code: "records.type_retired",
      field: null,
    });
  } finally {
    await deployRecordTypes(roleUrl("migrator"), RECORD_TYPES);
  }
});

it("refuses reads and writes when only a second dataset of the entity is queryable", async () => {
  const writer = await addRecordWriter(owner);
  const member: Principal = {
    ...principal,
    id: writer.id,
    roles: ["account_manager", "viewer"],
    connection: { kind: "session", id: writer.session },
  };
  const catalog: DatasetCatalog = {
    names: () => ["partners", "sales"],
    attributes: (name) =>
      Promise.resolve(
        datasetAttributes(
          name === "partners" ? ["domain:finance"] : ["domain:sales"],
        ),
      ),
  };
  const action: CatalogAction = {
    name: "note",
    label: "Note",
    entity: "partners.partner",
    roles: ["account_manager"],
    target: { records: "partner_note" },
    fields,
  };
  const read = createRecordService({
    store,
    pool: api,
    authorizer,
    catalog,
    recordTypes: RECORD_TYPES,
    audit: createAuditLog(auditPool, api),
  });
  const write = createActionService({
    assistants: "run_at_once",
    limiter: noLimit,
    logger,
    actions: [action],
    recordTypes: RECORD_TYPES,
    pool: api,
    authorizer,
    catalog,
    records: createRecordStore(api, authorizer, {
      actions: [action],
      record_types: RECORD_TYPES,
    }),
    audit: createAuditLog(auditPool, api),
  });
  const key = randomUUID();
  expect(
    await authorizer.authorize(member, "query", [
      {
        kind: "dataset",
        id: "sales",
        attr: datasetAttributes(["domain:sales"]),
      },
    ]),
  ).toEqual([true]);
  await expect(
    read.listByKeys(member, "partner_note", [key]),
  ).rejects.toMatchObject({ code: "record_type_not_found" });
  await expect(
    write.run(
      member,
      randomUUID(),
      "note",
      { entity_key: key, fields: { text: "called" } },
      false,
    ),
  ).rejects.toMatchObject({ code: "action_not_found" });
  expect(await store.currentByKeys("partner_note", [key])).toEqual([]);
});

it("requires the metric dataset for both attachment reads and action writes", async () => {
  await owner.query(
    "insert into catalog_node(id,kind,layer,name,dataset,datasets) values ('metric:orders.net_sales','metric','semantic','net_sales','orders',ARRAY['orders','sales']) on conflict(id) do update set dataset=excluded.dataset,datasets=excluded.datasets",
  );
  const writer = await addRecordWriter(owner);
  const member: Principal = {
    ...principal,
    id: writer.id,
    roles: ["account_manager", "viewer"],
    connection: { kind: "session", id: writer.session },
  };
  const action: CatalogAction = {
    name: "annotate",
    label: "Annotate",
    entity: "partners.partner",
    fields: [{ name: "text", type: "text" }],
    roles: ["account_manager"],
    target: { records: "annotation" },
  };
  const attachedStore = createRecordStore(api, authorizer, {
    actions: [action],
    record_types: RECORD_TYPES,
  });
  const note = await attachedStore.createRecord(
    principal,
    randomUUID(),
    "annotation",
    {
      attach_metric: "net_sales",
      attach_from: "2026-01-01",
      attach_to: "2026-01-02",
    },
    { text: "original" },
  );
  const catalog: DatasetCatalog = {
    names: () => ["partners", "orders", "sales"],
    attributes: (name) =>
      Promise.resolve(
        datasetAttributes(
          name === "sales" ? ["domain:finance"] : ["domain:sales"],
        ),
      ),
  };
  const audit = createAuditLog(auditPool, api);
  const read = createRecordService({
    store: attachedStore,
    pool: api,
    authorizer,
    catalog,
    recordTypes: RECORD_TYPES,
    audit,
  });
  const write = createActionService({
    assistants: "run_at_once",
    limiter: noLimit,
    logger,
    actions: [action],
    recordTypes: RECORD_TYPES,
    pool: api,
    authorizer,
    catalog,
    records: attachedStore,
    audit,
  });
  const declared = RECORD_TYPES.find((type) => type.name === "annotation");
  expect(await recordDatasets(api, declared, { record_id: note.id })).toEqual([
    "orders",
    "sales",
  ]);
  await expect(
    read.listByAttachment(member, "annotation", {
      metric: "net_sales",
      from: "2026-01-01",
      to: "2026-01-03",
      narrow: {},
    }),
  ).rejects.toMatchObject({ code: "record_type_not_found" });
  await expect(
    write.run(
      member,
      randomUUID(),
      "annotate",
      { record_id: note.id, fields: { text: "changed" } },
      false,
    ),
  ).rejects.toMatchObject({ code: "action_not_found" });
  expect(await attachedStore.history("annotation", note.id)).toHaveLength(1);
  const open: DatasetCatalog = {
    ...catalog,
    attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
  };
  const permitted = createActionService({
    assistants: "run_at_once",
    limiter: noLimit,
    logger,
    actions: [action],
    recordTypes: RECORD_TYPES,
    pool: api,
    authorizer,
    catalog: open,
    records: attachedStore,
    audit,
  });
  const target = {
    attach_metric: "net_sales",
    attach_from: "2026-01-01",
    attach_to: "2026-01-03",
    narrow: { "orders.country": "DK" },
    fields: { text: "campaign" },
  };
  await expect(
    write.run(member, randomUUID(), "annotate", target, false),
  ).rejects.toMatchObject({ code: "action_not_found" });
  const created = await permitted.run(
    member,
    randomUUID(),
    "annotate",
    target,
    false,
  );
  expect(created.status).toBe("done");
  if (!created.record) throw new Error("Expected a new annotation");
  expect(
    await attachedStore.history("annotation", created.record.id),
  ).toMatchObject([
    {
      attach_metric: "net_sales",
      attach_from: "2026-01-01",
      attach_to: "2026-01-03",
      narrow: { "orders.country": "DK" },
      fields: { text: "campaign" },
    },
  ]);
  // The help once said DATASET.METRIC: a qualified name names its bare one.
  await expect(
    permitted.run(
      member,
      randomUUID(),
      "annotate",
      { ...target, attach_metric: "orders.net_sales" },
      false,
    ),
  ).rejects.toMatchObject({
    code: "records.metric_qualified",
    field: "attach_metric",
    value: "orders.net_sales",
    suggestion: "Send attach_metric net_sales.",
  });
  const scopedMember = { ...member, attributes: { countries: ["DK"] } };
  const scoped = createActionService({
    assistants: "run_at_once",
    limiter: noLimit,
    logger,
    actions: [action],
    recordTypes: RECORD_TYPES,
    pool: api,
    authorizer,
    records: attachedStore,
    audit,
    catalog: {
      ...open,
      semanticSourceDigest: "a".repeat(64),
      rowRules: (dataset) =>
        dataset === "sales"
          ? [{ field: "orders.country", attribute: "countries" }]
          : [],
    },
  });
  // Until the published row rules are this api's own, nobody can say whose the
  // row is: it is refused, as "try again" and never as a no.
  await expect(
    scoped.run(scopedMember, randomUUID(), "annotate", target, false),
  ).rejects.toMatchObject({ code: "unavailable" });
  const restore = await publishRecordRowPolicy(owner, "sales", "a".repeat(64));
  onTestFinished(restore);
  await expect(
    permitted.run(member, randomUUID(), "annotate", target, false),
  ).rejects.toMatchObject({ code: "unavailable" });
  for (const denied of [
    { ...target, narrow: {} },
    { ...target, narrow: { "orders.country": "SE" } },
    { record_id: note.id, fields: { text: "edit outside scope" } },
    { record_id: note.id, hide: true },
  ]) {
    await expect(
      scoped.run(scopedMember, randomUUID(), "annotate", denied, false),
    ).rejects.toMatchObject({ code: "action_not_found" });
  }
  expect(
    await scoped.run(scopedMember, randomUUID(), "annotate", target, true),
  ).toEqual({ status: "dry_run", record: null });
  await restore();
  expect(
    await permitted.run(
      member,
      randomUUID(),
      "annotate",
      { record_id: note.id, fields: { text: "changed" } },
      false,
    ),
  ).toMatchObject({ status: "done", record: { id: note.id, version: 2 } });
});

it("rechecks the stored entity key before editing a record under a row rule", async () => {
  const key = randomUUID();
  const note = await service.run(
    principal,
    randomUUID(),
    "partner_note",
    {
      entity_key: key,
      fields: { text: "initial" },
    },
    false,
  );
  if (!note.record) throw new Error("Expected a partner note");
  onTestFinished(
    await publishRecordRowPolicy(owner, "partners", "a".repeat(64)),
  );
  onTestFinished(await publishRecordRowPolicy(owner, "sales", "a".repeat(64)));
  const queryDataset = vi.fn(() =>
    Promise.reject(new Error("Warehouse unavailable")),
  );
  const scoped = createActionService({
    assistants: "run_at_once",
    limiter: noLimit,
    logger,
    actions,
    recordTypes: RECORD_TYPES,
    pool: api,
    authorizer,
    records: store,
    audit: createAuditLog(auditPool, api),
    catalog: {
      names: () => ["partners", "sales"],
      attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
      semanticSourceDigest: "a".repeat(64),
      rowRules: () => [{ field: "partners.country", attribute: "countries" }],
    },
    queries: {
      queryDataset,
    },
  });
  await expect(
    scoped.run(
      { ...principal, attributes: { countries: ["DK"] } },
      randomUUID(),
      "partner_note",
      {
        record_id: note.record.id,
        fields: { text: "overwritten" },
      },
      false,
    ),
  ).rejects.toMatchObject({ code: "unavailable" });
  expect(queryDataset).toHaveBeenCalledOnce();
  expect(
    (await store.history("partner_note", note.record.id)).map(
      (v) => v.fields.text,
    ),
  ).toEqual(["initial"]);
});

it("counts a batch as one call, and refuses past the limit before anything else", async () => {
  let left = 1;
  const takes: unknown[] = [];
  const limited = createActionService({
    assistants: "run_at_once",
    logger,
    actions,
    recordTypes: RECORD_TYPES,
    pool: api,
    authorizer,
    records: store,
    audit: createAuditLog(auditPool, api),
    catalog: { names: () => [], attributes: () => Promise.resolve(null) },
    limiter: {
      take: (_, bucket) => {
        takes.push(bucket);
        left -= 1;
        return Promise.resolve(
          left < 0 ? { allowed: false, retryAfter: 7 } : { allowed: true },
        );
      },
    },
  });
  const batch = { items: Array.from({ length: 400 }, () => ({})) };
  const send = () => limited.run(principal, randomUUID(), "note", batch, false);
  await expect(send()).rejects.toMatchObject({ status: 400 });
  expect(takes).toEqual(["action"]);
  await expect(send()).rejects.toMatchObject({
    status: 429,
    code: "rate_limited",
    retryAfter: 7,
  });
});

it("asks the policy of an action that writes a record, before it writes", async () => {
  const decided = createActionService({
    assistants: "run_at_once",
    limiter: noLimit,
    logger,
    actions: [
      {
        name: "decided_note",
        label: "Decided note",
        entity: "partners.partner",
        roles: ["admin"],
        // No project policy has this name, so nothing allows it.
        policy: "absent",
        target: { records: "partner_note" },
        fields: [{ name: "text", type: "text", required: true }],
      },
    ],
    recordTypes: RECORD_TYPES,
    pool: api,
    authorizer,
    records: store,
    audit: createAuditLog(auditPool, api),
    catalog: {
      names: () => ["partners"],
      attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
    },
  });
  const key = randomUUID();
  for (const dryRun of [true, false])
    await expect(
      decided.run(
        principal,
        randomUUID(),
        "decided_note",
        { entity_key: key, fields: { text: "note" } },
        dryRun,
      ),
    ).rejects.toMatchObject({ status: 403, code: "actions.refused" });
  const { rows } = await owner.query(
    "select id from record where entity_key=$1",
    [key],
  );
  expect(rows).toEqual([]);
});

it("tells the policy whether the request adds, changes or hides a record", async () => {
  const asked: Question[] = [];
  const decided = createActionService({
    assistants: "run_at_once",
    limiter: noLimit,
    logger,
    actions: [
      {
        name: "decided_note",
        label: "Decided note",
        entity: "partners.partner",
        roles: ["admin"],
        policy: "own",
        target: { records: "partner_note" },
        fields: [{ name: "text", type: "text" }],
      },
    ],
    recordTypes: RECORD_TYPES,
    pool: api,
    authorizer: {
      ...authorizer,
      ask: (question) => {
        asked.push(question);
        return Promise.resolve({ allowed: false, outputs: [] });
      },
    },
    records: store,
    audit: createAuditLog(auditPool, api),
    catalog: {
      names: () => ["partners", "sales"],
      attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
    },
  });
  const does = async (body: Record<string, unknown>) => {
    asked.length = 0;
    await expect(
      decided.run(principal, randomUUID(), "decided_note", body, false),
    ).rejects.toMatchObject({ code: "actions.refused" });
    return asked.map(({ resource }) => resource.attr.does);
  };
  const fields = { text: "note" };
  const record_id = randomUUID();
  expect(await does({ entity_key: "p1", fields })).toEqual(["create"]);
  expect(await does({ record_id, fields })).toEqual(["update"]);
  expect(await does({ record_id, hide: true })).toEqual(["delete"]);
});
