/**
 * What an assistant asks to write to our own records: the approval saves it in the
 * transaction that marks the request, so it is saved once and as it was shown.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { budgetBatchFixture } from "../../test/budget-batches.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { noLimit } from "../../test/no-limit.js";
import { datasetAttributes } from "../../test/project-catalog.js";
import { publishRecordRowPolicy } from "../../test/records.js";
import { createAuthorizer } from "../access/authorize.js";
import type { CatalogAction } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createActionService } from "./actions.js";
import { createAssistantConnections } from "./assistant-connections.js";
import type { RequestView } from "./assistant-request-shapes.js";
import {
  type AssistantRequests,
  createAssistantRequests,
} from "./assistant-requests.js";
import type { Connection } from "./connections.js";
import { endGrant } from "./connections.js";
import type { DatasetCatalog, QueryService } from "./query.js";
import { createRecordStore } from "./record-store.js";
import { createRecordService } from "./records.js";
import { notFound, ServiceError } from "./service-error.js";

const fixture = budgetBatchFixture();
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
beforeAll(() => fixture.setup());
beforeEach(() => fixture.owner.query("delete from assistant_request"));
afterAll(async () => {
  await fixture.owner.query("delete from assistant_request");
  await auditPool.end();
  await fixture.close();
});

const requests = createAssistantRequests({
  pool: fixture.api,
  audit: createAuditLog(auditPool, fixture.api),
  logger,
  authorizer: createAuthorizer(cerbosUrl()),
  catalog: {
    names: () => ["orders"],
    attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
  },
  pages: {
    actions: fixture.actions,
    connections: [],
    record_types: fixture.types,
  },
  apps: [],
  access: {
    mayAsk: () => Promise.resolve(null),
    toolOf: () => ({ switches: ["records"], about: "Our records" }),
  } as never,
  press: fixture.service.forRequest,
  status: fixture.service.status,
  history: () => Promise.reject(notFound("record_type_not_found")),
  digestKey: Buffer.alloc(32, 3),
  baseUrl: new URL("https://metrics.example.com"),
  most: 20,
  calls: noLimit,
});
const [setBudget] = fixture.actions;
async function asked(raw: unknown) {
  if (setBudget === undefined) throw new Error("no action");
  const person = fixture.principal();
  const mb: Principal = {
    ...person,
    // The command line writes on the session it was signed in from.
    ...(person.connection?.kind === "session" && {
      sid: person.connection.id,
    }),
    via: "api",
    client_id: "mb-cli",
    connection: {
      kind: "oauth",
      id: "mb-cli",
      sessionId: null,
      issuedAt: 0,
      expiresAt: 0,
    },
  };
  const answer = await requests.ask(
    mb,
    randomUUID(),
    setBudget,
    raw,
    new Date(),
  );
  expect(answer).toMatchObject({ status: "waiting", record: null });
  return answer.request?.id ?? "";
}
const shownOf = async (id: string) =>
  (await requests.read(fixture.principal(), randomUUID(), id)) as RequestView;
const approve = async (id: string, digest: string | undefined) =>
  requests.approve(
    fixture.principal(),
    randomUUID(),
    id,
    digest ?? "",
    new Date(),
  );

it("shows each target with what it holds now, and saves the batch once", async () => {
  const items = [fixture.item("100", "03"), fixture.item("200", "04")];
  const before = await fixture.count();
  const id = await asked({ items });
  expect(await fixture.count()).toBe(before);
  const { shown, asked_by } = await shownOf(id);
  expect(asked_by).toMatchObject({ kind: "cli", name: "mb" });
  expect(shown?.periods).toMatchObject([
    { metric: fixture.sales, old: null, new: "100" },
    { metric: fixture.sales, old: null, new: "200" },
  ]);
  const both = await Promise.all([
    approve(id, shown?.digest),
    approve(id, shown?.digest),
  ]);
  expect(both.map(({ answered }) => answered).sort()).toEqual([false, true]);
  expect(await fixture.count()).toBe(before + 2);
});

it("answers the same command again with the request that waits, which has no press_id", async () => {
  const item = fixture.item("500", "02");
  const id = await asked(item);
  expect(await asked(item)).toBe(id);
  expect(await asked(fixture.item("501", "02"))).not.toBe(id);
  const { rows } = await fixture.owner.query<{ waiting: number }>(
    "select count(*)::int as waiting from assistant_request where state='waiting'",
  );
  expect(rows[0]?.waiting).toBe(2);
});

it("saves nothing where a target was set by somebody else meanwhile", async () => {
  const id = await asked({ items: [fixture.item("100", "05")] });
  const { shown } = await shownOf(id);
  await fixture.service.run(
    fixture.principal(),
    randomUUID(),
    "set_budget",
    { items: [fixture.item("150", "05")] },
    false,
  );
  const before = await fixture.count();
  const answer = await approve(id, shown?.digest);
  expect(answer.answered).toBe(false);
  expect(answer.request.shown).toMatchObject({
    changed: ["targets"],
    periods: [{ old: "150", new: "100" }],
  });
  expect(await fixture.count()).toBe(before);
  expect((await approve(id, answer.request.shown?.digest)).answered).toBe(true);
});

it("saves one new target, and declines another", async () => {
  const id = await asked(fixture.item("300", "06"));
  const { shown } = await shownOf(id);
  expect(shown).toMatchObject({
    metric: fixture.sales,
    fields: [{ name: "value", value: "300" }],
  });
  const before = await fixture.count();
  expect(await approve(id, shown?.digest)).toMatchObject({
    answered: true,
    request: { state: "approved", sent: { id: null, status: "done" } },
  });
  expect(await fixture.count()).toBe(before + 1);
  const other = await asked(fixture.item("400", "07"));
  expect(
    await requests.decline(fixture.principal(), randomUUID(), other),
  ).toMatchObject({ answered: true, request: { state: "declined" } });
  expect(await fixture.count()).toBe(before + 1);
});

/**
 * With the real records behind it: what a person reads of the record or the period, and
 * what becomes of the request once they may read it no more.
 */
