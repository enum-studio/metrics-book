import { datasetAttributes } from "../../test/project-catalog.js";
import { noLimit } from "../../test/no-limit.js";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAuthorizer } from "../access/authorize.js";
import type {
  CatalogAction,
  CatalogRecordType,
} from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import {
  addRecordWriter,
  RECORD_ACTIONS,
  RECORD_TYPES,
  type RecordWriter,
} from "../../test/records.js";
import { deployRecordTypes } from "../db/migrate.js";
import { createAuditLog } from "../audit/audit-log.js";
import { logger } from "../../test/log-sink.js";
import { createActionService } from "./actions.js";
import { ServiceError } from "./query.js";
import { createRecordStore } from "./record-store.js";

const owner = new pg.Pool({ connectionString: roleUrl("migrator") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const auditWriter = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const followUp: CatalogRecordType = {
  name: "metric_follow_up",
  attach: { metrics: "any", date: "point", narrow_by: [] },
  fields: [
    {
      name: "status",
      type: "choice",
      options: ["open", "done"],
      required: true,
    },
    { name: "assignee", type: "person" },
  ],
  edit: "role",
};
const explain: CatalogAction = {
  name: "close_metric_follow_up",
  label: "Explain and close",
  entity: "orders.order",
  fields: [{ name: "text", type: "text", max: 280, required: true }],
  target: { records: followUp.name, explanation: "annotation" },
  roles: ["account_manager"],
};
const CATALOG = {
  actions: [...RECORD_ACTIONS, explain],
  record_types: [...RECORD_TYPES, followUp],
};
const authorizer = createAuthorizer(cerbosUrl());
const store = createRecordStore(api, authorizer, CATALOG);

function person(
  writer: RecordWriter,
  roles: string[] = ["account_manager"],
): Principal {
  return {
    kind: "person",
    id: writer.id,
    roles,
    attributes: {},
    via: "browser",
    client_id: null,
    connection: { kind: "session", id: writer.session },
  };
}

async function auditOf(
  request: string,
): Promise<{ decision: string; status: string }[]> {
  const { rows } = await owner.query<{ decision: string; status: string }>(
    "select decision, status from audit_event where request_id=$1",
    [request],
  );
  return rows;
}

async function refusal(work: Promise<unknown>): Promise<ServiceError> {
  const error: unknown = await work.then(
    () => null,
    (caught: unknown) => caught,
  );
  if (!(error instanceof ServiceError))
    throw new Error("expected a ServiceError", { cause: error });
  return error;
}

let author: Principal;
let other: Principal;

beforeAll(async () => {
  await deployRecordTypes(roleUrl("migrator"), CATALOG.record_types);
  author = person(await addRecordWriter(owner));
  other = person(await addRecordWriter(owner));
});
afterAll(async () => {
  await Promise.all([owner.end(), api.end(), auditWriter.end()]);
});

describe("writes", () => {
  it("links one same-day explanation and close, with both audits in the same transaction", async () => {
    const run = randomUUID();
    const check = randomUUID();
    const rule = `follow_up_${run}`;
    const period = "2026-02-28";
    await owner.query(
      "insert into run(id,job,trigger,git_sha,status) values($1,'chain','manual','test','passed')",
      [run],
    );
    await owner.query(
      "insert into alert_check(id,run_id,datasets) values($1,$2,array['orders'])",
      [check, run],
    );
    const opened = await api.query<{ id: string }>(
      "select alert_follow_up_apply($1,$2,$3,'{}',$4,'net_sales',$5,true) as id",
      [check, rule, period, followUp.name, author.id],
    );
    const id = opened.rows[0]?.id;
    if (!id) throw new Error("Missing follow-up");
    const privilege = await api.query<{ allowed: boolean }>(
      "select has_function_privilege(current_user,'record_apply_unchecked(text,text,text[],text,text,text,text,uuid,text,text,text,uuid,jsonb,jsonb,jsonb)','execute') as allowed",
    );
    expect(privilege.rows).toEqual([{ allowed: false }]);
    const generic = store.addVersion(author, randomUUID(), followUp.name, id, {
      status: "done",
      assignee: author.id,
    });
    await expect(generic).rejects.toMatchObject({
      code: "records.follow_up_action_required",
    });

    const explainAs = (
      principal: Principal,
      request: string,
      text: string,
      dryRun = false,
    ) =>
      store.explainAlertFollowUp(
        principal,
        request,
        followUp.name,
        id,
        "annotation",
        { text },
        dryRun,
      );
    const denied = randomUUID();
    const invalid = randomUUID();
    const dry = randomUUID();
    const memo = "Spring launch moved a week";
    await expect(explainAs(other, denied, memo)).rejects.toMatchObject({
      code: "records.record_unknown",
    });
    await expect(
      explainAs(author, invalid, "a".repeat(281)),
    ).rejects.toMatchObject({
      code: "records.field_too_long",
    });
    await expect(explainAs(author, dry, memo, true)).resolves.toEqual({
      id,
      version: 2,
    });
    expect(await store.history(followUp.name, id)).toHaveLength(1);
    expect(
      await store.currentByAttachment(
        "annotation",
        "net_sales",
        period,
        period,
      ),
    ).toEqual([]);
    for (const request of [denied, invalid, dry])
      expect(await auditOf(request)).toEqual([]);

    const first = randomUUID();
    const second = randomUUID();
    await owner.query(
      "insert into catalog_node(id,kind,layer,name,dataset,datasets) values ($1,'metric','semantic','net_sales','orders',array['orders'])",
      [`metric:${run}`],
    );
    const actions = createActionService({
      assistants: "run_at_once",
      limiter: noLimit,
      actions: CATALOG.actions,
      recordTypes: CATALOG.record_types,
      pool: api,
      authorizer,
      logger,
      audit: createAuditLog(auditWriter, api),
      catalog: {
        names: () => ["orders"],
        attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
      },
      records: store,
    });
    const submitted = (request: string) =>
      actions.run(
        { ...author, roles: [...author.roles, "viewer"] },
        request,
        explain.name,
        { record_id: id, fields: { text: memo } },
        false,
      );
    const outcomes = await Promise.allSettled([
      submitted(first),
      submitted(second),
    ]);
    expect(outcomes.filter((entry) => entry.status === "fulfilled")).toEqual([
      {
        status: "fulfilled",
        value: { status: "done", record: { id, version: 2 } },
      },
    ]);
    expect(outcomes.find((entry) => entry.status === "rejected")).toMatchObject(
      {
        reason: { code: "records.record_unknown" },
      },
    );
    const history = await store.history(followUp.name, id);
    expect(history.map((row) => row.fields)).toEqual([
      { status: "open", assignee: author.id },
      { status: "done", assignee: author.id },
    ]);
    const notes = await store.currentByAttachment(
      "annotation",
      "net_sales",
      period,
      period,
    );
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      attach_from: period,
      attach_to: period,
      narrow: {},
      fields: { text: memo },
    });
    const link = await api.query<{ annotation_id: string }>(
      "select annotation_id from alert_follow_up where record_id=$1",
      [id],
    );
    expect(link.rows).toEqual([{ annotation_id: notes[0]?.id }]);
    const audit = await owner.query<{
      action: string;
      request_id: string;
      resource_id: string;
    }>(
      "select action,request_id,resource_id,after from audit_event where request_id=any($1::uuid[]) and resource_kind='record' order by id",
      [[first, second]],
    );
    expect(audit.rows).toMatchObject([
      { action: "record_create", resource_id: notes[0]?.id },
      {
        action: "record_edit",
        resource_id: id,
        request_id: audit.rows[0]?.request_id,
      },
    ]);
    expect(JSON.stringify(audit.rows)).not.toContain(memo);
  });

  it("creates, edits and hides a record as versions, each with one audit row", async () => {
    const key = randomUUID();
    const requests = [randomUUID(), randomUUID(), randomUUID()] as const;
    const created = await store.createRecord(
      author,
      requests[0],
      "partner_note",
      { entity_key: key },
      { text: "called", kind: "call", owner: author.id },
    );
    expect(created.version).toBe(1);
    expect(
      await store.addVersion(author, requests[1], "partner_note", created.id, {
        text: "visited",
        kind: "visit",
        score: 7.5,
        due: "2026-12-01",
        done: true,
      }),
    ).toEqual({ id: created.id, version: 2 });
    const [current] = await store.currentByKeys("partner_note", [key]);
    expect(current).toMatchObject({
      id: created.id,
      version: 2,
      entity_key: key,
      created_by: author.id,
      fields: { text: "visited", score: 7.5 },
    });
    expect(
      await store.hideRecord(author, requests[2], "partner_note", created.id),
    ).toEqual({ id: created.id, version: 3 });
    expect(await store.currentByKeys("partner_note", [key])).toEqual([]);
    const history = await store.history("partner_note", created.id);
    expect(history.map((row) => [row.version, row.hidden])).toEqual([
      [1, false],
      [2, false],
      [3, true],
    ]);
    expect(history[2]?.fields).toEqual(history[1]?.fields);
    const { rows } = await owner.query<{
      request_id: string;
      action: string;
      resource_id: string;
      after: Record<string, unknown>;
    }>(
      "select request_id,action,resource_id,after from audit_event where request_id=any($1::uuid[]) order by id",
      [requests],
    );
    expect(rows.map((row) => [row.request_id, row.action])).toEqual([
      [requests[0], "record_create"],
      [requests[1], "record_edit"],
      [requests[2], "record_hide"],
    ]);
    expect(rows[0]?.resource_id).toBe(created.id);
    expect(rows[0]?.after).toMatchObject({
      type: "partner_note",
      record_id: created.id,
      entity_key: key,
    });
    expect(JSON.stringify(rows)).not.toContain("called");
  });

  it("reads annotations by metric and date", async () => {
    const created = await store.createRecord(
      author,
      randomUUID(),
      "annotation",
      {
        attach_metric: "net_sales",
        attach_from: "2026-03-01",
        attach_to: "2026-03-07",
        narrow: { "orders.country": "DK" },
      },
      { text: "Spring sale" },
    );
    const found = await store.currentByAttachment(
      "annotation",
      "net_sales",
      "2026-03-01",
      "2026-03-31",
    );
    expect(found.find((row) => row.id === created.id)).toMatchObject({
      attach_from: "2026-03-01",
      attach_to: "2026-03-07",
      narrow: { "orders.country": "DK" },
    });
    expect(
      await store.currentByAttachment(
        "annotation",
        "net_sales",
        "2026-04-01",
        "2026-04-30",
      ),
    ).not.toContainEqual(expect.objectContaining({ id: created.id }));
    // A range that starts before the window and covers part of it is read.
    expect(
      await store.currentByAttachment(
        "annotation",
        "net_sales",
        "2026-03-05",
        "2026-03-31",
      ),
    ).toContainEqual(expect.objectContaining({ id: created.id }));
  });

  it("shows a narrowed note where the query leaves its dimension unfiltered, with narrower", async () => {
    const note = (narrow: Record<string, string>) =>
      store.createRecord(
        author,
        randomUUID(),
        "annotation",
        {
          attach_metric: "net_sales",
          attach_from: "2061-05-01",
          attach_to: "2061-05-01",
          narrow,
        },
        { text: JSON.stringify(narrow) },
      );
    const total = await note({});
    const denmark = await note({ "orders.country": "DK" });
    const sweden = await note({ "orders.country": "SE" });
    const read = async (
      narrow: Record<string, string>,
      narrower: boolean,
    ): Promise<string[]> =>
      (
        await store.currentByAttachment(
          "annotation",
          "net_sales",
          "2061-05-01",
          "2061-05-31",
          { narrow, narrower },
        )
      )
        .map((row) => row.id)
        .sort();
    const ids = (...records: { id: string }[]) =>
      records.map((record) => record.id).sort();
    // Exact: the all-markets query holds only the total.
    expect(await read({}, false)).toEqual(ids(total));
    expect(await read({ "orders.country": "DK" }, false)).toEqual(
      ids(total, denmark),
    );
    // Narrower: unfiltered shows every note; a filter hides the other value only.
    expect(await read({}, true)).toEqual(ids(total, denmark, sweden));
    expect(await read({ "orders.country": "DK" }, true)).toEqual(
      ids(total, denmark),
    );
    expect(await read({ "orders.channel": "web" }, true)).toEqual(
      ids(total, denmark, sweden),
    );
  });
});

