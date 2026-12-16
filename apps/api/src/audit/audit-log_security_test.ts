import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { createCliDatabase, roleUrl } from "../../test/database.js";
import { sha256 } from "../services/audit-name.js";
import {
  type AuditEvent,
  type AuditLog,
  AuditUnavailable,
  batchedAuditLog,
  createAuditLog,
  recordEach,
  withLeading,
} from "./audit-log.js";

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

it("digests a credential in one filter value and keeps the filters around it", async () => {
  const token = `mb_dl_${randomUUID().replaceAll("-", "")}`;
  const requestId = randomUUID();
  requests.push(requestId);
  const filter = { field: "orders.note", operator: "is" };
  const behind = (value: string) => ({
    metric: "sales",
    part: "sales",
    filters: [{ ...filter, values: ["ordinary", value] }],
  });
  await audit.record({
    principal: {
      kind: "person",
      id: "rows-reader",
      via: "api",
      roles: [],
      attributes: {},
      client_id: null,
    },
    requestId,
    action: "query",
    resource: { kind: "dataset", id: "shop" },
    decision: "allow",
    status: "ok",
    rowsBehind: behind(token),
  });
  const { rows } = await reader.query<{ after: unknown }>(
    "select after from audit_event where request_id = $1",
    [requestId],
  );
  expect(rows).toEqual([{ after: { rows_behind: behind(sha256(token)) } }]);
});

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
    // A read of secrets has no row here, so it is refused and not cut short.
    const secrets = randomUUID();
    for (const action of ["list_secrets", "read_secret_hints"])
      await expect(
        log.record({
          ...base,
          requestId: secrets,
          action,
          resource: { kind: "secret", id: "section" },
          secrets: { commit: "a".repeat(40), positions: [1] },
        }),
      ).rejects.toThrow("An impersonated read cannot hold secrets");
    const { rows } = await owner.query<{
      request_id: string;
      after: unknown;
      actor_person_id: string;
      impersonation_id: string;
    }>(
      "select request_id, after, actor_person_id, impersonation_id from audit_event where request_id = any($1::uuid[])",
      [[plain, tagged, secrets]],
    );
    expect(rows).toHaveLength(2);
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