describe("what the page says of a record", () => {
  const DIGEST = "b".repeat(64);
  const writes: CatalogAction = {
    name: "write_note",
    label: "Change a note",
    roles: ["account_manager"],
    assistants: "ask",
    entity: "partners.partner",
    fields: [
      { name: "text", type: "text", required: true, max: 20 },
      { name: "kind", type: "choice", options: ["call", "visit", "contract"] },
    ],
    target: { records: "partner_note" },
  };
  const targets: CatalogAction = {
    ...(setBudget as CatalogAction),
    assistants: "ask",
  };
  const actions = [writes, targets];
  /** The keys of the partners that the person's row rule lets through. */
  let mine: string[];
  /** Whether the metric's own value is withheld from the person by its tag. */
  let masked: boolean;
  let reads: boolean;
  const real = createAuthorizer(cerbosUrl());
  const catalog: DatasetCatalog = {
    names: () => ["orders", "partners"],
    attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
    semanticSourceDigest: DIGEST,
    rowRules: (dataset) =>
      dataset === "partners"
        ? [{ field: "partners.region", attribute: "markets" }]
        : [],
  };
  const metricReading = vi.fn(() =>
    Promise.resolve({
      refusal: masked
        ? new ServiceError(403, "masked_field_use", "Withheld.", undefined, {
            value: "cost",
          })
        : null,
    }),
  );
  const queries = {
    queryDataset: vi.fn(
      (
        _principal: Principal,
        { input }: { input: { filters: { values: string[] }[] } },
      ) =>
        Promise.resolve({
          has_more: false,
          next_cursor: null,
          columns: [{ name: "entity_key", semantic_type: "text" }],
          result: {
            fields: ["entity_key"],
            records: (input.filters[0]?.values ?? [])
              .filter((key) => mine.includes(key))
              .map((key) => [key]),
          },
          masked_fields: [],
        }),
    ),
    metricReading,
  } as unknown as Pick<QueryService, "queryDataset" | "metricReading">;
  const audit = createAuditLog(auditPool, fixture.api);
  const store = createRecordStore(fixture.api, real, {
    actions,
    record_types: fixture.types,
  });
  const records = createRecordService({
    store,
    authorizer: real,
    catalog,
    recordTypes: fixture.types,
    pool: fixture.api,
    queries,
    audit,
  });
  const press = createActionService({
    assistants: { ask: (...asked) => all.ask(...asked) },
    pool: fixture.api,
    logger,
    authorizer: real,
    audit,
    actions,
    recordTypes: fixture.types,
    records: store,
    limiter: noLimit,
    queries,
    catalog,
  });
  const all: AssistantRequests = createAssistantRequests({
    pool: fixture.api,
    audit,
    logger,
    authorizer: real,
    catalog,
    queries,
    pages: { actions, connections: [], record_types: fixture.types },
    apps: [],
    access: {
      mayAsk: () => Promise.resolve(null),
      toolOf: () => ({ switches: ["@records"], about: "Records" }),
    } as never,
    press: press.forRequest,
    status: press.status,
    history: (...asked) =>
      reads
        ? records.history(...asked)
        : Promise.reject(notFound("record_type_not_found")),
    digestKey: Buffer.alloc(32, 4),
    baseUrl: new URL("https://metrics.example.com"),
    most: 20,
    calls: noLimit,
  });
  const me = (): Principal => ({
    ...fixture.principal(),
    roles: [...fixture.principal().roles, "account_manager"],
    attributes: { markets: ["DK"] },
  });
  const client = `assistant_${randomUUID()}`;
  const claude = (): Principal => ({
    ...me(),
    via: "mcp",
    client_id: client,
    connection: {
      kind: "oauth",
      id: client,
      sessionId: null,
      issuedAt: 0,
      expiresAt: 0,
    },
  });
  /** Connected anew, with records switched on. */
  const connect = async () => {
    const { owner } = fixture;
    await owner.query("delete from oauth_consent where client_id=$1", [client]);
    await owner.query(
      `insert into oauth_consent(id,client_id,user_id,scopes,created_at,updated_at)
         values($1,$1,$2,'{apps:use}',now() at time zone 'utc',now() at time zone 'utc')`,
      [client, me().id],
    );
    // Its grant is live by a refresh token, and by no browser session.
    await owner.query("delete from oauth_refresh_token where client_id=$1", [
      client,
    ]);
    await owner.query(
      `insert into oauth_refresh_token(id,token,client_id,user_id,scopes,created_at,expires_at,auth_time)
         values($1,$1,$2,$3,'{apps:use}',now() at time zone 'utc',now() at time zone 'utc'+interval '1 day',now() at time zone 'utc')`,
      [randomUUID(), client, me().id],
    );
    await owner.query(
      "insert into assistant_choice(consent_id,app,level) values($1,'@records','ask')",
      [client],
    );
  };
  let restore: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    const { owner } = fixture;
    await owner.query(
      "insert into oauth_client(id,client_id,name,redirect_uris,scopes) values($1,$1,'Claude','{}','{apps:use}')",
      [client],
    );
    await owner.query(
      `insert into catalog_node(id,kind,layer,name,label,datasets,attrs) values
         ('dimension:partners.partner','dimension','semantic','partner',null,array['partners'],'{"type":"text"}'),
         ('dimension:partners.partner_id','dimension','semantic','partner_id',null,array['partners'],'{"type":"text","primary_key":true}'),
         ('dimension:orders.country','dimension','semantic','country','Ship country',array['orders'],'{"type":"text"}'),
         ('dbt_column:partners.partner','dbt_column','mart','partner',null,array['partners'],'{}'),
         ('dbt_column:partners.partner_id','dbt_column','mart','partner_id',null,array['partners'],'{}')
       on conflict(id) do update set datasets=excluded.datasets,attrs=excluded.attrs,label=excluded.label`,
    );
    await owner.query(
      `insert into catalog_edge(child_id,parent_id,level,edge_type)
         select 'dimension:partners.'||c,'dbt_column:partners.'||c,'column','reads' from unnest(array['partner','partner_id']) c
       on conflict do nothing`,
    );
    await owner.query(
      `update catalog_node set attrs=attrs||'{"values":{"breakdowns":{"country":"orders.country"}}}' where id=$1`,
      [`metric:orders.${fixture.sales}`],
    );
    restore = await publishRecordRowPolicy(owner, "partners", DIGEST);
  });
  beforeEach(async () => {
    mine = ["P-1", "P-2"];
    masked = false;
    reads = true;
    await connect();
  });
  afterAll(async () => {
    const { owner } = fixture;
    await owner.query("delete from assistant_request");
    await owner.query("delete from oauth_client where client_id=$1", [client]);
    await owner.query(
      "delete from catalog_edge where child_id like 'dimension:partners.%'",
    );
    await owner.query(
      "delete from catalog_node where id like 'dimension:partners.%' or id like 'dbt_column:partners.%' or id='dimension:orders.country'",
    );
    await restore?.();
  });

  const noted = async (key: string, text: string) => {
    const { record } = await press.run(
      me(),
      randomUUID(),
      writes.name,
      { entity_key: key, fields: { text, kind: "visit" } },
      false,
    );
    return record?.id ?? "";
  };
  const ask = async (action: CatalogAction, raw: unknown) => {
    const answer = await press.run(
      claude(),
      randomUUID(),
      action.name,
      raw,
      false,
    );
    expect(answer.status).toBe("waiting");
    return answer.request?.id ?? "";
  };
  const view = async (id: string) =>
    (await all.read(me(), randomUUID(), id)) as RequestView;
  const answer = (id: string, { shown }: RequestView) =>
    all.approve(me(), randomUUID(), id, shown?.digest ?? "", new Date());
  /** What a person reads of it, and no digest. */
  const page = async (action: CatalogAction, raw: unknown) => {
    const { label, key, shown } = await view(await ask(action, raw));
    if (shown === undefined) throw new Error("nothing is shown");
    return { label, key, shown: { ...shown, digest: "" } };
  };
  const versions = async (id: string) =>
    (
      await fixture.owner.query<{ hidden: boolean; fields: object }>(
        "select hidden,fields from record_version where record_id=$1 order by version",
        [id],
      )
    ).rows;

  it("says which record is hidden or changed, and hides that one", async () => {
    const [one, other] = [
      await noted("P-1", "Call them"),
      await noted("P-2", "Visit"),
    ];
    const hide = await page(writes, { record_id: one, hide: true });
    expect(hide).toMatchObject({
      key: "P-1",
      shown: {
        deletes: "hide",
        record: {
          word: "partner note",
          key: "P-1",
          fields: expect.arrayContaining([
            expect.objectContaining({ name: "text", value: "Call them" }),
          ]) as unknown,
        },
      },
    });
    expect(hide).not.toEqual(
      await page(writes, { record_id: other, hide: true }),
    );
    const edit = await page(writes, {
      record_id: one,
      fields: { text: "Done" },
    });
    expect(edit.shown).toMatchObject({
      texts: [{ name: "text", text: "Done", from: "Call them" }],
      fields: [{ name: "kind", value: null, from: "visit" }],
    });
    expect(edit).not.toEqual(
      await page(writes, { record_id: other, fields: { text: "Done" } }),
    );
    const id = await ask(writes, { record_id: one, hide: true });
    expect((await answer(id, await view(id))).answered).toBe(true);
    expect((await versions(one)).map(({ hidden }) => hidden)).toEqual([
      false,
      true,
    ]);
    expect(await versions(other)).toHaveLength(1);
  });

  it("says what a target takes the place of, and changes that one", async () => {
    const { record } = await press.run(
      me(),
      randomUUID(),
      targets.name,
      fixture.item("300", "11"),
      false,
    );
    const id = await ask(targets, fixture.item("350", "11"));
    const now = await view(id);
    expect(now.shown?.periods).toMatchObject([
      { change: "set", old: "300", new: "350" },
    ]);
    expect((await answer(id, now)).answered).toBe(true);
    expect((await versions(record?.id ?? "")).at(-1)?.fields).toMatchObject({
      value: 350,
    });
  });

  it("lists nothing about a record that somebody hid meanwhile", async () => {
    const one = await noted("P-1", "Call them");
    const id = await ask(writes, { record_id: one, fields: { text: "Done" } });
    const listed = async () =>
      (await all.mine(me(), randomUUID())).requests.map((each) => each.id);
    expect(await listed()).toContain(id);
    await press.run(
      me(),
      randomUUID(),
      writes.name,
      { record_id: one, hide: true },
      false,
    );
    expect(await listed()).not.toContain(id);
    expect((await view(id)).state).toBe("not_allowed");
  });

  it("saves an edit as the page said it: what was emptied there is gone", async () => {
    const one = await noted("P-1", "Call them");
    const id = await ask(writes, { record_id: one, fields: { text: "Done" } });
    expect((await answer(id, await view(id))).answered).toBe(true);
    expect((await versions(one)).at(-1)?.fields).toEqual({ text: "Done" });
  });

  it("says the period of a target, what narrows it, and that it fills a closed one", async () => {
    const one = fixture.item("100", "08", fixture.sales, { country: "DK" });
    const said = await page(targets, one);
    expect(said.shown.periods).toEqual([
      {
        metric: fixture.sales,
        from: one.attach_from,
        to: one.attach_to,
        grain: "month",
        narrow: [{ dimension: "country", label: "Ship country", value: "DK" }],
        change: "set",
        old: null,
        new: "100",
        backfill: false,
      },
    ]);
    expect(said).not.toEqual(
      await page(targets, { ...one, narrow: { country: "SE" } }),
    );
    expect(said).not.toEqual(
      await page(targets, fixture.item("100", "09", fixture.sales, one.narrow)),
    );
    const last = new Date();
    last.setUTCDate(0);
    const day = last.toISOString().slice(0, 10);
    const closed = {
      ...one,
      attach_from: `${day.slice(0, 8)}01`,
      attach_to: day,
    };
    const batch = async (items: object[], more: object = {}) =>
      (await page(targets, { items, ...more })).shown.periods.map(
        ({ from, backfill }) => [from, backfill],
      );
    expect(await batch([one])).toEqual([[one.attach_from, false]]);
    expect(await batch([one, closed], { backfill: true })).toEqual([
      [one.attach_from, false],
      [closed.attach_from, true],
    ]);
  });

  it("takes no approval where the person may change the record and not read it", async () => {
    const one = await noted("P-1", "Call them");
    const id = await ask(writes, { record_id: one, hide: true });
    const before = await view(id);
    reads = false;
    expect(await view(id)).toMatchObject({
      state: "not_allowed",
      label: null,
      key: null,
    });
    expect(await answer(id, before)).toMatchObject({
      answered: false,
      request: { state: "not_allowed" },
    });
    expect(await versions(one)).toHaveLength(1);
    // And nobody is asked for one like it.
    await expect(
      ask(writes, { record_id: one, fields: { text: "Done" } }),
    ).rejects.toMatchObject({ code: "assistants.record_unreadable" });
  });

  it("names nothing in a list whose page is closed: the row rule, and the metric's tag", async () => {
    await fixture.owner.query(
      "delete from audit_event where resource_kind='assistant_request' and principal_id=$1",
      [me().id],
    );
    const one = await noted("P-1", "Call them");
    const note = await ask(writes, { record_id: one, hide: true });
    const target = await ask(targets, fixture.item("100", "10"));
    const connections = createAssistantConnections({
      pool: fixture.api,
      access: {
        tools: [],
        labelOf: (name) => name,
        verdicts: () => Promise.resolve([]),
      },
      choices: { switches: () => Promise.resolve([]) },
      catalog: { forPrincipal: () => ({}) as never },
      pages: { pages: [], actions, connections: [] },
      openPages: () => Promise.resolve(new Set()),
      requests: all,
      logger,
    });
    // The list is what Alerts shows and what the bell counts.
    const named = async () => {
      const { requests: waiting } = await all.mine(me(), randomUUID());
      const [mine_] = await connections.own(me(), [
        {
          id: `consent_${client}`,
          kind: "oauth_client",
          client: { id: client, name: "Claude" },
          scopes: ["apps:use"],
        } as unknown as Connection,
      ]);
      return {
        waiting: new Set(waiting.map(({ id }) => id)),
        did: mine_?.recent?.map(({ what }) => what),
        open: [(await view(note)).state, (await view(target)).state],
      };
    };
    const noteDid = "Asked to change a note P-1";
    const targetDid = "Asked to set budget";
    expect(await named()).toEqual({
      waiting: new Set([note, target]),
      did: [targetDid, noteDid],
      open: ["waiting", "waiting"],
    });
    mine = ["P-2"];
    expect(await named()).toEqual({
      waiting: new Set([target]),
      did: [targetDid, "Used an app"],
      open: ["not_allowed", "waiting"],
    });
    masked = true;
    expect(await named()).toEqual({
      waiting: new Set(),
      did: ["Used an app", "Used an app"],
      open: ["not_allowed", "not_allowed"],
    });
  });

  it("asks once for each entity and each metric, however many wait", async () => {
    for (const month of ["01", "02", "03"])
      await ask(targets, fixture.item("100", month));
    for (const key of ["P-1", "P-2"])
      await ask(writes, { entity_key: key, fields: { text: "Hello" } });
    vi.mocked(queries.queryDataset).mockClear();
    metricReading.mockClear();
    expect((await all.mine(me(), randomUUID())).requests).toHaveLength(5);
    expect(metricReading).toHaveBeenCalledTimes(1);
    expect(queries.queryDataset).toHaveBeenCalledTimes(1);
  });

  it("beside a lower choice or a disconnect it is saved once or it is over", async () => {
    const lower = async (level: string) => {
      const db = await fixture.api.connect();
      try {
        await db.query("begin");
        if (level === "gone") {
          await db.query('select id from "user" where id=$1 for update', [
            me().id,
          ]);
          await endGrant(db, {
            userId: me().id,
            clientId: client,
            sessionId: null,
          });
        } else {
          await db.query(
            "select id from oauth_consent where user_id=$1 and client_id=$2 order by created_at desc,id for update",
            [me().id, client],
          );
          await db.query("delete from assistant_choice where consent_id=$1", [
            client,
          ]);
        }
        await db.query("commit");
      } catch (cause) {
        await db.query("rollback");
        throw cause;
      } finally {
        db.release();
      }
    };
    for (let round = 0; round < 24; round += 1) {
      await connect();
      const one = await noted("P-1", "Call them");
      const id = await ask(writes, { record_id: one, hide: true });
      const shown = await view(id);
      const how = round % 2 === 0 ? "lower" : "gone";
      const [approved] = await Promise.all([
        answer(id, shown),
        new Promise((resolve) =>
          setTimeout(resolve, round * 3 * Math.random()),
        ).then(() => lower(how)),
      ]);
      expect(await versions(one)).toHaveLength(approved.answered ? 2 : 1);
      const { rows } = await fixture.owner.query<{ state: string }>(
        "select state from assistant_request where id=$1",
        [id],
      );
      expect(rows[0]?.state).toBe(
        approved.answered ? "approved" : how === "gone" ? "gone" : "waiting",
      );
    }
    // Lowered before the lock and after every question: held back there, and not later.
    await connect();
    const one = await noted("P-1", "Call them");
    const id = await ask(writes, { record_id: one, hide: true });
    await lower("lower");
    const { rows } = await fixture.api.query<{ outcome: string }>(
      "select public.assistant_request_answer($1,$2,true,null,$3,$4) as outcome",
      [id, me().id, one, ["@records"]],
    );
    expect(rows[0]?.outcome).toBe("choice");
  }, 180_000);
});
