import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { roleUrl, superuserUrl } from "../../test/database.js";
import {
  addRecordWriter,
  RECORD_TYPES,
  type RecordWriter,
} from "../../test/records.js";
import { deployRecordTypes } from "./migrate.js";

// Records are data people write, and the database alone decides whether a
// record fits its type (rule 3). These cases talk to Postgres with no api in
// front, so a check that moved into TypeScript would leave them failing.

const owner = new pg.Pool({ connectionString: roleUrl("migrator") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
const auditWriter = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const admin = new pg.Pool({ connectionString: superuserUrl() });

const REFUSED = "MBR01";
const INSUFFICIENT_PRIVILEGE = "42501";
const TABLES = ["record_type", "record", "record_version"] as const;

let author: RecordWriter;
let intruder: RecordWriter;
let colleague: RecordWriter;

beforeAll(async () => {
  await deployRecordTypes(roleUrl("migrator"), RECORD_TYPES);
  [author, intruder, colleague] = await Promise.all([
    addRecordWriter(owner),
    addRecordWriter(owner),
    addRecordWriter(owner),
  ]);
});
afterAll(() =>
  Promise.all([owner.end(), api.end(), auditWriter.end(), admin.end()]),
);

/** Runs work in a transaction that is always rolled back, so nothing stays. */
async function rolledBack<T>(
  pool: pg.Pool,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    return await work(client);
  } finally {
    await client.query("rollback");
    client.release();
  }
}

type PgError = { code?: string; detail?: string; constraint?: string };

async function failure(work: Promise<unknown>): Promise<PgError> {
  const error: unknown = await work.then(
    () => null,
    (caught: unknown) => caught,
  );
  if (error === null) throw new Error("expected Postgres to refuse");
  return error as PgError;
}

/** The JSON DETAIL a record refusal carries: code, field, value and rule. */
function detail(error: PgError): Record<string, unknown> {
  return JSON.parse(error.detail ?? "{}") as Record<string, unknown>;
}

/** One statement in its own rolled-back transaction, and the error it raised. */
function refusedAs(pool: pg.Pool, sql: string): Promise<PgError> {
  return rolledBack(pool, (client) => failure(client.query(sql)));
}

it("keeps action field declarations separate from deployed and proposed record fields", async () => {
  await rolledBack(owner, async (client) => {
    const name = "declaration_contract_probe";
    const deployed = [
      { name: "amount", type: "number", required: true, scale: 2 },
    ];
    const proposed = [
      { name: "amount", type: "number", required: true, scale: 3 },
    ];
    const action = [{ name: "note", type: "text", required: true, max: 100 }];
    await client.query(
      `insert into record_type(name,entity,key,fields,edit,deployed_at)
        values ($1,'partners.partner','partners.partner_id',$2,'own',now())`,
      [name, JSON.stringify(deployed)],
    );
    const result = await client.query<{
      action_valid: unknown;
      action_invalid: unknown;
      record_invalid: unknown;
      record_proposed: unknown;
      record_still_invalid: unknown;
    }>(
      `select declared_fields_problem($1,$2,'{"note":"follow up"}') as action_valid,
        declared_fields_problem($1,$2,'{}') as action_invalid,
        record_fields_problem($1,'{"amount":1.234}') as record_invalid,
        record_fields_problem($1,'{"amount":1.234}',$3) as record_proposed,
        record_fields_problem($1,'{"amount":1.234}') as record_still_invalid`,
      [name, JSON.stringify(action), JSON.stringify(proposed)],
    );
    expect(result.rows).toHaveLength(1);
    const row = result.rows[0];
    expect(row?.action_valid).toBeNull();
    expect(row?.action_invalid).toMatchObject({
      code: "records.field_required",
      field: "note",
    });
    expect(row?.record_invalid).toMatchObject({
      code: "records.field_scale",
      field: "amount",
    });
    expect(row?.record_proposed).toBeNull();
    expect(row?.record_still_invalid).toMatchObject({
      code: "records.field_scale",
      field: "amount",
    });
  });
});

const APPLY = `select record_apply('person',$1,'{}','browser',null,'session',$2,$3,'allow',$4,$5,$6,$7,$8) as result`;

/** record_apply as the api calls it after Cerbos allowed, for a person and their session. */
function apply(
  client: pg.Pool | pg.PoolClient,
  writer: RecordWriter,
  request: string,
  operation: "create" | "edit" | "hide",
  type: string,
  target: { id?: string } & Record<string, unknown>,
  fields: Record<string, unknown> | null,
): Promise<{ id: string; version: number }> {
  const { id = null, ...rest } = target;
  return client
    .query<{ result: { id: string; version: number } }>(APPLY, [
      writer.id,
      writer.session,
      request,
      operation,
      type,
      id,
      JSON.stringify(rest),
      JSON.stringify(fields),
    ])
    .then(({ rows }) => {
      const [row] = rows;
      if (row === undefined) throw new Error("record_apply returned nothing");
      return row.result;
    });
}

async function auditRows(request: string): Promise<string[]> {
  const { rows } = await owner.query<{ action: string }>(
    "select action from audit_event where request_id=$1 order by id",
    [request],
  );
  return rows.map((row) => row.action);
}

async function recordsAt(type: string, key: string): Promise<number> {
  const { rows } = await owner.query<{ count: number }>(
    "select count(*)::int as count from record where type=$1 and entity_key=$2",
    [type, key],
  );
  return rows[0]?.count ?? -1;
}

describe("the record_version constraint, with no api in front", () => {
  it.each([
    [{ text: "x", colour: "red" }, "records.field_unknown", "colour"],
    [{ kind: "call" }, "records.field_required", "text"],
    [{ text: 7 }, "records.field_type", "text"],
    [{ text: "x".repeat(21) }, "records.field_too_long", "text"],
    [{ text: "x", score: -1 }, "records.field_out_of_range", "score"],
    [{ text: "x", due: "2026-02-30" }, "records.field_type", "due"],
    [{ text: "x", done: "yes" }, "records.field_type", "done"],
    [{ text: "x", kind: "email" }, "records.choice_unknown", "kind"],
    [{ text: "x", owner: "nobody" }, "records.person_unknown", "owner"],
  ])(
    "refuses the table owner's own insert of %j as %s",
    async (fields, code, field) => {
      const error = await rolledBack(owner, async (client) => {
        const { rows } = await client.query<{ id: string }>(
          "insert into record(type,entity_key,created_by,created_by_kind) values ('partner_note',$1,'owner','person') returning id",
          [randomUUID()],
        );
        await client.query("savepoint fits");
        await client.query(
          "insert into record_version(record_id,version,fields,author) values ($1,1,$2,'owner')",
          [rows[0]?.id, JSON.stringify({ text: "fits" })],
        );
        await client.query("rollback to savepoint fits");
        return failure(
          client.query(
            "insert into record_version(record_id,version,fields,author) values ($1,1,$2,'owner')",
            [rows[0]?.id, JSON.stringify(fields)],
          ),
        );
      });
      expect(error.code).toBe(REFUSED);
      expect(detail(error)).toMatchObject({ code, field });
    },
  );

  it("refuses a new record and a new version of a retired type, for any role", async () => {
    await rolledBack(admin, async (client) => {
      await client.query(
        `insert into record_type(name,entity,key,fields,edit,deployed_at)
          values ('retired_probe','partners.partner','partners.partner_id','[{"name":"text","type":"text","max":20}]','own',now())`,
      );
      await client.query("set local role api_rw");
      const kept = await apply(
        client,
        author,
        randomUUID(),
        "create",
        "retired_probe",
        { entity_key: "p1" },
        { text: "kept" },
      );
      await client.query("reset role");
      await client.query(
        "update record_type set retired_at=now() where name='retired_probe'",
      );
      for (const [operation, target] of [
        ["create", { entity_key: "p2" }],
        ["edit", { id: kept.id }],
      ] as const) {
        await client.query("savepoint attempt");
        await client.query("set local role api_rw");
        const error = await failure(
          apply(
            client,
            author,
            randomUUID(),
            operation,
            "retired_probe",
            target,
            {
              text: "late",
            },
          ),
        );
        expect(error.code).toBe(REFUSED);
        expect(detail(error)).toMatchObject({
          code: "records.type_retired",
        });
        await client.query("rollback to savepoint attempt");
      }
      const stuck = await failure(
        client.query("delete from record_type where name='retired_probe'"),
      );
      expect(stuck).toMatchObject({
        code: INSUFFICIENT_PRIVILEGE,
        constraint: "record_insert_only",
      });
    });
  });

  it("retires a type the deploy no longer declares, keeps its records, and clears it when it returns", async () => {
    const extra = {
      name: `deploy_probe_${randomUUID().slice(0, 8)}`,
      entity: "partners.partner",
      key: "partners.partner_id",
      fields: [{ name: "text", type: "text" as const, max: 20 }],
      edit: "own" as const,
    };
    const retiredAt = async (): Promise<Date | null | undefined> =>
      (
        await owner.query<{ retired_at: Date | null }>(
          "select retired_at from record_type where name=$1",
          [extra.name],
        )
      ).rows[0]?.retired_at;
    try {
      await deployRecordTypes(roleUrl("migrator"), [...RECORD_TYPES, extra]);
      expect(await retiredAt()).toBeNull();
      const kept = await apply(
        api,
        author,
        randomUUID(),
        "create",
        extra.name,
        { entity_key: "p1" },
        { text: "kept" },
      );
      await deployRecordTypes(roleUrl("migrator"), RECORD_TYPES);
      expect(await retiredAt()).toBeInstanceOf(Date);
      expect(
        detail(
          await failure(
            apply(
              api,
              author,
              randomUUID(),
              "create",
              extra.name,
              { entity_key: "p2" },
              { text: "late" },
            ),
          ),
        ),
      ).toMatchObject({ code: "records.type_retired" });
      await deployRecordTypes(roleUrl("migrator"), [...RECORD_TYPES, extra]);
      expect(await retiredAt()).toBeNull();
      expect(
        await apply(
          api,
          author,
          randomUUID(),
          "edit",
          extra.name,
          { id: kept.id },
          { text: "again" },
        ),
      ).toEqual({ id: kept.id, version: 2 });
    } finally {
      await deployRecordTypes(roleUrl("migrator"), RECORD_TYPES);
    }
  });
});

describe("the roles on the record tables", () => {
  it("gives api_rw and the backup reader select only, and no other role anything", async () => {
    const { rows } = await admin.query<{
      role: string;
      table: string;
      privilege: string;
    }>(
      `select role, tables as table, privilege
        from unnest(array['api_rw','jobs_rw','audit_writer','warehouse','warehouse_reader','backup_reader','access_owner','sync_owner']) role
        cross join unnest($1::text[]) tables
        cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) privilege
        where has_table_privilege(role, tables, privilege)
          or case when privilege in ('SELECT','INSERT','UPDATE','REFERENCES')
            then has_any_column_privilege(role, tables, privilege) else false end
        order by role, tables, privilege`,
      [TABLES],
    );
    expect(rows).toEqual(
      ["api_rw", "backup_reader"].flatMap((role) =>
        ["record", "record_type", "record_version"].map((table) => ({
          role,
          table,
          privilege: "SELECT",
        })),
      ),
    );
  });

  it.each(
    TABLES.flatMap((table) => [
      `insert into ${table} select * from ${table} limit 1`,
      `update ${table} set ${table === "record" ? "narrow" : "fields"}='{}'`,
      `delete from ${table}`,
      `truncate ${table}`,
      `alter table ${table} add column planted text`,
      `alter table ${table} disable trigger all`,
      `drop table ${table} cascade`,
    ]),
  )("refuses api_rw: %s", async (sql) => {
    expect(await refusedAs(api, sql)).toMatchObject({
      code: INSUFFICIENT_PRIVILEGE,
    });
  });

  it.each([
    "update record_version set hidden=true",
    "delete from record_version",
    "update record set created_by='someone else'",
    "delete from record",
    "truncate record_version",
  ])(
    "refuses the owner too, so a version is never rewritten: %s",
    async (sql) => {
      await apply(
        api,
        author,
        randomUUID(),
        "create",
        "partner_receipt",
        { entity_key: randomUUID() },
        { text: "signed" },
      );
      expect(await refusedAs(owner, sql)).toMatchObject({
        code: INSUFFICIENT_PRIVILEGE,
        constraint: "record_insert_only",
      });
    },
  );

  it("grants record_apply to api_rw alone, as a definer with a pinned search_path, and no record function to public", async () => {
    const { rows } = await admin.query<{
      proname: string;
      owner: string;
      prosecdef: boolean;
      proconfig: string[] | null;
      callers: string[];
    }>(
      `select p.proname, pg_get_userbyid(p.proowner) as owner, p.prosecdef, p.proconfig,
          array(select r.rolname from pg_roles r
            where has_function_privilege(r.oid, p.oid, 'execute') and r.rolname<>'migrator'
              and not r.rolsuper and not starts_with(r.rolname,'pg_') order by r.rolname)::text[] as callers
        from pg_proc p where p.pronamespace='public'::regnamespace
          and p.proname in ('record_apply','record_fields_problem','record_refuse','record_version_check',
            'record_target_check','record_insert_only','record_audit_guard','record_days_complete')
        order by p.proname`,
    );
    expect(rows.find((row) => row.proname === "record_apply")).toEqual({
      proname: "record_apply",
      owner: "migrator",
      prosecdef: true,
      proconfig: ["search_path=pg_catalog, public"],
      callers: ["api_rw"],
    });
    // The deferred day check reads records as its owner, and nobody calls it.
    expect(rows.find((row) => row.proname === "record_days_complete")).toEqual({
      proname: "record_days_complete",
      owner: "migrator",
      prosecdef: true,
      proconfig: ["search_path=pg_catalog, public"],
      callers: [],
    });
    expect(rows).toHaveLength(8);
    const definers = ["record_apply", "record_days_complete"];
    for (const row of rows.filter((other) => !definers.includes(other.proname)))
      expect([row.proname, row.prosecdef, row.callers]).toEqual([
        row.proname,
        false,
        [],
      ]);
  });

  it("refuses record evidence in audit_event from any writer but record_apply", async () => {
    expect(
      await refusedAs(
        auditWriter,
        `insert into audit_event(principal_kind,principal_id,roles,via,request_id,action,resource_kind,resource_id,decision,status)
          values ('person','planted','{}','browser','${randomUUID()}','record_create','record','${randomUUID()}','allow','ok')`,
      ),
    ).toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
    expect(
      await refusedAs(
        api,
        "update audit_event set principal_id='planted' where resource_kind='record'",
      ),
    ).toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
    expect(
      await refusedAs(
        api,
        "delete from audit_event where resource_kind='record'",
      ),
    ).toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
  });
});

describe("record_apply", () => {
  it("writes the audit row and the record in one transaction, so a rollback leaves neither", async () => {
    const request = randomUUID();
    const key = randomUUID();
    await rolledBack(api, async (client) => {
      await apply(
        client,
        author,
        request,
        "create",
        "partner_note",
        { entity_key: key },
        { text: "inside" },
      );
      const { rows } = await client.query<{ count: number }>(
        "select count(*)::int as count from audit_event where request_id=$1",
        [request],
      );
      expect(rows[0]?.count).toBe(1);
    });
    expect(await auditRows(request)).toEqual([]);
    expect(await recordsAt("partner_note", key)).toBe(0);
  });

  it("leaves no audit row and no record when the fields or the audit row are refused", async () => {
    const key = randomUUID();
    const badFields = randomUUID();
    expect(
      (
        await failure(
          apply(
            api,
            author,
            badFields,
            "create",
            "partner_note",
            { entity_key: key },
            { text: "x", kind: "email" },
          ),
        )
      ).code,
    ).toBe(REFUSED);
    expect(await auditRows(badFields)).toEqual([]);
    const badAudit = randomUUID();
    expect(
      (
        await failure(
          api.query(
            `select record_apply('person',$1,'{}','nowhere',null,'session',$2,$3,'allow','create','partner_note',null,$4,$5)`,
            [
              author.id,
              author.session,
              badAudit,
              JSON.stringify({ entity_key: key }),
              JSON.stringify({ text: "x" }),
            ],
          ),
        )
      ).code,
    ).toBe("23514");
    expect(await auditRows(badAudit)).toEqual([]);
    expect(await recordsAt("partner_note", key)).toBe(0);
  });

  it("lets only the author add a version to an edit: own record, nobody to an edit: none record, and leaves edit: role to Cerbos", async () => {
    const note = await apply(
      api,
      author,
      randomUUID(),
      "create",
      "partner_note",
      { entity_key: randomUUID() },
      { text: "mine" },
    );
    for (const operation of ["edit", "hide"] as const) {
      const request = randomUUID();
      const error = await failure(
        apply(
          api,
          intruder,
          request,
          operation,
          "partner_note",
          { id: note.id },
          { text: "theirs" },
        ),
      );
      expect([error.code, detail(error).code]).toEqual([
        REFUSED,
        "records.edit_own",
      ]);
      expect(await auditRows(request)).toEqual([]);
    }
    expect(
      await apply(
        api,
        author,
        randomUUID(),
        "edit",
        "partner_note",
        { id: note.id },
        { text: "still mine" },
      ),
    ).toEqual({ id: note.id, version: 2 });

    const receipt = await apply(
      api,
      author,
      randomUUID(),
      "create",
      "partner_receipt",
      { entity_key: randomUUID() },
      { text: "signed" },
    );
    for (const operation of ["edit", "hide"] as const) {
      const error = await failure(
        apply(
          api,
          author,
          randomUUID(),
          operation,
          "partner_receipt",
          { id: receipt.id },
          { text: "changed" },
        ),
      );
      expect([error.code, detail(error).code]).toEqual([
        REFUSED,
        "records.edit_none",
      ]);
    }
    const { rows } = await owner.query<{ count: number }>(
      "select count(*)::int as count from record_version where record_id=$1",
      [receipt.id],
    );
    expect(rows[0]?.count).toBe(1);

    const { id: annotationId } = await apply(
      api,
      author,
      randomUUID(),
      "create",
      "annotation",
      {
        attach_metric: "net_sales",
        attach_from: "2026-03-01",
        attach_to: "2026-03-02",
      },
      { text: "sale" },
    );
    expect(
      await apply(
        api,
        colleague,
        randomUUID(),
        "edit",
        "annotation",
        { id: annotationId },
        { text: "longer sale" },
      ),
    ).toEqual({ id: annotationId, version: 2 });
  });
});

describe("the credential record_apply requires", () => {
  const SERVICE_APPLY = `select record_apply('service_account',$1,'{}','api',null,'api_key',$2,$3,'allow',$4,'partner_note',$5,$6,$7) as result`;

  /** A service account allowed API keys, and one key of it, live or revoked. */
  async function addApiKey(account: string, revoked: boolean): Promise<string> {
    await owner.query(
      "insert into service_account(name,api_keys_allowed) values ($1,true) on conflict (name) do nothing",
      [account],
    );
    const { rows } = await owner.query<{ id: string }>(
      `insert into service_account_api_key(account,slot,key_digest,created_by,expires_at,revoked_at)
        values ($1,$2,$3,'test',now()+interval '1 day',case when $4 then now() end) returning id`,
      [account, revoked ? 2 : 1, randomBytes(32).toString("hex"), revoked],
    );
    return rows[0]?.id ?? "";
  }

  function serviceApply(
    account: string,
    key: string,
    request: string,
    operation: "create" | "edit",
    id: string | null,
  ): Promise<{ id: string; version: number }> {
    return api
      .query<{ result: { id: string; version: number } }>(SERVICE_APPLY, [
        account,
        key,
        request,
        operation,
        id,
        JSON.stringify({ entity_key: randomUUID() }),
        JSON.stringify({ text: "from a service" }),
      ])
      .then(({ rows }) => rows[0]?.result ?? { id: "", version: 0 });
  }

  it("refuses a person id without that person's live session, and writes neither audit row nor record", async () => {
    for (const [id, session] of [
      [intruder.id, author.session],
      [author.id, null],
      ["nobody", author.session],
    ]) {
      const request = randomUUID();
      const key = randomUUID();
      const error = await failure(
        api.query(
          `select record_apply('person',$1,'{}','browser',null,'session',$2,$3,'allow','create','partner_note',null,$4,$5)`,
          [
            id,
            session,
            request,
            JSON.stringify({ entity_key: key }),
            JSON.stringify({ text: "forged" }),
          ],
        ),
      );
      expect(error).toMatchObject({
        code: INSUFFICIENT_PRIVILEGE,
        constraint: "record_principal_check",
      });
      expect(await auditRows(request)).toEqual([]);
      expect(await recordsAt("partner_note", key)).toBe(0);
    }
    const expired = await addRecordWriter(owner);
    await owner.query(
      "update session set expires_at=now()-interval '1 second' where id=$1",
      [expired.session],
    );
    const request = randomUUID();
    expect(
      await failure(
        apply(
          api,
          expired,
          request,
          "create",
          "partner_note",
          { entity_key: randomUUID() },
          { text: "late" },
        ),
      ),
    ).toMatchObject({ code: INSUFFICIENT_PRIVILEGE });
    expect(await auditRows(request)).toEqual([]);
  });

  it("writes for a service account's live key, and refuses its revoked key", async () => {
    const account = `records_service_${randomBytes(6).toString("hex")}`;
    const live = await addApiKey(account, false);
    const revoked = await addApiKey(account, true);
    expect(
      (await serviceApply(account, live, randomUUID(), "create", null)).version,
    ).toBe(1);
    const request = randomUUID();
    expect(
      await failure(serviceApply(account, revoked, request, "create", null)),
    ).toMatchObject({
      code: INSUFFICIENT_PRIVILEGE,
      constraint: "record_principal_check",
    });
    expect(await auditRows(request)).toEqual([]);
  });

  it("tells a service account from a person of the same id on an edit: own record", async () => {
    const note = await apply(
      api,
      author,
      randomUUID(),
      "create",
      "partner_note",
      { entity_key: randomUUID() },
      { text: "mine" },
    );
    const twin = await addApiKey(author.id, false);
    const error = await failure(
      serviceApply(author.id, twin, randomUUID(), "edit", note.id),
    );
    expect([error.code, detail(error).code]).toEqual([
      REFUSED,
      "records.edit_own",
    ]);
  });
});

describe("a type that changed after its records were written", () => {
  it("hides a record whose type has since gained a required field, and still refuses an edit without it", async () => {
    await rolledBack(admin, async (client) => {
      await client.query(
        `insert into record_type(name,entity,key,fields,edit,deployed_at)
          values ('grown_probe','partners.partner','partners.partner_id','[{"name":"text","type":"text","max":20}]','own',now())`,
      );
      await client.query("set local role api_rw");
      const kept = await apply(
        client,
        author,
        randomUUID(),
        "create",
        "grown_probe",
        { entity_key: "p1" },
        { text: "before" },
      );
      await client.query("reset role");
      await client.query(
        `update record_type set fields='[{"name":"text","type":"text","max":20},{"name":"due","type":"date","required":true}]'
          where name='grown_probe'`,
      );
      await client.query("set local role api_rw");
      await client.query("savepoint attempt");
      const error = await failure(
        apply(
          client,
          author,
          randomUUID(),
          "edit",
          "grown_probe",
          { id: kept.id },
          { text: "after" },
        ),
      );
      expect([error.code, detail(error)]).toMatchObject([
        REFUSED,
        { code: "records.field_required", field: "due" },
      ]);
      await client.query("rollback to savepoint attempt");
      expect(
        await apply(
          client,
          author,
          randomUUID(),
          "hide",
          "grown_probe",
          { id: kept.id },
          null,
        ),
      ).toEqual({ id: kept.id, version: 2 });
    });
  });
});