describe("refusals", () => {
  it.each([0.123, 0.1234567891])(
    "lets the database refuse %s beyond the declared scale through the record store",
    async (value) => {
      const key = randomUUID();
      const request = randomUUID();
      const error = await refusal(
        store.createRecord(
          author,
          request,
          "partner_note",
          { entity_key: key },
          { text: "x", score: value },
        ),
      );
      expect(error).toMatchObject({
        status: 400,
        code: "records.field_scale",
        field: "score",
        value,
      });
      expect(error.rule).toContain("2 decimal places");
      expect(error.suggestion).toBeTruthy();
      expect(await store.currentByKeys("partner_note", [key])).toEqual([]);
      expect(await auditOf(request)).toEqual([]);
    },
  );

  it("says the action's own most in words where the action is known", async () => {
    const error = await refusal(
      store.createRecord(
        author,
        randomUUID(),
        "partner_note",
        { entity_key: randomUUID() },
        { text: "x", score: 11 },
        false,
        undefined,
        {
          name: "add_note",
          label: "Add note",
          roles: "everyone",
          entity: "partner",
          fields: [{ name: "score", type: "number", max: 10 }],
          target: { records: "partner_note" },
        },
      ),
    );
    expect(error).toMatchObject({
      status: 400,
      code: "records.field_out_of_range",
      field: "score",
      value: 11,
      message: "Score can be at most 10 each time you run Add note.",
    });
  });

  it("answers the database's refusal with its code, field, value, rule and the nearest option", async () => {
    const error = await refusal(
      store.createRecord(
        author,
        randomUUID(),
        "partner_note",
        { entity_key: randomUUID() },
        { text: "x", kind: "vist" },
      ),
    );
    expect(error).toMatchObject({
      status: 400,
      code: "records.choice_unknown",
      field: "kind",
      value: "vist",
      rule: "one of call, visit, contract",
      suggestion: 'Send "visit", the nearest option.',
    });
  });

  it.each([
    [{ text: "x", colour: "red" }, "records.field_unknown", "colour"],
    [{ kind: "call" }, "records.field_required", "text"],
    [{ text: "x".repeat(21) }, "records.field_too_long", "text"],
    [{ text: "x", score: 11 }, "records.field_out_of_range", "score"],
    [{ text: "x", due: "2026-02-30" }, "records.field_type", "due"],
    [{ text: "x", owner: "nobody" }, "records.person_unknown", "owner"],
  ])("refuses %j as %s", async (fields, code, field) => {
    const error = await refusal(
      store.createRecord(
        author,
        randomUUID(),
        "partner_note",
        { entity_key: randomUUID() },
        fields,
      ),
    );
    expect(error).toMatchObject({ status: 400, code, field });
    expect(error.rule).not.toBeNull();
    expect(error.suggestion).not.toBeNull();
  });

  it("lets only the author change an edit: own record, and nobody an edit: none record", async () => {
    const note = await store.createRecord(
      author,
      randomUUID(),
      "partner_note",
      { entity_key: randomUUID() },
      { text: "mine" },
    );
    expect(
      await refusal(
        store.addVersion(other, randomUUID(), "partner_note", note.id, {
          text: "theirs",
        }),
      ),
    ).toMatchObject({ status: 403, code: "records.edit_own" });
    expect(
      await refusal(
        store.hideRecord(other, randomUUID(), "partner_note", note.id),
      ),
    ).toMatchObject({ status: 403, code: "records.edit_own" });
    const receipt = await store.createRecord(
      author,
      randomUUID(),
      "partner_receipt",
      { entity_key: randomUUID() },
      { text: "signed" },
    );
    expect(
      await refusal(
        store.hideRecord(author, randomUUID(), "partner_receipt", receipt.id),
      ),
    ).toMatchObject({ status: 403, code: "records.edit_none" });
    expect(await store.history("partner_receipt", receipt.id)).toHaveLength(1);
  });

  it("refuses a target that does not match the type", async () => {
    expect(
      await refusal(
        store.createRecord(
          author,
          randomUUID(),
          "annotation",
          { entity_key: "p1" },
          { text: "x" },
        ),
      ),
    ).toMatchObject({ code: "records.target_invalid" });
    expect(
      await refusal(
        store.createRecord(
          author,
          randomUUID(),
          "annotation",
          {
            attach_metric: "net_sales",
            attach_from: "2026-03-01",
            attach_to: "2026-03-07",
            narrow: { "orders.channel": "web" },
          },
          { text: "x" },
        ),
      ),
    ).toMatchObject({ code: "records.target_invalid", field: "narrow" });
  });
});