// A query's link row and its decision row go in one statement
// (withLeading, recordAll): the same rows record() writes, in the order
// given, all of them or none.
describe("rows written together", () => {
  const principal = {
    kind: "person" as const,
    id: "audit-together",
    roles: ["viewer"],
    attributes: {},
    via: "browser" as const,
    client_id: null,
    sid: "session-1",
  };
  const COLUMNS =
    "principal_kind,principal_id,via,client_id,session_id,request_id,action,resource_kind,resource_id,decision,reason,dataset,metrics,aql_hash,sql_hash,rows,bytes,duration_ms,status,error,roles,preview_actor_id,after";
  const rowsOf = async (ids: string[]) =>
    (
      await reader.query<Record<string, unknown>>(
        `select ${COLUMNS} from audit_event where request_id=any($1::uuid[]) order by id`,
        [ids],
      )
    ).rows;
  const events = (parent: string, child: string): AuditEvent[] => [
    {
      principal,
      requestId: parent,
      action: "link_query",
      resource: { kind: "query_request", id: child },
      decision: "allow",
      status: "linked",
    },
    {
      principal,
      requestId: child,
      action: "query",
      resource: { kind: "dataset", id: "ecommerce_sales" },
      dataset: "ecommerce_sales",
      decision: "allow",
      status: "decided",
      metrics: ["total_net_sales_excl_vat"],
      masking: { unmasked: ["pii"], masked: [] },
    },
  ];

  it("writes the rows record() writes, in order, in one statement", async () => {
    const [oneParent, oneChild, allParent, allChild] = Array.from(
      { length: 4 },
      () => randomUUID(),
    ) as [string, string, string, string];
    requests.push(oneParent, oneChild, allParent, allChild);
    for (const event of events(oneParent, oneChild)) await audit.record(event);
    const statements: string[] = [];
    const counting = createAuditLog(
      new Proxy(writer, {
        get(target, name, receiver) {
          if (name !== "query")
            return Reflect.get(target, name, receiver) as unknown;
          return (text: string, values: unknown[]) => {
            statements.push(text);
            return target.query(text, values);
          };
        },
      }),
      accessPool,
    );
    const log = withLeading(counting, events(allParent, allChild)[0]);
    const decided = events(allParent, allChild)[1];
    if (decided === undefined) throw new Error("no decision event");
    await log.record(decided);
    await log.flush();
    expect(statements).toHaveLength(1);
    const swap = (row: Record<string, unknown>) => ({
      ...row,
      request_id:
        row.request_id === allParent
          ? oneParent
          : row.request_id === allChild
            ? oneChild
            : row.request_id,
      resource_id: row.resource_id === allChild ? oneChild : row.resource_id,
    });
    const one = await rowsOf([oneParent, oneChild]);
    const together = (await rowsOf([allParent, allChild])).map(swap);
    expect(one).toHaveLength(2);
    expect(together).toEqual(one);
  });

  it("writes none of them when one row is refused", async () => {
    const parent = randomUUID();
    const child = randomUUID();
    requests.push(parent, child);
    const [link, decided] = events(parent, child);
    if (link === undefined || decided === undefined)
      throw new Error("no event");
    const refused = withLeading(audit, link).record({
      ...decided,
      // The table's check constraint refuses any other decision.
      decision: "maybe" as "allow",
    });
    await expect(refused).rejects.toBeInstanceOf(AuditUnavailable);
    expect(await rowsOf([parent, child])).toEqual([]);
  });

  it("writes the leading row alone when nothing follows it, and only once", async () => {
    const parent = randomUUID();
    const child = randomUUID();
    requests.push(parent, child);
    const [link] = events(parent, child);
    const log = withLeading(audit, link);
    await log.flush();
    await log.flush();
    const rows = await rowsOf([parent, child]);
    expect(rows.map((row) => row.action)).toEqual(["link_query"]);
  });

  it("writes a begun row before every later row, and written() waits for it", async () => {
    const parent = randomUUID();
    const child = randomUUID();
    requests.push(parent, child);
    const [link, decided] = events(parent, child);
    if (link === undefined || decided === undefined)
      throw new Error("no event");
    // The begun write is held until released, so a later row cannot pass it.
    const { promise: held, resolve: release } =
      Promise.withResolvers<undefined>();
    const slow: AuditLog = {
      record: (event) => audit.record(event),
      async recordAll(rows) {
        await held;
        await recordEach(audit, rows);
      },
    };
    const log = withLeading(slow, link);
    log.begin(decided);
    let committed = false;
    const waited = log.written().then(() => {
      committed = true;
    });
    const later = log.record({
      ...decided,
      decision: "deny",
      reason: "row_scope_unavailable",
      status: "not_found",
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(committed).toBe(false);
    expect(await rowsOf([parent, child])).toEqual([]);
    release(undefined);
    await Promise.all([waited, later]);
    const rows = await rowsOf([parent, child]);
    expect(rows.map((row) => [row.action, row.status])).toEqual([
      ["link_query", "linked"],
      ["query", "decided"],
      ["query", "not_found"],
    ]);
  });

  it("fails written() and every later row when a begun row is refused, writing none of them", async () => {
    const parent = randomUUID();
    const child = randomUUID();
    requests.push(parent, child);
    const [link, decided] = events(parent, child);
    if (link === undefined || decided === undefined)
      throw new Error("no event");
    const log = withLeading(audit, link);
    log.begin({ ...decided, decision: "maybe" as "allow" });
    await expect(log.written()).rejects.toBeInstanceOf(AuditUnavailable);
    await expect(
      log.record({ ...decided, decision: "deny", status: "not_found" }),
    ).rejects.toBeInstanceOf(AuditUnavailable);
    expect(await rowsOf([parent, child])).toEqual([]);
  });

  // A page read's queries share one batched log (query.ts readLog): its rows
  // go in a few inserts, and a failed insert refuses the whole read.
  describe("a read's batched log", () => {
    /** The audit log over `writer`, each statement counted and the first held until released. */
    const counted = (hold?: Promise<undefined>) => {
      const statements: number[] = [];
      let first = true;
      const log = createAuditLog(
        new Proxy(writer, {
          get(target, name, receiver) {
            if (name !== "query")
              return Reflect.get(target, name, receiver) as unknown;
            return async (text: string, values: unknown[]) => {
              statements.push(values.length / 24);
              if (first && hold) {
                first = false;
                await hold;
              }
              return target.query(text, values);
            };
          },
        }),
        accessPool,
      );
      return { log, statements };
    };

    it("writes the rows recorded in one turn in one insert, and starts the next turn's insert without waiting for it", async () => {
      const ids = Array.from({ length: 8 }, () => randomUUID());
      requests.push(...ids);
      const { promise: hold, resolve: release } =
        Promise.withResolvers<undefined>();
      const { log, statements } = counted(hold);
      const batched = batchedAuditLog(log);
      const pair = (at: number) =>
        batched.recordAll?.(events(ids[at] ?? "", ids[at + 1] ?? "")) ??
        Promise.reject(new Error("no recordAll"));
      // Two queries' link and decision rows in one turn: one insert.
      const first = [pair(0), pair(2)];
      let firstSettled = 0;
      for (const each of first)
        void each.finally(() => {
          firstSettled += 1;
        });
      await new Promise((resolve) => setImmediate(resolve));
      expect(statements).toEqual([4]);
      // Recorded while the first is held: their own insert, at once.
      const next = [pair(4), pair(6)];
      await Promise.all(next);
      expect(statements).toEqual([4, 4]);
      const written = await rowsOf(ids);
      expect(written.map((row) => row.request_id)).toEqual(ids.slice(4));
      // No caller is answered while the insert holding its rows is held.
      expect(firstSettled).toBe(0);
      release(undefined);
      await Promise.all(first);
      expect(statements).toEqual([4, 4]);
      const rows = await rowsOf(ids);
      expect(rows.map((row) => row.request_id).sort()).toEqual([...ids].sort());
    });

    it("refuses every caller of a failed insert and every row recorded after it, writing none of them", async () => {
      const ids = Array.from({ length: 6 }, () => randomUUID());
      requests.push(...ids);
      const { log, statements } = counted();
      const batched = batchedAuditLog(log);
      const [link, decided] = events(ids[0] ?? "", ids[1] ?? "");
      if (link === undefined || decided === undefined)
        throw new Error("no event");
      const good = batched.recordAll?.(events(ids[2] ?? "", ids[3] ?? ""));
      // The table's check constraint refuses any other decision.
      const bad = batched.recordAll?.([
        link,
        { ...decided, decision: "maybe" as "allow" },
      ]);
      await expect(good).rejects.toBeInstanceOf(AuditUnavailable);
      await expect(bad).rejects.toBeInstanceOf(AuditUnavailable);
      await expect(
        batched.record({ ...decided, requestId: ids[4] ?? "" }),
      ).rejects.toBeInstanceOf(AuditUnavailable);
      expect(statements).toEqual([4]);
      expect(await rowsOf(ids)).toEqual([]);
    });
  });
});