describe("the Cerbos decision on the record type", () => {
  it("refuses a role no action of the type names, and audits the deny with no record", async () => {
    const viewer = person(await addRecordWriter(owner), ["viewer"]);
    const key = randomUUID();
    const request = randomUUID();
    const error = await refusal(
      store.createRecord(
        viewer,
        request,
        "partner_note",
        { entity_key: key },
        { text: "not mine to write" },
      ),
    );
    expect([error.status, error.code]).toEqual([403, "forbidden"]);
    expect(await auditOf(request)).toEqual([
      { decision: "deny", status: "forbidden" },
    ]);
    expect(await store.currentByKeys("partner_note", [key])).toEqual([]);
  });

  it("answers unavailable and writes nothing when Cerbos cannot decide", async () => {
    const down = createRecordStore(
      api,
      createAuthorizer(new URL("http://127.0.0.1:9")),
      CATALOG,
    );
    const key = randomUUID();
    const request = randomUUID();
    const error = await refusal(
      down.createRecord(
        author,
        request,
        "partner_note",
        { entity_key: key },
        { text: "while down" },
      ),
    );
    expect([error.status, error.code]).toEqual([503, "unavailable"]);
    expect(await auditOf(request)).toEqual([]);
    expect(await store.currentByKeys("partner_note", [key])).toEqual([]);
  });

  it("refuses a type the project does not declare as records.type_unknown", async () => {
    const admin = person(await addRecordWriter(owner), ["admin"]);
    const error = await refusal(
      store.createRecord(
        admin,
        randomUUID(),
        "missing_type",
        { entity_key: randomUUID() },
        { text: "x" },
      ),
    );
    expect([error.status, error.code, error.field]).toEqual([
      404,
      "records.type_unknown",
      null,
    ]);
  });
});

describe("orphans", () => {
  it("lists the records whose key is gone, hidden ones marked, and deletes none", async () => {
    const kept = randomUUID();
    const gone = randomUUID();
    const hidden = randomUUID();
    const ids = new Map<string, string>();
    const entityKeys = [kept, gone, hidden];
    for (const entityKey of entityKeys)
      ids.set(
        entityKey,
        (
          await store.createRecord(
            author,
            randomUUID(),
            "partner_note",
            { entity_key: entityKey },
            { text: "x" },
          )
        ).id,
      );
    await store.hideRecord(
      author,
      randomUUID(),
      "partner_note",
      ids.get(hidden) ?? "",
    );
    const orphans = (await store.orphans("partner_note", [kept])).filter(
      (record) => record.entity_key === gone || record.entity_key === hidden,
    );
    expect(
      orphans.map((record) => [record.entity_key, record.hidden]).sort(),
    ).toEqual(
      [
        [gone, false],
        [hidden, true],
      ].sort(),
    );
    expect(
      await store.history("partner_note", ids.get(gone) ?? ""),
    ).toHaveLength(1);
    expect(await store.orphans("annotation", [])).toEqual([]);
  });
});

it("keeps the newest dates under a limit and counts the rest in SQL", async () => {
  await owner.query(
    `with inserted as (
      insert into record(type,attach_metric,attach_from,attach_to,created_by,created_by_kind)
      select 'annotation','net_sales',make_date(2070 + entry,1,1),make_date(2070 + entry,1,1),$1,'person'
      from generate_series(0,11) entry returning id
    ) insert into record_version(record_id,version,fields,author)
      select id,1,'{"text":"Yearly note"}'::jsonb,$1 from inserted`,
    [author.id],
  );
  const records = await store.currentByAttachment(
    "annotation",
    "net_sales",
    "2070-01-01",
    "2081-12-31",
    { newest: true, limit: 10 },
  );
  expect(records).toHaveLength(10);
  expect(records[0]?.matched_count).toBe("12");
  expect(records.map((record) => record.attach_from)).toEqual(
    Array.from({ length: 10 }, (_, index) => `${String(2081 - index)}-01-01`),
  );
});

describe("record declaration deployment", () => {
  it("refuses a narrower published scale and keeps the old declaration", async () => {
    const wide = RECORD_TYPES.map((type) =>
      type.name === "partner_note"
        ? {
            ...type,
            fields: type.fields.map((field) =>
              field.name === "score" ? { ...field, scale: 3 } : field,
            ),
          }
        : type,
    );
    await deployRecordTypes(roleUrl("migrator"), wide);
    const key = randomUUID();
    const saved = await store.createRecord(
      author,
      randomUUID(),
      "partner_note",
      { entity_key: key },
      { text: "precise", score: 1.234 },
    );
    try {
      await expect(
        deployRecordTypes(roleUrl("migrator"), RECORD_TYPES),
      ).rejects.toMatchObject({
        code: "records.declaration_narrowed",
        type: "partner_note",
        field: "score",
        count: 1,
        record_id: saved.id,
      });
      const { rows } = await owner.query<{
        fields: { name: string; scale?: number }[];
      }>("select fields from record_type where name='partner_note'");
      expect(
        rows[0]?.fields.find((field) => field.name === "score")?.scale,
      ).toBe(3);
      expect(await store.currentByKeys("partner_note", [key])).toMatchObject([
        { fields: { score: 1.234 } },
      ]);
    } finally {
      await store.hideRecord(author, randomUUID(), "partner_note", saved.id);
      await deployRecordTypes(roleUrl("migrator"), RECORD_TYPES);
    }
  });

  it("refuses changing a published text field to number without losing the declaration", async () => {
    const saved = await store.createRecord(
      author,
      randomUUID(),
      "partner_note",
      { entity_key: randomUUID() },
      { text: "abc" },
    );
    const changed = RECORD_TYPES.map((type) =>
      type.name === "partner_note"
        ? {
            ...type,
            fields: type.fields.map((field) =>
              field.name === "text"
                ? { ...field, type: "number" as const, scale: 2 }
                : field,
            ),
          }
        : type,
    );
    await expect(
      deployRecordTypes(roleUrl("migrator"), changed),
    ).rejects.toMatchObject({
      code: "records.declaration_narrowed",
      type: "partner_note",
      field: "text",
    });
    const { rows } = await owner.query<{
      fields: { name: string; type: string }[];
    }>("select fields from record_type where name='partner_note'");
    expect(rows[0]?.fields.find((field) => field.name === "text")?.type).toBe(
      "text",
    );
    await store.hideRecord(author, randomUUID(), "partner_note", saved.id);
  });
});
