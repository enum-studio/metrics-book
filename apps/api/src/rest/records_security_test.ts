import { datasetAttributes } from "../../test/project-catalog.js";
import { noLimit } from "../../test/no-limit.js";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { z } from "zod";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import {
  BASE,
  body,
  build,
  enrolled,
  from,
  migrator,
  pool,
  signIn,
} from "../../test/service-account.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { provenValues } from "../../test/metric-values-proof.js";
import { logger } from "../../test/log-sink.js";
import {
  addRecordWriter,
  budgetType,
  publishRecordRowPolicy,
  RECORD_ACTIONS,
  RECORD_TYPES,
} from "../../test/records.js";
import { createApp } from "../app.js";
import { invalidName } from "../services/audit-name.js";
import {
  type Authorizer,
  AuthorizerUnavailable,
  createAuthorizer,
} from "../access/authorize.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import { type AuditLog, createAuditLog } from "../audit/audit-log.js";
import { deployRecordTypes } from "../db/migrate.js";
import type { Principal } from "../access/principal.js";
import { createRecordStore, recordProblem } from "../services/record-store.js";
import {
  createRecordAdmission,
  createRecordService,
  metricNotesOf,
  recordReadLimiter,
  wordedForApp,
} from "../services/records.js";
import { createActionService } from "../services/actions.js";
import type {
  CatalogAction,
  CatalogRecordType,
  ProjectApp,
} from "../access/page-catalog.js";
import { maskCell, maskingKey, tagPolicy } from "../services/masking.js";
import { rowScopeFingerprint } from "../services/row-scope.js";
import {
  type DatasetCatalog,
  type QueryService,
  ServiceError,
} from "../services/query.js";

const real = createAuthorizer(cerbosUrl());
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const audit = createAuditLog(auditPool, pool);
const store = createRecordStore(pool, real, {
  actions: RECORD_ACTIONS,
  record_types: RECORD_TYPES,
});
const open: DatasetCatalog = {
  names: () => ["partners", "orders"],
  attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
};
const restrictedPartners: DatasetCatalog = {
  names: () => ["partners", "orders"],
  attributes: (name) =>
    Promise.resolve(
      datasetAttributes(
        name === "partners" ? ["domain:finance"] : ["domain:sales"],
      ),
    ),
};
const down: Authorizer = {
  hasAdminPermission: () => Promise.reject(new AuthorizerUnavailable()),
  authorize: () => Promise.reject(new AuthorizerUnavailable()),
};
const brokenAudit: AuditLog = {
  ...audit,
  record: () => Promise.reject(new Error("audit store is down")),
};

function application(
  auth: ReturnType<typeof build>["auth"],
  catalog: DatasetCatalog = open,
  authorizer: Authorizer = real,
  log: AuditLog = audit,
  recordStore: typeof store = store,
) {
  return createApp({
    pool,
    auth,
    logger,
    gitSha: "test",
    recordService: createRecordService({
      store: recordStore,
      authorizer,
      catalog,
      recordTypes: RECORD_TYPES,
      pool,
      audit: log,
    }),
    apiKeys: apiKeyRuntime(pool),
  });
}
const get = (
  app: ReturnType<typeof createApp>,
  path: string,
  cookie?: string,
) =>
  from(app, `/api/v1${path}`, {
    headers: cookie === undefined ? {} : { cookie, origin: BASE },
  });
const stable = async (response: Response) => ({
  status: response.status,
  body: await response.text(),
  headers: [...response.headers]
    .filter(([name]) => !["x-request-id", "date"].includes(name))
    .sort(),
});

const key = `P-${randomUUID()}`;
const metricId = `metric:records_security.${randomUUID()}`;
let noteId = "";
let hiddenId = "";
let annotationId = "";

beforeAll(async () => {
  await deployRecordTypes(roleUrl("migrator"), RECORD_TYPES);
  await migrator.query(
    "insert into catalog_node(id,kind,layer,name) values ($1, 'dataset', 'semantic', $2) on conflict do nothing",
    ["dataset:partners", "partners"],
  );
  await migrator.query(
    "insert into catalog_node(id,kind,layer,name,datasets) values ($1,'dimension','semantic',$2,'{}') on conflict(id) do update set datasets=excluded.datasets",
    ["dimension:partners.partner", "partner"],
  );
  const writer = await addRecordWriter(migrator);
  const author: Principal = {
    kind: "person",
    id: writer.id,
    roles: ["account_manager"],
    attributes: {},
    via: "browser",
    client_id: null,
    connection: { kind: "session", id: writer.session },
  };
  noteId = (
    await store.createRecord(
      author,
      randomUUID(),
      "partner_note",
      { entity_key: key },
      { text: "called" },
    )
  ).id;
  for (const entityKey of ["A", "B", "A,B"]) {
    await store.createRecord(
      author,
      randomUUID(),
      "partner_note",
      { entity_key: entityKey },
      { text: `exact ${entityKey}` },
    );
  }
  hiddenId = (
    await store.createRecord(
      author,
      randomUUID(),
      "partner_note",
      { entity_key: key },
      { text: "secret" },
    )
  ).id;
  await store.hideRecord(author, randomUUID(), "partner_note", hiddenId);
  annotationId = (
    await store.createRecord(
      author,
      randomUUID(),
      "annotation",
      {
        attach_metric: "net_sales",
        attach_from: "2026-03-10",
        attach_to: "2026-03-12",
        narrow: { "orders.country": "DK" },
      },
      { text: "launch" },
    )
  ).id;
  await migrator.query(
    "insert into catalog_node (id, kind, layer, name, dataset, datasets) values ($1, 'metric', 'semantic', 'net_sales', 'orders', array['orders']) on conflict do nothing",
    [metricId],
  );
});

it("lists and opens only entity keys visible through the declared stable key", async () => {
  const person = await addRecordWriter(migrator);
  const principal: Principal = {
    kind: "person",
    id: person.id,
    roles: ["viewer"],
    attributes: { business_units: ["north"] },
    via: "browser",
    client_id: null,
  };
  const catalog: DatasetCatalog = {
    ...open,
    semanticSourceDigest: "a".repeat(64),
    rowRules: (dataset) =>
      dataset === "partners"
        ? [{ field: "partners.business_unit", attribute: "business_units" }]
        : [],
  };
  onTestFinished(
    await publishRecordRowPolicy(migrator, "partners", "a".repeat(64)),
  );
  const denied = (await store.currentByKeys("partner_note", ["B"])).at(0);
  if (!denied) throw new Error("Missing restricted key fixture");
  const selected = "partners.partner_id";
  const queries: Pick<QueryService, "queryDataset"> = {
    queryDataset: (actor, input) => {
      expect(actor).toBe(principal);
      expect(input.dataset).toBe("partners");
      expect(input.aql).toContain(selected);
      const requested = input.input?.filters.find(
        (filter) => "field" in filter && filter.field === selected,
      );
      if (requested === undefined) throw new Error("Missing entity filter");
      const records =
        "values" in requested && requested.values.includes(key) ? [[key]] : [];
      return Promise.resolve({
        columns: [
          {
            name: "entity_key",
            fieldName: selected,
            label: selected,
            adhoc: false,
            isMeasure: false,
          },
        ],
        result: { fields: ["entity_key"], records },
        result_id: randomUUID(),
        total_rows: records.length,
        next_cursor: null,
        request_id: randomUUID(),
        sql_hash: "test",
        link: null,
        link_target: { kind: "dataset", key: { name: "sales" } },
        warnings: [],
        timings: { steps: [], end_ms: 0 },
        has_more: false,
      });
    },
  };
  const deps = {
    store,
    authorizer: real,
    catalog,
    recordTypes: RECORD_TYPES,
    pool,
    audit,
  };
  const service = createRecordService({ ...deps, queries });
  await expect(
    service.listByKeys(principal, "partner_note", ["B", key]),
  ).resolves.toMatchObject({ records: [{ id: noteId, key }] });
  await expect(
    service.history(principal, "partner_note", noteId),
  ).resolves.toMatchObject({
    records: [{ id: noteId, key }],
  });
  await expect(
    service.history(principal, "partner_note", denied.id),
  ).rejects.toMatchObject({
    code: "record_type_not_found",
  });
  const missingQueries = createRecordService(deps);
  await expect(
    missingQueries.listByKeys(principal, "partner_note", [key]),
  ).rejects.toMatchObject({
    code: "record_type_not_found",
  });
});

it("counts only visible attachments omitted by the result limit", async () => {
  const person = await addRecordWriter(migrator);
  const principal: Principal = {
    kind: "person",
    id: person.id,
    roles: ["viewer"],
    attributes: { markets: ["DK", "SE"], approved_markets: ["DK"] },
    via: "browser",
    client_id: null,
  };
  const { rows } = await migrator.query<{
    id: string;
    narrow: Record<string, string>;
  }>(
    `with inserted as (
      insert into record(type,attach_metric,attach_from,attach_to,narrow,created_by,created_by_kind,created_at)
      select 'annotation','net_sales','2046-01-01','2046-01-01',
        case when entry=201 then '{}'::jsonb
             else jsonb_build_object('orders.country',case when entry<=200 then 'SE' else 'DK' end) end,
        $1,'person','2046-01-01T00:00:00Z'::timestamptz + entry * interval '1 microsecond'
      from generate_series(1,205) entry returning id,narrow
    ), versioned as (
      insert into record_version(record_id,version,fields,author)
      select id,1,'{"text":"Scheduled note"}'::jsonb,$1 from inserted returning record_id
    ) select id,narrow from inserted join versioned on record_id=id`,
    [person.id],
  );
  const blocked = rows.find((row) => row.narrow["orders.country"] === "SE");
  const unscoped = rows.find((row) => Object.keys(row.narrow).length === 0);
  if (!blocked || !unscoped)
    throw new Error("Missing hidden attachment fixtures");
  const catalog: DatasetCatalog = {
    ...open,
    semanticSourceDigest: "b".repeat(64),
    rowRules: (dataset) =>
      dataset === "orders"
        ? [
            { field: "orders.country", attribute: "markets" },
            { field: "orders.country", attribute: "approved_markets" },
          ]
        : [],
  };
  const restore = await publishRecordRowPolicy(
    migrator,
    "orders",
    "b".repeat(64),
  );
  onTestFinished(restore);
  const service = createRecordService({
    store,
    authorizer: real,
    catalog,
    recordTypes: RECORD_TYPES,
    pool,
    audit,
  });
  const period = { metric: "net_sales", from: "2046-01-01", to: "2046-01-01" };
  const first = await service.listByAttachment(principal, "annotation", {
    ...period,
    limit: 1,
  });
  expect(first.records).toMatchObject([{ narrow: { "orders.country": "DK" } }]);
  expect(first.truncated).toBe(3);
  const visible = await service.listByAttachment(principal, "annotation", {
    ...period,
    limit: 10,
  });
  expect(visible.records.map((record) => record.narrow)).toEqual([
    { "orders.country": "DK" },
    { "orders.country": "DK" },
    { "orders.country": "DK" },
    { "orders.country": "DK" },
  ]);
  expect(visible.truncated).toBe(0);
  const requestedHidden = await service.listByAttachment(
    principal,
    "annotation",
    {
      ...period,
      limit: 1,
      narrow: { "orders.country": "SE" },
    },
  );
  expect(requestedHidden).toEqual({ records: [], truncated: 0 });
  // Reading narrower notes never widens what the row rules allow.
  const narrower = await service.listByAttachment(principal, "annotation", {
    ...period,
    limit: 10,
    narrower: true,
  });
  expect(narrower.records.map((record) => record.narrow)).toEqual(
    visible.records.map((record) => record.narrow),
  );
  expect(
    await service.listByAttachment(principal, "annotation", {
      ...period,
      limit: 10,
      narrower: true,
      narrow: { "orders.country": "SE" },
    }),
  ).toEqual({ records: [], truncated: 0 });
  // get_metric's and the values answer's notes follow the same rules.
  const notes = await service.metricNotes(principal, "net_sales", period);
  expect(notes.annotations.map((record) => record.narrow)).toEqual(
    visible.records.map((record) => record.narrow),
  );
  expect(notes.annotations_truncated).toBe(0);
  for (const { id } of [blocked, unscoped])
    await expect(
      service.history(principal, "annotation", id),
    ).rejects.toMatchObject({
      code: "record_type_not_found",
    });
  const [allowed] = visible.records;
  if (!allowed) throw new Error("Missing visible attachment");
  await expect(
    service.history(principal, "annotation", allowed.id),
  ).resolves.toMatchObject({
    records: [{ id: allowed.id }],
  });
  // An export names no one, though the same records name their author above.
  expect(visible.records[0]?.author_name).toBe("Records test");
  const unnamed = visible.records.map((record) => ({
    ...record,
    author_name: null,
  }));
  const renderer: Principal = {
    ...principal,
    page_export: {
      id: randomUUID(),
      catalog_datasets: ["orders"],
      query_datasets: [],
      row_scopes: { orders: rowScopeFingerprint(catalog, principal, "orders") },
      alert_sources: {},
      record_sources: {},
      attachment_sources: { annotation: { net_sales: ["orders"] } },
      alert_rules: [],
      reference_date: period.from,
      conditions: [],
      format: "pdf",
      filters: [],
    },
  };
  expect(
    await service.listByAttachment(renderer, "annotation", period),
  ).toEqual({
    records: unnamed,
  });
  await expect(
    service.listByAttachment(
      {
        ...renderer,
        attributes: { markets: ["DK", "SE"], approved_markets: ["SE"] },
      },
      "annotation",
      period,
    ),
  ).rejects.toMatchObject({ code: "record_type_not_found" });
  expect(
    await service.listByAttachment(renderer, "annotation", period),
  ).toEqual({
    records: unnamed,
  });
  await restore();
  const openService = createRecordService({
    store,
    authorizer: real,
    catalog: open,
    recordTypes: RECORD_TYPES,
    pool,
    audit,
  });
  const all = await openService.listByAttachment(principal, "annotation", {
    ...period,
    limit: 1,
  });
  expect(all.records).toHaveLength(1);
  expect(all.truncated).toBe(204);
  const requested = await openService.listByAttachment(
    principal,
    "annotation",
    {
      ...period,
      limit: 2,
      narrow: { "orders.country": "DK" },
    },
  );
  expect(requested.records.map((record) => record.narrow)).toEqual([
    {},
    { "orders.country": "DK" },
  ]);
  expect(requested.truncated).toBe(3);
});
it("shows a row-limited reader only the budget splits its row rules allow, mapped through the catalog's breakdowns", async () => {
  const metric = `split_sales_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const budget = budgetType([{ metric, dataset: "orders" }]);
  // "market" is a split key the catalog binds to no breakdown of the metric.
  budget.split_by = { [metric]: ["country", "channel", "market"] };
  const types = [...RECORD_TYPES, budget];
  await deployRecordTypes(roleUrl("migrator"), types);
  const nodes = [`metric:${metric}`, `template:ecommerce@1/metric:${metric}`];
  onTestFinished(async () => {
    await migrator.query("delete from catalog_node where id=any($1::text[])", [
      nodes,
    ]);
  });
  await migrator.query(
    `insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs)
      values ($1,'metric','semantic',$2,'orders',array['orders'],$3::jsonb)`,
    [
      nodes[0],
      metric,
      JSON.stringify({
        values: {
          breakdowns: { country: "orders.country", channel: "channel" },
        },
      }),
    ],
  );
  const writer = await addRecordWriter(migrator);
  const ids = new Map<string, string>();
  for (const [month, narrow] of [
    ["01", {}],
    ["02", { country: "DK" }],
    ["02", { country: "SE" }],
    ["03", { channel: "web" }],
    ["04", { market: "DK" }],
  ] as const) {
    const {
      rows: [row],
    } = await migrator.query<{ id: string }>(
      `with inserted as (
        insert into record(type,attach_metric,attach_from,attach_to,attach_grain,narrow,created_by,created_by_kind)
        values ('budget',$1,$2::date,($2::date + interval '1 month' - interval '1 day')::date,'month',$3::jsonb,$4,'person')
        returning id
      ), versioned as (
        insert into record_version(record_id,version,fields,author)
        select id,1,'{"value":10}'::jsonb,$4 from inserted returning record_id
      ) select record_id as id from versioned`,
      [metric, `2047-${month}-01`, JSON.stringify(narrow), writer.id],
    );
    if (row === undefined) throw new Error("Missing budget fixture");
    ids.set(JSON.stringify(narrow), row.id);
  }
  const idOf = (narrow: Record<string, string>) =>
    ids.get(JSON.stringify(narrow)) ?? "";
  const digest = "c".repeat(64);
  const limited = (field: string): DatasetCatalog => ({
    ...open,
    semanticSourceDigest: digest,
    rowRules: (dataset) =>
      dataset === "orders" ? [{ field, attribute: "markets" }] : [],
  });
  const service = (catalog: DatasetCatalog) =>
    createRecordService({
      store,
      authorizer: real,
      catalog,
      recordTypes: types,
      pool,
      audit,
    });
  const reader = (markets: string[]): Principal => ({
    kind: "person",
    id: writer.id,
    roles: ["viewer"],
    attributes: { markets },
    via: "browser",
    client_id: null,
  });
  const year = { metric, from: "2047-01-01", to: "2047-12-31" };
  const narrows = async (
    catalog: DatasetCatalog,
    markets: string[],
    narrow?: Record<string, string>,
  ) =>
    (
      await service(catalog).listByAttachment(reader(markets), "budget", {
        ...year,
        ...(narrow && { narrow }),
      })
    ).records.map((record) => record.narrow);

  // Without row rules on the dataset, a reader sees every level.
  expect(await narrows(open, [])).toEqual([
    {},
    { country: "DK" },
    { country: "SE" },
    { channel: "web" },
    { market: "DK" },
  ]);

  // A project may declare annotation as a period type. The shared database
  // declares it over a range, so these budget records stand in for period
  // annotations: the store reads them for a service that declares annotation
  // like the budget.
  const periodNotes = (catalog: DatasetCatalog) =>
    createRecordService({
      store: {
        ...store,
        currentByAttachment: (_type, ...rest) =>
          store.currentByAttachment("budget", ...rest),
      },
      authorizer: real,
      catalog,
      recordTypes: [
        ...RECORD_TYPES.filter((type) => type.name !== "annotation"),
        { ...budget, name: "annotation" },
      ],
      pool,
      audit,
    });
  const dkNotes = {
    from: year.from,
    to: year.to,
    member: { breakdown: "country", field: "orders.country", value: "DK" },
  };
  // A picked member narrows a period type's notes by the breakdown's name,
  // as its records split, so another country's split is left out.
  expect(
    (
      await periodNotes(open).metricNotes(reader([]), metric, dkNotes)
    ).annotations.map((record) => record.narrow),
  ).toEqual([{ market: "DK" }, { channel: "web" }, { country: "DK" }, {}]);

  // Through the route, a DK reader of a dataset without row rules sees SE too.
  const built = build([]);
  const route = (catalog: DatasetCatalog) =>
    createApp({
      pool,
      auth: built.auth,
      logger,
      gitSha: "test",
      recordService: service(catalog),
      apiKeys: apiKeyRuntime(pool),
    });
  const dkCookie = await signIn(built, ["viewer"], { markets: ["DK"] });
  const listed = async (
    catalog: DatasetCatalog,
    cookie: string,
    query: string,
  ) => {
    const response = await get(
      route(catalog),
      `/records/budget?metric=${metric}&from=2047-01-01&to=2047-12-31${query}`,
      cookie,
    );
    expect(response.status).toBe(200);
    return z
      .object({ records: z.array(z.object({ narrow: z.unknown() })) })
      .parse(await response.json())
      .records.map((record) => record.narrow);
  };
  expect(await listed(open, dkCookie, "&narrow.country=SE")).toEqual([
    {},
    { country: "SE" },
  ]);
  // With a row rule on orders.country, a DK reader sees DK's split, never
  // SE's, the total, a channel split that covers every country, or a split
  // under a key the catalog does not bind.
  const unpublish = await publishRecordRowPolicy(migrator, "orders", digest);
  onTestFinished(unpublish);
  const countries = limited("orders.country");
  expect(await narrows(countries, ["DK"])).toEqual([{ country: "DK" }]);
  expect(await narrows(countries, ["DK", "SE"])).toEqual([
    { country: "DK" },
    { country: "SE" },
  ]);
  expect(await narrows(countries, [])).toEqual([]);
  // The request cannot choose the mapping: a qualified spelling of the key
  // fits the total only, which the reader may not see.
  expect(await narrows(countries, ["DK"], { "orders.country": "DK" })).toEqual(
    [],
  );
  expect(await narrows(countries, ["DK"], { country: "SE" })).toEqual([]);
  // An unqualified breakdown field maps to no rule. The dataset "orders" is
  // named like the model "orders", so qualifying "channel" with the dataset
  // would bind it to the model field orders.channel, which may mean something
  // else. The channel split stays hidden, in the list and the history.
  expect(await narrows(limited("orders.channel"), ["web"])).toEqual([]);
  await expect(
    service(limited("orders.channel")).history(
      reader(["web"]),
      "budget",
      idOf({ channel: "web" }),
    ),
  ).rejects.toMatchObject({ code: "record_type_not_found" });
  // A rule on a field that is no breakdown of the metric hides every split.
  expect(await narrows(limited("orders.region"), ["DK"])).toEqual([]);
  // The history follows the same rule.
  const dk = reader(["DK"]);
  await expect(
    service(countries).history(dk, "budget", idOf({ country: "DK" })),
  ).resolves.toMatchObject({ records: [{ id: idOf({ country: "DK" }) }] });
  const hiddenNarrows: Record<string, string>[] = [
    {},
    { country: "SE" },
    { market: "DK" },
  ];
  for (const hidden of hiddenNarrows)
    await expect(
      service(countries).history(dk, "budget", idOf(hidden)),
    ).rejects.toMatchObject({ code: "record_type_not_found" });
  // The route answers the same, with the reader's attributes from their assignment.
  expect(await listed(countries, dkCookie, "&narrow.country=DK")).toEqual([
    { country: "DK" },
  ]);
  expect(await listed(countries, dkCookie, "&narrow.country=SE")).toEqual([]);
  expect(await listed(countries, dkCookie, "")).toEqual([]);

  // A split key the metric and its template copy bind to different fields
  // refuses a row-limited reader's list, through the service and the route.
  await migrator.query(
    `insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs)
      values ($1,'metric','semantic',$2,'partners',array['partners'],$3::jsonb)`,
    [
      nodes[1],
      metric,
      JSON.stringify({
        values: { breakdowns: { country: "partners.region" } },
      }),
    ],
  );
  const conflict = {
    code: "records.split_binding_conflict",
    field: "narrow",
    value: "country",
    rule: "a split key binds to one field in every catalog node of the metric",
    suggestion: `Bind the breakdown country of ${metric} to the same model field in every dataset that holds the metric, deploy, then read again.`,
  };
  await expect(narrows(countries, ["DK"])).rejects.toMatchObject(conflict);
  await expect(narrows(countries, [])).rejects.toMatchObject(conflict);
  const refused = await get(
    route(countries),
    `/records/budget?metric=${metric}&from=2047-01-01&to=2047-12-31&narrow.country=DK`,
    dkCookie,
  );
  expect(refused.status).toBe(409);
  const { code, ...detail } = conflict;
  expect(await refused.json()).toMatchObject({ error: code, ...detail });
  // A metric's notes leave the conflicted type out instead of failing
  // get_metric, the values answer or my_metrics.
  expect(await periodNotes(countries).metricNotes(dk, metric, dkNotes)).toEqual(
    { annotations: [], annotations_truncated: 0 },
  );
  // The empty answer is the conflict, not a type the reader may not read.
  await expect(
    periodNotes(countries).listByAttachment(dk, "annotation", {
      ...year,
      narrow: { country: "DK" },
    }),
  ).rejects.toMatchObject(conflict);
  // The history answers like a missing record, so the refusal never tells a
  // reader that an id exists.
  const conflicted: Record<string, string>[] = [
    { country: "DK" },
    { country: "SE" },
    {},
  ];
  for (const narrow of conflicted)
    await expect(
      service(countries).history(dk, "budget", idOf(narrow)),
    ).rejects.toMatchObject({ code: "record_type_not_found" });
  // Where no row rule is published, a reader needs no mapping and still
  // reads every level despite the conflicting binding.
  await unpublish();
  expect(await narrows(open, [])).toEqual([
    {},
    { country: "DK" },
    { country: "SE" },
    { channel: "web" },
    { market: "DK" },
  ]);
});

// The trigger is the one validator for both routes. This proves the action
// route hands a split value to it unchanged, so each invisible value the SQL
// tests refuse is refused here too, with the same code and field.
it.each([
  ["U+E0100", "DK\u{e0100}"],
  ["U+E01EF", "D\u{e01ef}K"],
  ["U+2800", "\u{2800}DK"],
  ["U+E000", "DK\u{e000}"],
  ["U+3000", "D\u{3000}K"],
  ["a lone combining mark", "\u{0301}"],
  ["DK+U+E0080", "DK\u{e0080}"],
  ["DK+U+FFF0", "DK\u{fff0}"],
  ["U+E01F0+DK", "\u{e01f0}DK"],
])(
  "refuses a split value with %s through the budget action route",
  async (_label, value) => {
    const metric = `route_sales_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const budget = budgetType([{ metric, dataset: "orders" }]);
    budget.split_by = { [metric]: ["country"] };
    const types = [...RECORD_TYPES, budget];
    await deployRecordTypes(roleUrl("migrator"), types);
    const id = `metric:orders.${metric}`;
    onTestFinished(async () => {
      await migrator.query("delete from catalog_node where id=$1", [id]);
    });
    await migrator.query(
      `insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs)
        values ($1,'metric','semantic',$2,'orders',array['orders'],'{"tags":["budget:finance","rollup:sum"]}'::jsonb)`,
      [id, metric],
    );
    const actions: CatalogAction[] = [
      {
        name: "set_budget",
        label: "Set budget",
        entity: "orders.day",
        fields: [{ name: "value", type: "number", required: true }],
        target: { records: "budget" },
        roles: ["finance_budget_owner"],
      },
    ];
    const recordStore = createRecordStore(pool, real, {
      actions,
      record_types: types,
    });
    const built = build([]);
    const app = createApp({
      pool,
      auth: built.auth,
      logger,
      gitSha: "test",
      apiKeys: apiKeyRuntime(pool),
      actionService: createActionService({
        assistants: "run_at_once",
        limiter: noLimit,
        actions,
        recordTypes: types,
        authorizer: real,
        logger,
        pool,
        audit,
        records: recordStore,
        catalog: open,
      }),
    });
    const cookie = await signIn(built, ["viewer", "finance_budget_owner"]);
    const write = (month: string, country: string) =>
      from(app, "/api/v1/actions/set_budget", {
        method: "POST",
        headers: { "content-type": "application/json", origin: BASE, cookie },
        body: JSON.stringify({
          attach_metric: metric,
          attach_grain: "month",
          attach_from: `2048-${month}-01`,
          attach_to: `2048-${month}-${month === "01" ? "31" : "29"}`,
          narrow: { country },
          fields: { value: "10" },
        }),
      });
    const refused = await write("01", value);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({
      error: "records.target_invalid",
      field: "narrow",
      rule: expect.stringContaining("for: country") as unknown,
    });
    const count = await migrator.query<{ count: number }>(
      "select count(*)::int as count from record where attach_metric=$1",
      [metric],
    );
    expect(count.rows[0]?.count).toBe(0);
    // The same writer, metric and route accept a visible value.
    expect((await write("02", "DK")).status).toBe(200);
  },
);

afterAll(async () => {
  await migrator.query(
    "delete from audit_event where resource_kind = 'record_read'",
  );
  await migrator.query("delete from catalog_node where id = $1", [metricId]);
  await auditPool.end();
});

const entityPath = (suffix = "") =>
  `/records/partner_note?keys=${encodeURIComponent(key)}${suffix}`;
const annotationPath =
  "/records/annotation?metric=net_sales&from=2026-03-01&to=2026-03-31";

it("masks records when baked and published row policies differ", async () => {
  const built = build([]);
  const cookie = await signIn(built, ["viewer"]);
  const app = application(built.auth);
  const paths = [
    entityPath(),
    `/records/partner_note/${noteId}/history`,
    annotationPath,
    `/records/annotation/${annotationId}/history`,
  ];
  for (const path of paths)
    expect((await get(app, path, cookie)).status).toBe(200);
  const semanticSourceDigest = "a".repeat(64);
  const scoped = application(built.auth, {
    ...open,
    semanticSourceDigest,
    rowRules: (dataset) =>
      dataset === "orders"
        ? [{ field: "orders.country", attribute: "markets" }]
        : [],
  });
  expect((await get(scoped, annotationPath, cookie)).status).toBe(404);
  onTestFinished(
    await publishRecordRowPolicy(migrator, "partners", semanticSourceDigest),
  );
  onTestFinished(
    await publishRecordRowPolicy(migrator, "orders", semanticSourceDigest),
  );
  for (const path of paths)
    expect((await get(app, path, cookie)).status).toBe(404);
});

it("reads overlapping and narrower notes, and refuses a qualified metric on its shape", async () => {
  const built = build([]);
  const cookie = await signIn(built, ["viewer"]);
  const app = application(built.auth);
  const ids = async (query: string) => {
    const response = await get(app, `/records/annotation?${query}`, cookie);
    expect(response.status, query).toBe(200);
    return z
      .object({ records: z.array(z.object({ id: z.string() })) })
      .parse(await response.json())
      .records.map((record) => record.id);
  };
  // The note runs 10 to 12 March: a window from the 11th still overlaps it.
  const overlap = "metric=net_sales&from=2026-03-11&to=2026-03-31";
  expect(await ids(overlap)).not.toContain(annotationId);
  expect(await ids(`${overlap}&include_narrower=true`)).toContain(annotationId);
  expect(
    await ids(`${overlap}&include_narrower=true&narrow.orders.country=DK`),
  ).toContain(annotationId);
  expect(
    await ids(`${overlap}&include_narrower=true&narrow.orders.country=SE`),
  ).not.toContain(annotationId);
  expect(
    await ids(
      "metric=net_sales&from=2026-03-13&to=2026-03-31&include_narrower=true",
    ),
  ).not.toContain(annotationId);

  for (const type of ["annotation", "no_such_type"]) {
    const refused = await get(
      app,
      `/records/${type}?metric=orders.net_sales&from=2026-03-01&to=2026-03-31`,
      cookie,
    );
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({
      error: "records.metric_qualified",
      field: "metric",
      value: "orders.net_sales",
      suggestion: "Send metric net_sales.",
    });
  }
});

it("gives get_metric's notes to a reader of the type only, never a visitor, renderer or template", async () => {
  const reader = await addRecordWriter(migrator);
  const viewer: Principal = {
    kind: "person",
    id: reader.id,
    roles: ["viewer"],
    attributes: {},
    via: "browser",
    client_id: null,
  };
  const serviceFor = (catalog: DatasetCatalog) =>
    createRecordService({
      store,
      authorizer: real,
      catalog,
      recordTypes: RECORD_TYPES,
      pool,
      audit,
    });
  const window = { from: "2026-03-01", to: "2026-03-31" };
  const read = await serviceFor(open).metricNotes(viewer, "net_sales", window);
  expect(read.annotations.map((record) => record.id)).toContain(annotationId);
  // A range type narrows a picked member by the breakdown's qualified field.
  const picked = async (value: string) =>
    (
      await serviceFor(open).metricNotes(viewer, "net_sales", {
        ...window,
        member: { breakdown: "country", field: "orders.country", value },
      })
    ).annotations.map((record) => record.id);
  expect(await picked("DK")).toContain(annotationId);
  expect(await picked("SE")).not.toContain(annotationId);
  // A visitor and an export renderer get none, even where the type is readable.
  for (const withheld of [
    { ...viewer, kind: "anonymous" as const, id: "anonymous" },
    {
      ...viewer,
      page_export: {
        id: randomUUID(),
        catalog_datasets: ["orders"],
        query_datasets: [],
        row_scopes: { orders: null },
        alert_sources: {},
        record_sources: {},
        attachment_sources: { annotation: { net_sales: ["orders"] } },
        alert_rules: [],
        reference_date: window.from,
        conditions: [],
        format: "pdf" as const,
        filters: [],
      },
    },
  ])
    expect(
      await serviceFor(open).metricNotes(withheld, "net_sales", window),
    ).toEqual({ annotations: [], annotations_truncated: 0 });
  // A reader who may not query the metric's dataset gets none, no error, and a denied read.
  const requestId = randomUUID();
  expect(
    await serviceFor({
      names: () => ["partners", "orders"],
      attributes: () => Promise.resolve(datasetAttributes(["domain:finance"])),
    }).metricNotes(viewer, "net_sales", window, requestId),
  ).toEqual({ annotations: [], annotations_truncated: 0 });
  const { rows } = await migrator.query(
    "select resource_id, decision, status from audit_event where request_id=$1",
    [requestId],
  );
  expect(rows).toEqual([
    {
      resource_id: "record:annotation",
      decision: "deny",
      status: "record_type_not_found",
    },
  ]);
  // A library template is not the semantic layer's metric: no notes are read.
  expect(
    await metricNotesOf(serviceFor(open), viewer, {
      id: "template:net_sales",
      name: "net_sales",
    }),
  ).toEqual({});
});

it("answers 401 on every route without a credential", async () => {
  const app = application(build([]).auth);
  for (const path of [
    entityPath(),
    annotationPath,
    `/records/partner_note/${noteId}/history`,
  ])
    expect((await get(app, path)).status, path).toBe(401);
});

it("reads the current shown records of the keys, and an unknown key adds nothing", async () => {
  const built = build([]);
  const app = application(built.auth);
  const cookie = await signIn(built, ["viewer"]);
  const found = await body(
    await get(app, entityPath(`,${encodeURIComponent("P-missing")}`), cookie),
  );
  expect(found.records).toMatchObject([
    {
      id: noteId,
      key,
      fields: { text: "called" },
      version: 1,
      hidden: false,
      metric: null,
    },
  ]);
  expect(JSON.stringify(found)).not.toContain("secret");
});

it("says who wrote each record to a signed-in reader alone, and an address only where one may go", async () => {
  const writer = await addRecordWriter(migrator);
  const session: Principal = {
    kind: "person",
    id: writer.id,
    roles: ["account_manager", "viewer"],
    attributes: {},
    via: "browser",
    client_id: null,
    connection: { kind: "session", id: writer.session },
  };
  const entity = `P-${randomUUID()}`;
  const { id } = await store.createRecord(
    session,
    randomUUID(),
    "partner_note",
    { entity_key: entity },
    { text: "called" },
  );
  // Later versions by an account with no sign-in, and by one that is gone.
  for (const [version, account] of [
    [2, "alerts"],
    [3, "gone_account"],
  ])
    await migrator.query(
      'insert into record_version(record_id,version,fields,author) values ($1,$2,\'{"text":"called"}\',$3)',
      [id, version, account],
    );
  const service = createRecordService({
    store,
    authorizer: real,
    catalog: open,
    recordTypes: RECORD_TYPES,
    pool,
    audit,
  });
  const names = async (principal: Principal) =>
    (await service.history(principal, "partner_note", id)).records.map(
      (record) => record.author_name,
    );
  expect(await names(session)).toEqual(["Records test", "Alerts", null]);
  // A writer who has since lost access stays named on what they wrote.
  const later = await addRecordWriter(migrator);
  await migrator.query(
    'update "user" set banned=true,ban_reason=$2 where id=$1',
    [writer.id, "left the company"],
  );
  expect(
    await names({
      ...session,
      id: later.id,
      connection: { kind: "session", id: later.session },
    }),
  ).toEqual(["Records test", "Alerts", null]);
  await migrator.query(
    'update "user" set banned=false,ban_reason=null where id=$1',
    [writer.id],
  );
  // Who is told names is a list: a channel that is not on it is told none.
  for (const via of ["download_link", "alert_check"] as const)
    expect(await names({ ...session, via, connection: undefined })).toEqual([
      null,
      null,
      null,
    ]);
  // One query names every author of a list, however many records it holds.
  const queries = vi.spyOn(pool, "query");
  await service.history(session, "partner_note", id);
  expect(
    queries.mock.calls.filter(([sql]) =>
      JSON.stringify(sql).includes("having count(*)=1"),
    ),
  ).toHaveLength(1);
  queries.mockRestore();
  expect(
    await names({ ...session, observePreviewCatalog: () => Promise.resolve() }),
  ).toEqual([null, null, null]);
  expect(
    (await service.listByKeys(session, "partner_note", [entity])).records[0]
      ?.author_name,
  ).toBe(null);
  expect(
    await names({ ...session, kind: "anonymous", id: "anonymous" }),
  ).toEqual([null, null, null]);
  // A password sign-in is named by its address until it has a name.
  await migrator.query('update "user" set name=email where id=$1', [writer.id]);
  const address = `${writer.id}@example.com`;
  expect((await names(session))[0]).toBe(address);
  // `mb` may carry an address; a client that only calls itself mb-cli may not.
  const mb = (connection: string): Principal => ({
    ...session,
    via: "api",
    client_id: "mb-cli",
    connection: {
      kind: "oauth",
      id: connection,
      sessionId: writer.session,
      issuedAt: 0,
      expiresAt: Number.MAX_SAFE_INTEGER,
    },
  });
  expect((await names(mb("mb-cli")))[0]).toBe(address);
  expect((await names(mb("app:frontend")))[0]).toBe(null);
  expect(
    await names({
      ...session,
      via: "alert_test",
      connection: undefined,
      alert_test: { actor: session, request_id: randomUUID() },
    }),
  ).toEqual([null, null, null]);
  for (const channel of [
    { ...session, via: "mcp" as const, connection: undefined },
    // A frontend of your own reaches the API with its own client.
    {
      ...session,
      via: "api" as const,
      client_id: "app:frontend",
      connection: undefined,
    },
    {
      ...session,
      kind: "service_account" as const,
      via: "api" as const,
      connection: undefined,
    },
  ])
    expect((await names(channel))[0]).toBe(null);
  // An impersonated read is audited against a live impersonation, which this
  // does not ask about.
  const impersonated = createRecordService({
    store,
    authorizer: real,
    catalog: open,
    recordTypes: RECORD_TYPES,
    pool,
    audit: { record: () => Promise.resolve() },
  });
  const seen = await impersonated.history(
    {
      ...session,
      impersonation: {
        id: randomUUID(),
        actor_person_id: "admin",
        actor_session_id: "session",
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
    },
    "partner_note",
    id,
  );
  expect(seen.records[0]?.author_name).toBe(null);

  // The version stores only the raw ID. Both a person and a service account
  // could have written it, even on a channel that cannot show the person's email.
  await migrator.query(
    "insert into service_account (name,api_keys_allowed) values ($1,true)",
    [writer.id],
  );
  expect((await names(session))[0]).toBe(null);
  expect(
    (await names({ ...session, via: "mcp", connection: undefined }))[0],
  ).toBe(null);
  await migrator.query('update "user" set name=id where id=$1', [writer.id]);
  expect((await names(session))[0]).toBe(null);

  // The two credential kinds of one service account identify the same author.
  const account = await enrolled({ credential_kinds: ["api_key", "key_pair"] });
  await migrator.query(
    `insert into record_version(record_id,version,fields,author)
     values ($1,4,'{"text":"called"}',$2)`,
    [id, account.name],
  );
  expect((await names(session))[3]).toBe(account.name);
});

it("answers a dataset the person may not query like a type that does not exist, for the list and the history", async () => {
  const built = build([]);
  const viewer = await signIn(built, ["viewer"]);
  const denied = application(built.auth, restrictedPartners);
  const missing = await stable(
    await get(denied, "/records/no_such_type?keys=a", viewer),
  );
  expect(missing.status).toBe(404);
  const hidden = await stable(await get(denied, entityPath(), viewer));
  expect(hidden).toEqual(missing);
  const history = await stable(
    await get(denied, `/records/partner_note/${noteId}/history`, viewer),
  );
  expect(history).toEqual(
    await stable(
      await get(denied, `/records/no_such_type/${noteId}/history`, viewer),
    ),
  );
  expect(history.status).toBe(404);
  expect(missing.body).not.toContain("partner_note");
  const allowed = application(built.auth);
  expect((await get(allowed, entityPath(), viewer)).status).toBe(200);
  const unknownId = await stable(
    await get(allowed, `/records/partner_note/${randomUUID()}/history`, viewer),
  );
  expect(unknownId.status).toBe(404);
});

it("shows a hidden version only in the history, marked", async () => {
  const built = build([]);
  const app = application(built.auth);
  const cookie = await signIn(built, ["viewer"]);
  const history = await body(
    await get(app, `/records/partner_note/${hiddenId}/history`, cookie),
  );
  expect(
    (history.records as { version: number; hidden: boolean }[]).map(
      (version) => [version.version, version.hidden],
    ),
  ).toEqual([
    [1, false],
    [2, true],
  ]);
  const list = await body(await get(app, entityPath(), cookie));
  expect((list.records as { id: string }[]).map((record) => record.id)).toEqual(
    [noteId],
  );
});

it("reads annotations on the metric's dataset and narrows them", async () => {
  const built = build([]);
  const cookie = await signIn(built, ["viewer"]);
  const app = application(built.auth);
  const narrowed = await body(
    await get(app, `${annotationPath}&narrow.orders.country=DK`, cookie),
  );
  expect(narrowed.records).toMatchObject([
    {
      id: annotationId,
      from: "2026-03-10",
      narrow: { "orders.country": "DK" },
    },
  ]);
  const other = await body(
    await get(app, `${annotationPath}&narrow.orders.country=SE`, cookie),
  );
  expect(other.records).toEqual([]);
  const closed = application(built.auth, {
    ...open,
    attributes: (name) =>
      Promise.resolve(
        datasetAttributes(name === "orders" ? ["domain:finance"] : []),
      ),
  });
  const refused = await stable(await get(closed, annotationPath, cookie));
  expect(refused).toEqual(
    await stable(
      await get(
        closed,
        annotationPath.replace("net_sales", "no_metric"),
        cookie,
      ),
    ),
  );
  expect(refused.status).toBe(404);
});

it("writes one audit row per read before rows are returned", async () => {
  const built = build([]);
  const app = application(built.auth);
  const cookie = await signIn(built, ["viewer"]);
  await migrator.query(
    "delete from audit_event where resource_kind = 'record_read'",
  );
  expect((await get(app, entityPath(), cookie)).status).toBe(200);
  const { rows } = await migrator.query(
    "select resource_id, decision, status from audit_event where resource_kind = 'record_read'",
  );
  expect(rows).toEqual([
    { resource_id: "record:partner_note", decision: "allow", status: "ok" },
  ]);
});

it("answers unavailable with no rows when the audit cannot record, or Cerbos is down", async () => {
  const built = build([]);
  const cookie = await signIn(built, ["viewer"]);
  for (const app of [
    application(built.auth, open, real, brokenAudit),
    application(built.auth, open, down),
  ])
    for (const path of [
      entityPath(),
      annotationPath,
      `/records/partner_note/${noteId}/history`,
    ]) {
      const response = await get(app, path, cookie);
      expect(response.status, path).toBe(503);
      const text = await response.text();
      expect(text).toContain("unavailable");
      expect(text).not.toContain("called");
    }
});

it("refuses more than 200 keys with a code, and malformed input with invalid_input", async () => {
  const built = build([]);
  const app = application(built.auth);
  const cookie = await signIn(built, ["viewer"]);
  const many = Array.from(
    { length: 201 },
    (_, index) => `k${String(index)}`,
  ).join(",");
  const response = await get(app, `/records/partner_note?keys=${many}`, cookie);
  expect(response.status).toBe(400);
  expect(await body(response)).toMatchObject({
    error: "records.too_many_keys",
    field: "keys",
    value: "201",
  });
  const exact = Array.from(
    { length: 200 },
    (_, index) => `k${String(index)}`,
  ).join(",");
  expect(
    (await get(app, `/records/partner_note?keys=${exact}`, cookie)).status,
  ).toBe(200);
  for (const bad of [
    "/records/partner_note",
    "/records/annotation?metric=net_sales&from=2026-02-31&to=2026-03-01",
    "/records/annotation?metric=net_sales&from=2026-03-01",
    "/records/partner_note?keys=a&other=b",
  ])
    expect((await get(app, bad, cookie)).status, bad).toBe(400);
});

it("answers a declared type read in the wrong form byte for byte like a missing type", async () => {
  const built = build([]);
  const app = application(built.auth);
  const cookie = await signIn(built, ["viewer"]);
  const missingByKeys = await stable(
    await get(app, "/records/no_such_type?keys=a", cookie),
  );
  const attachByKeys = await stable(
    await get(app, "/records/annotation?keys=a", cookie),
  );
  expect(attachByKeys).toEqual(missingByKeys);
  expect(missingByKeys.status).toBe(404);
  const missingByRange = await stable(
    await get(
      app,
      "/records/no_such_type?metric=net_sales&from=2026-03-01&to=2026-03-31",
      cookie,
    ),
  );
  const entityByRange = await stable(
    await get(
      app,
      "/records/partner_note?metric=net_sales&from=2026-03-01&to=2026-03-31",
      cookie,
    ),
  );
  expect(entityByRange).toEqual(missingByRange);
  expect(entityByRange.status).toBe(404);
  expect(entityByRange.body).not.toContain("invalid_query");
});

it("decides an entity type's history before the store is read, and reads an attach type's history", async () => {
  const built = build([]);
  const viewer = await signIn(built, ["viewer"]);
  const reads: string[] = [];
  const spy: typeof store = {
    ...store,
    history: (...args) => {
      reads.push(args[0]);
      return store.history(...args);
    },
  };
  const denied = application(built.auth, restrictedPartners, real, audit, spy);
  expect(
    (await get(denied, `/records/partner_note/${noteId}/history`, viewer))
      .status,
  ).toBe(404);
  expect(
    (await get(denied, `/records/no_such_type/${noteId}/history`, viewer))
      .status,
  ).toBe(404);
  expect(reads).toEqual([]);
  const allowed = application(built.auth, open, real, audit, spy);
  const attach = await body(
    await get(allowed, `/records/annotation/${annotationId}/history`, viewer),
  );
  expect(attach.records).toMatchObject([
    { id: annotationId, metric: "net_sales" },
  ]);
  expect(reads).toEqual(["annotation"]);
});

it("refuses a key longer than 1024 characters with a code", async () => {
  const built = build([]);
  const app = application(built.auth);
  const cookie = await signIn(built, ["viewer"]);
  const response = await get(
    app,
    `/records/partner_note?keys=a,${"k".repeat(1025)}`,
    cookie,
  );
  expect(response.status).toBe(400);
  expect(await body(response)).toMatchObject({
    error: "invalid_input",
    field: "keys",
  });
});

it("reads all annotation narrowings for a check-in after the same dataset decision", async () => {
  const built = build([]);
  const cookie = await signIn(built, ["viewer"]);
  const session = await built.auth.api.getSession({
    headers: new Headers({ cookie }),
  });
  if (!session) throw new Error("Missing reader");
  const principal: Principal = {
    kind: "person",
    id: session.user.id,
    roles: ["viewer"],
    attributes: {},
    via: "browser",
    client_id: null,
  };
  const service = createRecordService({
    store,
    authorizer: real,
    catalog: open,
    recordTypes: RECORD_TYPES,
    pool,
    audit,
  });
  const query = { metric: "net_sales", from: "2026-03-01", to: "2026-03-31" };
  expect(
    (
      await service.listByAttachment(principal, "annotation", query)
    ).records.map((record) => record.id),
  ).toContain(annotationId);
  expect(
    (
      await service.listByAttachment(principal, "annotation", {
        ...query,
        narrow: {},
      })
    ).records,
  ).toEqual([]);
  const restricted = createRecordService({
    store,
    authorizer: real,
    catalog: {
      ...open,
      attributes: () => Promise.resolve(datasetAttributes(["domain:finance"])),
    },
    recordTypes: RECORD_TYPES,
    pool,
    audit,
  });
  await expect(
    restricted.listByAttachment(principal, "annotation", query),
  ).rejects.toMatchObject({ status: 404 });
});

it.each(["2026-99-99", "2026-02-30", "9999-13-01"])(
  "refuses invalid attachment date %s with a stable client error",
  async (date) => {
    const built = build([]);
    const app = application(built.auth);
    const cookie = await signIn(built, ["viewer"]);
    const response = await get(
      app,
      `/records/annotation?metric=net_sales&from=${date}&to=2026-12-31`,
      cookie,
    );
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain("RangeError");
  },
);

it("reads a comma-bearing entity key without reading either separate entity", async () => {
  const built = build([]);
  const app = application(built.auth);
  const cookie = await signIn(built, ["viewer"]);
  const query = new URLSearchParams({ keys_json: JSON.stringify(["A,B"]) });
  const response = await get(
    app,
    `/records/partner_note?${query.toString()}`,
    cookie,
  );
  expect(response.status).toBe(200);
  expect((await body(response)).records).toMatchObject([
    { key: "A,B", fields: { text: "exact A,B" } },
  ]);
  const separate = await body(
    await get(app, "/records/partner_note?keys=A,B", cookie),
  );
  expect(separate.records).toHaveLength(2);
  if (!Array.isArray(separate.records)) throw new Error("Missing records");
  expect(
    separate.records.map((record: { key: string }) => record.key).sort(),
  ).toEqual(["A", "B"]);
  expect(
    (await get(app, `/records/partner_note?${query.toString()}&keys=A`, cookie))
      .status,
  ).toBe(400);
});

// Spec 2026-11-28 decision 5: a note's narrow is a dimension value, masked
// per reader on the list and the history as a query masks the dimension.
const NARROW_KEY = maskingKey("4b".repeat(32));
const CUSTOMER = "orders.customer_id";
const TAG_NODES = ["dimension:orders.country", `dimension:${CUSTOMER}`];
const piiPolicy = (mask: "sha256" | "deny") =>
  migrator.query(
    `insert into catalog_node (id, kind, layer, name, description, attrs)
     values ('policy_tag:pii', 'policy_tag', 'semantic', 'pii', 'Identifies a person.',
       jsonb_build_object('name', 'pii', 'description', 'Identifies a person.',
         'applies_when', 'At the source.', 'examples', '["email"]'::jsonb,
         'not_examples', '[]'::jsonb, 'owner', null, 'mask', $1::text,
         'aggregates', case when $1 = 'deny' then 'deny' else 'count_only' end))
     on conflict (id) do update set attrs = excluded.attrs`,
    [mask],
  );
const hashOf = (value: string) =>
  String(
    maskCell(
      value,
      tagPolicy("pii", null, { mask: "sha256", aggregates: "count_only" }),
      "text",
      NARROW_KEY,
    ),
  );

// The mart column orders.country reads, untagged. A dimension the catalog
// records no edge for may read any column of its model, so it would take
// the model's tags (review M1).
const COUNTRY_COLUMN = "dbt_column:fct_orders.country";

/**
 * Tags orders.customer_id pii, and records that orders.country reads an
 * untagged column, as the catalog sync does. Removed when the test ends.
 */
async function tagCustomers() {
  onTestFinished(async () => {
    await migrator.query(
      "delete from catalog_node where id = any($1::text[])",
      [[...TAG_NODES, COUNTRY_COLUMN, "policy_tag:pii"]],
    );
  });
  await migrator.query(
    `insert into catalog_node (id, kind, layer, name, attrs, datasets) values
     ($1, 'dimension', 'semantic', 'country', '{}'::jsonb, array['orders']),
     ($2, 'dimension', 'semantic', 'customer_id', '{"policy_tags":["pii"]}'::jsonb, array['orders']),
     ($3, 'dbt_column', 'mart', 'country', '{}'::jsonb, array['orders'])
     on conflict (id) do update set attrs = excluded.attrs`,
    [...TAG_NODES, COUNTRY_COLUMN],
  );
  await migrator.query(
    "insert into catalog_edge (child_id, parent_id, level, edge_type) values ($1, $2, 'column', 'reads') on conflict do nothing",
    [TAG_NODES[0], COUNTRY_COLUMN],
  );
  await piiPolicy("sha256");
}

/** Tags orders.customer_id pii, lets notes narrow by it, and writes one note. */
async function taggedNote(customer: string, year: string) {
  const types = RECORD_TYPES.map((type) =>
    type.name === "annotation" && type.attach
      ? {
          ...type,
          attach: { ...type.attach, narrow_by: ["orders.country", CUSTOMER] },
        }
      : type,
  );
  await deployRecordTypes(roleUrl("migrator"), types);
  await tagCustomers();
  const writer = await addRecordWriter(migrator);
  const id = randomUUID();
  await migrator.query(
    `insert into record(id,type,attach_metric,attach_from,attach_to,narrow,created_by,created_by_kind)
     values ($1,'annotation','net_sales',$4::date,$5::date,$2::jsonb,$3,'person')`,
    [
      id,
      JSON.stringify({ "orders.country": "DK", [CUSTOMER]: customer }),
      writer.id,
      `${year}-05-10`,
      `${year}-05-12`,
    ],
  );
  await migrator.query(
    `insert into record_version(record_id,version,fields,author) values ($1,1,'{"text":"one customer"}'::jsonb,$2)`,
    [id, writer.id],
  );
  // Records are insert only, so each test writes in a year of its own; the
  // wider type stays, as these tests run last.
  const window = { from: `${year}-05-01`, to: `${year}-05-31` };
  return {
    id,
    types,
    writer,
    window,
    path: `/records/annotation?metric=net_sales&from=${window.from}&to=${window.to}`,
  };
}
const maskedService = (
  types: CatalogRecordType[],
  catalog: DatasetCatalog = open,
  queries?: ReturnType<typeof provenValues>,
  apps: readonly ProjectApp[] = [],
) =>
  createRecordService({
    store,
    authorizer: real,
    catalog,
    recordTypes: types,
    apps,
    pool,
    audit,
    maskingKey: NARROW_KEY,
    ...(queries && { queries }),
  });
const maskedApp = (
  built: ReturnType<typeof build>,
  service: ReturnType<typeof maskedService>,
) =>
  createApp({
    pool,
    auth: built.auth,
    logger,
    gitSha: "test",
    recordService: service,
    apiKeys: apiKeyRuntime(pool),
  });
const REAL_CUSTOMER = "customer-4711";

it("masks a tagged narrow on the list and the history for a reader without the tag, audits it, and keeps a denied note", async () => {
  const { id, types, path: listing } = await taggedNote(REAL_CUSTOMER, "2027");
  const hashed = hashOf(REAL_CUSTOMER);
  expect(hashed).toMatch(/^h_[0-9a-f]{16}$/u);
  const built = build([]);
  const app = maskedApp(built, maskedService(types));
  const viewer = await signIn(built, ["viewer"]);
  const reader = await signIn(built, ["viewer", "pii_reader"]);
  const paths = [
    `${listing}&include_narrower=true`,
    `/records/annotation/${id}/history`,
  ];
  const read = async (path: string, cookie: string) => {
    const response = await get(app, path, cookie);
    expect(response.status).toBe(200);
    const answer = z
      .object({
        records: z.array(
          z.looseObject({
            id: z.string(),
            narrow: z.record(z.string(), z.string()),
            masked_fields: z.array(z.unknown()).optional(),
          }),
        ),
      })
      .parse(await response.json());
    const { rows } = await migrator.query<{ after: unknown }>(
      "select after from audit_event where request_id=$1 and resource_kind='record_read'",
      [response.headers.get("x-request-id")],
    );
    return {
      note: answer.records.find((record) => record.id === id),
      audit: rows,
    };
  };
  const listed = (mask: string) => [
    { field: `narrow.${CUSTOMER}`, tag: "pii", mask, semantic_field: CUSTOMER },
  ];
  for (const path of paths) {
    // The plain reader gets the keyed hash a query shows for the value.
    const plain = await read(path, viewer);
    expect(plain.note?.narrow).toEqual({
      "orders.country": "DK",
      [CUSTOMER]: hashed,
    });
    expect(plain.note?.masked_fields).toEqual(listed("sha256"));
    expect(plain.audit).toEqual([{ after: { unmasked: [], masked: ["pii"] } }]);
    // The pii reader gets the value as written.
    const clear = await read(path, reader);
    expect(clear.note?.narrow).toEqual({
      "orders.country": "DK",
      [CUSTOMER]: REAL_CUSTOMER,
    });
    expect(clear.note?.masked_fields).toBeUndefined();
    expect(clear.audit).toEqual([{ after: { unmasked: ["pii"], masked: [] } }]);
  }
  // A read whose keys carry no tag, in a tagged catalog, records empty lists,
  // as a query that reads no tagged column does (review L1).
  const untagged = await get(
    app,
    `${listing}&narrow.orders.country=DK`,
    viewer,
  );
  expect(untagged.status).toBe(200);
  expect(
    (
      await migrator.query<{ after: unknown }>(
        "select after from audit_event where request_id=$1 and resource_kind='record_read'",
        [untagged.headers.get("x-request-id")],
      )
    ).rows,
  ).toEqual([{ after: { unmasked: [], masked: [] } }]);
  // deny leaves the value out of narrow, lists it, and keeps the note.
  await piiPolicy("deny");
  for (const path of paths) {
    const plain = await read(path, viewer);
    expect(plain.note?.narrow).toEqual({ "orders.country": "DK" });
    expect(plain.note?.masked_fields).toEqual(listed("deny"));
    expect(plain.audit).toEqual([{ after: { unmasked: [], masked: ["pii"] } }]);
    const clear = await read(path, reader);
    expect(clear.note?.narrow).toEqual({
      "orders.country": "DK",
      [CUSTOMER]: REAL_CUSTOMER,
    });
  }
});

it("refuses a filter on a masked narrow key alike for a matching, a missing and a hashed value, so narrow matching is no equality oracle", async () => {
  const { types, path, window } = await taggedNote(REAL_CUSTOMER, "2028");
  const hashed = hashOf(REAL_CUSTOMER);
  const built = build([]);
  const service = maskedService(types);
  const app = maskedApp(built, service);
  const viewer = await signIn(built, ["viewer"]);
  const reader = await signIn(built, ["viewer", "pii_reader"]);
  const probes = (value: string) =>
    ["true", "false"].map(
      (narrower) =>
        `${path}&include_narrower=${narrower}&narrow.${CUSTOMER}=${encodeURIComponent(value)}`,
    );
  const plain: Principal = {
    kind: "person",
    id: "narrow-oracle",
    roles: ["viewer"],
    attributes: {},
    via: "browser",
    client_id: null,
  };
  for (const [mask, code] of [
    ["sha256", "masked_field_filter"],
    ["deny", "masked_field_denied"],
  ] as const) {
    await piiPolicy(mask);
    const answers = new Set<string>();
    for (const value of [REAL_CUSTOMER, "customer-0000", hashed])
      for (const path of probes(value)) {
        const response = await stable(await get(app, path, viewer));
        expect(response.status).toBe(403);
        answers.add(response.body);
      }
    // One body for every probe: nothing tells a match from a miss.
    expect([...answers]).toHaveLength(1);
    expect(JSON.parse([...answers][0] ?? "{}")).toMatchObject({
      error: code,
      field: `narrow.${CUSTOMER}`,
      value: "pii",
    });
    // A picked member of the masked breakdown answers no note, match or miss.
    for (const value of [REAL_CUSTOMER, "customer-0000", hashed])
      expect(
        await service.metricNotes(plain, "net_sales", {
          ...window,
          member: { breakdown: "customer_id", field: CUSTOMER, value },
        }),
      ).toEqual({ annotations: [], annotations_truncated: 0 });
    // The pii reader filters freely: a match finds the note, a miss does not.
    const hit = await body(
      await get(app, probes(REAL_CUSTOMER)[0] ?? "", reader),
    );
    expect(hit.records).toHaveLength(1);
    const miss = await body(
      await get(app, probes("customer-0000")[0] ?? "", reader),
    );
    expect(miss.records).toEqual([]);
  }
});

it("refuses a row rule on a narrow key masked for the reader, as a query refuses a row rule on a masked column, and applies it for a pii reader", async () => {
  const {
    id,
    types,
    writer,
    window: year,
  } = await taggedNote(REAL_CUSTOMER, "2029");
  const digest = "d".repeat(64);
  onTestFinished(await publishRecordRowPolicy(migrator, "orders", digest));
  const ruled = maskedService(types, {
    ...open,
    semanticSourceDigest: digest,
    rowRules: (dataset) =>
      dataset === "orders" ? [{ field: CUSTOMER, attribute: "customers" }] : [],
  });
  const principal = (roles: string[], customers: string[]): Principal => ({
    kind: "person",
    id: writer.id,
    roles,
    attributes: { customers },
    via: "browser",
    client_id: null,
  });
  const window = { metric: "net_sales", ...year, narrower: true };
  const refusal = {
    status: 403,
    code: "masked_field_filter",
    field: `narrow.${CUSTOMER}`,
    value: "pii",
  };
  // What a read answers, to the byte a route would send of it.
  const answer = (read: Promise<unknown>) =>
    read.then(
      () => "answered",
      (error: unknown) =>
        error instanceof ServiceError
          ? JSON.stringify([
              error.status,
              error.code,
              error.message,
              error.field,
              error.value,
              error.rule,
              error.suggestion,
            ])
          : "failed",
    );
  // The rule's filter is a filter on a masked value: the list is refused
  // whether or not the rule would match the note. The history answers like
  // a missing record (review M2): a refusal only for an id that exists
  // would tell the reader it does.
  const missing = randomUUID();
  for (const customers of [[REAL_CUSTOMER], ["customer-0000"]]) {
    const plain = principal(["viewer"], customers);
    await expect(
      ruled.listByAttachment(plain, "annotation", window),
    ).rejects.toMatchObject(refusal);
    await expect(ruled.history(plain, "annotation", id)).rejects.toMatchObject({
      status: 404,
      code: "record_type_not_found",
    });
    expect(await answer(ruled.history(plain, "annotation", id))).toBe(
      await answer(ruled.history(plain, "annotation", missing)),
    );
    // The deny row keeps the masking decided before the refusal (review L1).
    const request = randomUUID();
    await ruled.history(plain, "annotation", id, request).catch(() => null);
    const { rows } = await migrator.query<{ after: unknown }>(
      "select after from audit_event where request_id=$1 and resource_kind='record_read'",
      [request],
    );
    expect(rows).toEqual([{ after: { unmasked: [], masked: ["pii"] } }]);
    // A metric's notes fail closed to none, as its chart is refused.
    expect(
      await ruled.metricNotes(plain, "net_sales", {
        from: window.from,
        to: window.to,
      }),
    ).toEqual({ annotations: [], annotations_truncated: 0 });
  }
  // A reader who may unmask pii is limited by the rule as before.
  const allowed = await ruled.listByAttachment(
    principal(["viewer", "pii_reader"], [REAL_CUSTOMER]),
    "annotation",
    window,
  );
  expect(allowed.records.map((record) => record.narrow)).toEqual([
    { "orders.country": "DK", [CUSTOMER]: REAL_CUSTOMER },
  ]);
  const other = await ruled.listByAttachment(
    principal(["viewer", "pii_reader"], ["customer-0000"]),
    "annotation",
    window,
  );
  expect(other.records).toEqual([]);
});

// Review H1: a budget write refused for a period another record holds names
// that record by id, grain and dates, and its split by dimension, never by
// value. A split value is a dimension value a policy tag may mask for the
// writer, so naming it would answer what the reader's list masks.
it("names a conflicting budget by id, grain and dates, never by any record's split value, for a writer with or without the tag", async () => {
  const metric = `pii_split_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const budget = budgetType([{ metric, dataset: "orders" }]);
  budget.split_by = { [metric]: ["customer", "country"] };
  const types = [...RECORD_TYPES, budget];
  await deployRecordTypes(roleUrl("migrator"), types);
  const node = `metric:orders.${metric}`;
  onTestFinished(async () => {
    await migrator.query("delete from catalog_node where id = $1", [node]);
  });
  await migrator.query(
    `insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs)
      values ($1,'metric','semantic',$2,'orders',array['orders'],$3::jsonb)`,
    [
      node,
      metric,
      JSON.stringify({
        tags: ["budget:finance", "rollup:sum"],
        values: {
          breakdowns: { customer: CUSTOMER, country: "orders.country" },
        },
      }),
    ],
  );
  await tagCustomers();
  // Two customers hold January; the spellings are what no plain writer may read.
  const SECRETS = ["Customer-Secret-4711", "Customer-Secret-4712"];
  const holder = await addRecordWriter(migrator);
  const held: string[] = [];
  for (const secret of SECRETS) {
    const {
      rows: [row],
    } = await migrator.query<{ id: string }>(
      `with inserted as (
        insert into record(type,attach_metric,attach_from,attach_to,attach_grain,narrow,created_by,created_by_kind)
        values ('budget',$1,'2049-01-01','2049-01-31','month',$2::jsonb,$3,'person')
        returning id
      ), versioned as (
        insert into record_version(record_id,version,fields,author)
        select id,1,'{"value":10}'::jsonb,$3 from inserted returning record_id
      ) select record_id as id from versioned`,
      [metric, JSON.stringify({ customer: secret }), holder.id],
    );
    if (row === undefined) throw new Error("Missing budget fixture");
    held.push(row.id);
  }
  const [first = ""] = [...held].sort();
  const actions: CatalogAction[] = [
    {
      name: "set_budget",
      label: "Set budget",
      entity: "orders.day",
      fields: [{ name: "value", type: "number", required: true }],
      target: { records: "budget" },
      roles: ["finance_budget_owner"],
    },
  ];
  const recordStore = createRecordStore(pool, real, {
    actions,
    record_types: types,
  });
  const built = build([]);
  // The budget's own value carries no tag: the metric is proved open.
  const values = provenValues({ pool, authorizer: real });
  const app = createApp({
    pool,
    auth: built.auth,
    logger,
    gitSha: "test",
    apiKeys: apiKeyRuntime(pool),
    recordService: maskedService(types, open, values),
    actionService: createActionService({
      assistants: "run_at_once",
      limiter: noLimit,
      actions,
      recordTypes: types,
      authorizer: real,
      logger,
      pool,
      audit,
      records: recordStore,
      catalog: open,
      queries: values,
    }),
  });
  const plain = await signIn(built, ["viewer", "finance_budget_owner"]);
  const reader = await signIn(built, [
    "viewer",
    "finance_budget_owner",
    "pii_reader",
  ]);
  const write = (
    cookie: string,
    period: { grain: string; from: string; to: string },
    narrow: Record<string, string>,
  ) =>
    from(app, "/api/v1/actions/set_budget", {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE, cookie },
      body: JSON.stringify({
        attach_metric: metric,
        attach_grain: period.grain,
        attach_from: period.from,
        attach_to: period.to,
        narrow,
        fields: { value: "10" },
      }),
    });
  const january = { grain: "month", from: "2049-01-01", to: "2049-01-31" };
  const holds = (id: string, split: string) =>
    `record ${id} holds the month from 2049-01-01 to 2049-01-31, split by ${split}`;
  const cases: {
    code: string;
    field: string;
    period: { grain: string; from: string; to: string };
    narrow: Record<string, string>;
    rule: string;
    value: string | undefined;
    suggestion?: string;
  }[] = [
    {
      code: "records.split_value_case",
      field: "narrow",
      period: { grain: "month", from: "2049-02-01", to: "2049-02-28" },
      narrow: { customer: SECRETS[0]?.toUpperCase() ?? "" },
      rule: `one NFKC casefold spelling per live split value across all periods: ${holds(held[0] ?? "", "customer")} on a value that differs from yours only in case or width`,
      value: held[0],
      suggestion: `Send the customer value exactly as record ${held[0] ?? ""} spells it: read that record, then copy its narrow.customer.`,
    },
    {
      code: "records.split_and_total",
      field: "narrow",
      period: january,
      narrow: {},
      rule: `one budget level per metric and period: ${holds(first, "customer")}`,
      value: first,
    },
    {
      code: "records.split_conflict",
      field: "narrow",
      period: january,
      narrow: { country: "DK" },
      rule: `one split dimension per metric and period: ${holds(first, "customer")}`,
      value: first,
    },
    {
      code: "records.period_overlaps",
      field: "attach_from",
      period: { grain: "quarter", from: "2049-01-01", to: "2049-03-31" },
      narrow: { customer: "customer-new-0001" },
      rule: `aligned periods for every split value: ${holds(first, "customer")}`,
      value: first,
    },
  ];
  // A budget set on a held period and value edits that record, so the route
  // never answers period_taken for a budget. The trigger still refuses a
  // second record there, and the refusal it hands the route names the holder
  // by id.
  const taken = recordProblem(
    await migrator
      .query(
        `insert into record(type,attach_metric,attach_from,attach_to,attach_grain,narrow,created_by,created_by_kind)
         values ('budget',$1,'2049-01-01','2049-01-31','month',$2::jsonb,$3,'person')`,
        [metric, JSON.stringify({ customer: SECRETS[1] }), holder.id],
      )
      .then(
        () => null,
        (error: unknown) => error,
      ),
  );
  expect(taken).toMatchObject({
    code: "records.period_taken",
    field: "attach_from",
    value: held[1],
    rule: `one record per metric, period and split value: ${holds(held[1] ?? "", "customer")}`,
  });
  const bodies: string[] = [JSON.stringify(taken)];
  // The writer who may unmask pii gets each refusal, by id.
  for (const each of cases) {
    const refused = await write(reader, each.period, each.narrow);
    expect(refused.status).toBe(409);
    const text = await refused.text();
    bodies.push(text);
    expect(JSON.parse(text)).toMatchObject({
      error: each.code,
      field: each.field,
      value: each.value,
      rule: each.rule,
      suggestion: expect.stringMatching(/\S/) as unknown,
      ...(each.suggestion && { suggestion: each.suggestion }),
    });
  }
  // The plain writer gets the two refusals a total or an unmasked split
  // meets, by id. A write narrowed by customer, masked for them, is refused
  // before Postgres compares it with any record (review L2): one body for a
  // value that differs from a held spelling only in case, one no record
  // holds, and one a record holds, which a set would otherwise edit.
  for (const each of cases.filter((one) => !("customer" in one.narrow))) {
    const refused = await write(plain, each.period, each.narrow);
    expect(refused.status).toBe(409);
    const text = await refused.text();
    bodies.push(text);
    expect(JSON.parse(text)).toMatchObject({
      error: each.code,
      field: each.field,
      value: each.value,
      rule: each.rule,
    });
  }
  const masked = new Set<string>();
  for (const each of [
    ...cases.filter((one) => "customer" in one.narrow),
    { period: january, narrow: { customer: SECRETS[1] ?? "" } },
  ]) {
    const refused = await stable(await write(plain, each.period, each.narrow));
    expect(refused.status).toBe(403);
    masked.add(refused.body);
  }
  expect([...masked]).toHaveLength(1);
  expect(JSON.parse([...masked][0] ?? "{}")).toMatchObject({
    error: "masked_field_filter",
    field: "narrow.customer",
    value: "pii",
  });
  bodies.push(...masked);
  const count = await migrator.query<{ count: number }>(
    "select count(*)::int as count from record where attach_metric=$1",
    [metric],
  );
  expect(count.rows[0]?.count).toBe(2);
  // No record's spelling, in any case, reaches any body.
  for (const text of bodies)
    for (const secret of SECRETS)
      expect(text.toLowerCase()).not.toContain(secret.toLowerCase());
  // The plain writer reads the holder's split masked; the pii writer reads
  // the spelling the refusal points at, and a write in it passes.
  const listing = `/records/budget?metric=${metric}&from=2049-01-01&to=2049-12-31&include_narrower=true`;
  const listed = async (cookie: string) => {
    const response = await get(app, listing, cookie);
    expect(response.status).toBe(200);
    return z
      .object({
        records: z.array(
          z.looseObject({
            id: z.string(),
            narrow: z.record(z.string(), z.string()),
          }),
        ),
      })
      .parse(await response.json())
      .records.find((record) => record.id === held[0])?.narrow;
  };
  expect(await listed(plain)).toEqual({
    customer: hashOf(SECRETS[0] ?? ""),
  });
  const spelled = await listed(reader);
  expect(spelled).toEqual({ customer: SECRETS[0] });
  expect(
    (
      await write(
        reader,
        { grain: "month", from: "2049-02-01", to: "2049-02-28" },
        spelled ?? {},
      )
    ).status,
  ).toBe(200);
});

const findAnswer = z.object({
  records: z.array(
    z.object({
      id: z.string(),
      key: z.string().nullable(),
      fields: z.record(z.string(), z.unknown()),
      narrow: z.record(z.string(), z.string()),
      author_name: z.string().nullable(),
    }),
  ),
  next_cursor: z.string().nullable(),
});
const findPath = (type: string, query: Record<string, string>) =>
  `/records/${type}/find?${new URLSearchParams(query).toString()}`;

it("finds records by choice filter in pages, newest update first, without hidden or foreign records", async () => {
  const built = build([]);
  const app = application(built.auth);
  const cookie = await signIn(built, ["viewer"]);
  const person = await addRecordWriter(migrator);
  const author: Principal = {
    kind: "person",
    id: person.id,
    roles: ["account_manager"],
    attributes: {},
    via: "browser",
    client_id: null,
    connection: { kind: "session", id: person.session },
  };
  const own = `F-${randomUUID()}`;
  const made: string[] = [];
  for (const [kind, text] of [
    ["visit", "first"],
    ["call", "second"],
    ["visit", "third"],
  ] as const)
    made.push(
      (
        await store.createRecord(
          author,
          randomUUID(),
          "partner_note",
          { entity_key: own },
          { text, kind },
        )
      ).id,
    );
  const hidden = await store.createRecord(
    author,
    randomUUID(),
    "partner_note",
    { entity_key: own },
    { text: "secret", kind: "visit" },
  );
  await store.hideRecord(author, randomUUID(), "partner_note", hidden.id);
  const read = async (query: Record<string, string>) => {
    const answer = await body(
      await get(app, findPath("partner_note", query), cookie),
    );
    const parsed = findAnswer.safeParse(answer);
    if (!parsed.success) throw new Error(JSON.stringify(answer));
    return parsed.data;
  };
  const first = await read({ key: own, "where.kind": "visit", page_size: "1" });
  expect(first.records.map((each) => each.fields.text)).toEqual(["third"]);
  expect(first.next_cursor).toMatch(/^s1\.[A-Za-z0-9_-]{100,200}$/);
  const second = await read({
    key: own,
    "where.kind": "visit",
    page_size: "1",
    cursor: first.next_cursor ?? "",
  });
  expect(second.records.map((each) => each.fields.text)).toEqual(["first"]);
  expect(second.next_cursor).toBeNull();
  const calls = await read({ key: own, "where.kind": "call" });
  expect(calls.records.map((each) => each.id)).toEqual([made[1]]);
  const every = await read({ key: own });
  expect(every.records.map((each) => each.author_name)).toEqual(
    Array(3).fill("Records test"),
  );
  expect(JSON.stringify(every)).not.toContain("secret");
  // A key of another entity is no part of this list.
  expect(every.records.every((each) => each.key === own)).toBe(true);
});

it("finds an attach type by metric and period, and across the metrics the reader may read", async () => {
  const built = build([]);
  const app = application(built.auth);
  const cookie = await signIn(built, ["viewer"]);
  const inPeriod = findAnswer.parse(
    await body(
      await get(
        app,
        findPath("annotation", {
          metric: "net_sales",
          from: "2026-03-01",
          to: "2026-03-31",
        }),
        cookie,
      ),
    ),
  );
  expect(inPeriod.records.map((each) => each.id)).toContain(annotationId);
  expect(
    inPeriod.records.find((each) => each.id === annotationId)?.narrow,
  ).toEqual({
    "orders.country": "DK",
  });
  const outside = findAnswer.parse(
    await body(
      await get(
        app,
        findPath("annotation", {
          metric: "net_sales",
          from: "2025-01-01",
          to: "2025-01-31",
        }),
        cookie,
      ),
    ),
  );
  expect(outside.records.map((each) => each.id)).not.toContain(annotationId);
  // Across every metric the reader may read, a page at a time: the shared
  // database holds more notes than one page, so read on until the note shows.
  const across: string[] = [];
  let more: string | null = null;
  do {
    const page: z.infer<typeof findAnswer> = findAnswer.parse(
      await body(
        await get(
          app,
          findPath("annotation", {
            page_size: "200",
            ...(more !== null && { cursor: more }),
          }),
          cookie,
        ),
      ),
    );
    across.push(...page.records.map((each) => each.id));
    more = page.next_cursor;
  } while (more !== null && !across.includes(annotationId));
  expect(across).toContain(annotationId);
  // A dataset the reader may not query takes the metric with it.
  const denied = application(built.auth, restrictedPartners);
  const none = await stable(
    await get(
      denied,
      findPath("annotation", {
        metric: "net_sales",
        from: "2026-03-01",
        to: "2026-03-31",
      }),
      cookie,
    ),
  );
  expect(none.status).toBe(200);
  expect(none.body).toContain(annotationId);
  const closed = await stable(
    await get(
      application(built.auth, {
        names: () => ["partners", "orders"],
        attributes: () =>
          Promise.resolve(datasetAttributes(["domain:finance"])),
      }),
      findPath("annotation", {}),
      cookie,
    ),
  );
  // Metrics the reader may not read are absent, as on the screens: an empty page.
  expect(closed.status).toBe(200);
  expect(JSON.parse(closed.body)).toEqual({ records: [], next_cursor: null });
});

it("refuses a filter the type cannot answer with a code, the field, the rule and a suggestion, only after the decision", async () => {
  const built = build([]);
  const app = application(built.auth);
  const cookie = await signIn(built, ["viewer"]);
  const refused = async (type: string, query: Record<string, string>) => {
    const response = await get(app, findPath(type, query), cookie);
    return { status: response.status, body: await body(response) };
  };
  expect(await refused("partner_note", { "where.text": "x" })).toMatchObject({
    status: 400,
    body: {
      error: "records.filter_not_choice",
      field: "where.text",
      suggestion: "Filter by kind.",
    },
  });
  expect(await refused("partner_note", { "where.kind": "nope" })).toMatchObject(
    {
      status: 400,
      body: {
        error: "records.filter_value",
        field: "where.kind",
        value: "nope",
        suggestion: "Use call, visit, contract.",
      },
    },
  );
  expect(
    await refused("partner_note", {
      metric: "net_sales",
      from: "2026-03-01",
      to: "2026-03-31",
    }),
  ).toMatchObject({ body: { error: "records.filter_form", field: "metric" } });
  expect(await refused("annotation", { key: "a" })).toMatchObject({
    body: { error: "records.filter_form", field: "key" },
  });
  expect(await refused("annotation", { "where.text": "x" })).toMatchObject({
    body: { error: "records.filter_not_choice" },
  });
  expect(
    await refused("annotation", { metric: "orders.net_sales" }),
  ).toMatchObject({
    body: { error: "records.metric_qualified" },
  });
  const malformed: Record<string, string>[] = [
    { page_size: "0" },
    { page_size: "201" },
    { page_size: "1.5" },
    { cursor: "x" },
    { cursor: "2026-01-01T00:00:00Z_not-a-uuid" },
    { from: "2026-03-01" },
    { metric: "net_sales", from: "2026-03-02", to: "2026-03-01" },
    { from: "2026-03-01", to: "2026-03-02" },
    { "where.Kind": "call" },
    { other: "x" },
    { "narrow.x": "y" },
    {
      "where.a": "x",
      "where.b": "x",
      "where.c": "x",
      "where.d": "x",
      "where.e": "x",
    },
  ];
  for (const bad of malformed)
    expect(
      (await refused("partner_note", bad)).status,
      JSON.stringify(bad),
    ).toBe(400);
  // The suggestion about a type's choices is never given for a type the reader cannot read.
  const denied = application(built.auth, restrictedPartners);
  const missing = await stable(
    await get(denied, findPath("no_such_type", { "where.text": "x" }), cookie),
  );
  expect(
    await stable(
      await get(
        denied,
        findPath("partner_note", { "where.text": "x" }),
        cookie,
      ),
    ),
  ).toEqual(missing);
  expect(missing.body).not.toContain("kind");
});

it("answers 401 without a credential, 503 when the audit or Cerbos is down, and audits one read", async () => {
  const built = build([]);
  const cookie = await signIn(built, ["viewer"]);
  expect(
    (await get(application(build([]).auth), findPath("partner_note", {})))
      .status,
  ).toBe(401);
  for (const app of [
    application(built.auth, open, real, brokenAudit),
    application(built.auth, open, down),
  ]) {
    const response = await get(app, findPath("partner_note", {}), cookie);
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("called");
  }
  await migrator.query(
    "delete from audit_event where resource_kind = 'record_read'",
  );
  expect(
    (
      await get(
        application(built.auth),
        findPath("partner_note", { key }),
        cookie,
      )
    ).status,
  ).toBe(200);
  const { rows } = await migrator.query(
    "select resource_id, decision, status from audit_event where resource_kind = 'record_read'",
  );
  expect(rows).toEqual([
    { resource_id: "record:partner_note", decision: "allow", status: "ok" },
  ]);
});

it("lists neither targets, a page export's reader nor an unknown type, and says nothing of a type the reader may not read", async () => {
  const person = await addRecordWriter(migrator);
  const principal: Principal = {
    kind: "person",
    id: person.id,
    roles: ["viewer"],
    attributes: {},
    via: "browser",
    client_id: null,
  };
  const budget = budgetType([{ metric: "net_sales", dataset: "orders" }]);
  const decide = (allowed: boolean): Authorizer => ({
    hasAdminPermission: () => Promise.resolve(allowed),
    authorize: (_principal, _action, resources) =>
      Promise.resolve(resources.map(() => allowed)),
  });
  const serve = (authorizer: Authorizer) =>
    createRecordService({
      store,
      authorizer,
      catalog: open,
      recordTypes: [...RECORD_TYPES, budget],
      pool,
      audit,
    });
  const query = { where: {}, pageSize: 10 };
  await expect(
    serve(decide(true)).find(principal, "budget", query),
  ).rejects.toMatchObject({ code: "records.find_period_type" });
  // A reader who may not read the type gets what a missing type gets, whatever is wrong with the call.
  for (const [type, asked] of [
    ["budget", query],
    ["annotation", { ...query, where: { text: "x" } }],
    ["partner_note", { ...query, metric: "net_sales" }],
  ] as const)
    await expect(
      serve(decide(false)).find(principal, type, asked),
    ).rejects.toMatchObject({ code: "record_type_not_found" });
  await expect(
    serve(decide(true)).find(principal, "nothing", query),
  ).rejects.toMatchObject({ code: "record_type_not_found" });
  await expect(
    serve(decide(true)).find(
      {
        ...principal,
        page_export: {} as unknown as NonNullable<Principal["page_export"]>,
      },
      "partner_note",
      query,
    ),
  ).rejects.toMatchObject({ code: "record_type_not_found" });
});

it("lists an entity type only for the keys its row rules let the reader see, across pages that hold fewer", async () => {
  const person = await addRecordWriter(migrator);
  const principal: Principal = {
    kind: "person",
    id: person.id,
    roles: ["viewer"],
    attributes: { business_units: ["north"] },
    via: "browser",
    client_id: null,
  };
  const catalog: DatasetCatalog = {
    ...open,
    semanticSourceDigest: "c".repeat(64),
    rowRules: (dataset) =>
      dataset === "partners"
        ? [{ field: "partners.business_unit", attribute: "business_units" }]
        : [],
  };
  onTestFinished(
    await publishRecordRowPolicy(migrator, "partners", "c".repeat(64)),
  );
  const selected = "partners.partner_id";
  const seen: string[][] = [];
  const queries: Pick<QueryService, "queryDataset"> = {
    queryDataset: (_actor, input) => {
      const requested = input.input?.filters.find(
        (filter) => "field" in filter && filter.field === selected,
      );
      const asked =
        requested !== undefined && "values" in requested
          ? requested.values.map(String)
          : [];
      seen.push(asked);
      const records = asked.includes(key) ? [[key]] : [];
      return Promise.resolve({
        columns: [
          {
            name: "entity_key",
            fieldName: selected,
            label: selected,
            adhoc: false,
            isMeasure: false,
          },
        ],
        result: { fields: ["entity_key"], records },
        result_id: randomUUID(),
        total_rows: records.length,
        next_cursor: null,
        request_id: randomUUID(),
        sql_hash: "test",
        link: null,
        link_target: { kind: "dataset", key: { name: "sales" } },
        warnings: [],
        timings: { steps: [], end_ms: 0 },
        has_more: false,
      });
    },
  };
  const service = createRecordService({
    store,
    authorizer: real,
    catalog,
    recordTypes: RECORD_TYPES,
    pool,
    queries,
    audit,
  });
  const read = async (cursor?: string) =>
    service.find(principal, "partner_note", {
      where: {},
      pageSize: 50,
      ...(cursor !== undefined && { cursor }),
    });
  const collected: { key: string | null }[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 20; page++) {
    const answer: Awaited<ReturnType<typeof read>> = await read(
      cursor ?? undefined,
    );
    collected.push(...answer.records);
    cursor = answer.next_cursor;
    if (cursor === null) break;
  }
  expect(cursor).toBeNull();
  expect(collected.length).toBeGreaterThan(0);
  expect(collected.every((each) => each.key === key)).toBe(true);
  // Only the keys of the stored records were asked about, never more than 200 at once.
  expect(seen.every((keys) => keys.length <= 200)).toBe(true);
  // A scan that stops on records the rules hide gives no position of theirs in the clear.
  const capped = createRecordService({
    store,
    authorizer: real,
    catalog,
    recordTypes: RECORD_TYPES,
    pool,
    queries,
    audit,
    findScan: { batch: 2, rounds: 1 },
  });
  const stopped = await capped.find(principal, "partner_note", {
    where: {},
    pageSize: 5,
  });
  expect(stopped.next_cursor).toMatch(/^s1\.[A-Za-z0-9_-]{100,200}$/);
  expect(stopped.next_cursor).not.toMatch(/\d{4}-\d{2}-\d{2}|[0-9a-f]{8}-/);
  const sealed = stopped.next_cursor ?? "";
  await expect(
    capped.find(principal, "partner_note", {
      where: {},
      pageSize: 5,
      cursor: sealed,
    }),
  ).resolves.toBeDefined();
  // A sealed position belongs to the filters and page size it was made for.
  const changes: {
    where: Record<string, string>;
    pageSize: number;
    key?: string;
  }[] = [
    { where: { kind: "call" }, pageSize: 5 },
    { where: {}, pageSize: 4 },
    { where: {}, pageSize: 5, key },
  ];
  for (const changed of changes)
    await expect(
      capped.find(principal, "partner_note", { ...changed, cursor: sealed }),
    ).rejects.toMatchObject({ code: "records.cursor_invalid" });
  // Forged, altered or another reader's cursors are refused.
  const other = await addRecordWriter(migrator);
  for (const [who, text] of [
    [principal, `${sealed.slice(0, -2)}AA`],
    [principal, "s1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"],
    [{ ...principal, id: other.id }, sealed],
    [principal, "2026-01-01T00:00:00.000000Z_not-a-uuid"],
    // A well-formed position made by hand is no cursor: only sealed ones are read.
    [principal, `2026-01-01T00:00:00.000000Z_${randomUUID()}`],
  ] as const)
    await expect(
      capped.find(who, "partner_note", {
        where: {},
        pageSize: 5,
        cursor: text,
      }),
    ).rejects.toMatchObject({ code: "records.cursor_invalid" });
  // A reader with no query service cannot be cut by the rules, so is shown nothing.
  const blind = createRecordService({
    store,
    authorizer: real,
    catalog,
    recordTypes: RECORD_TYPES,
    pool,
    audit,
  });
  await expect(
    blind.find(principal, "partner_note", { where: {}, pageSize: 10 }),
  ).rejects.toMatchObject({ code: "record_type_not_found" });
});

/** Tags the key of partner notes pii, until the test ends. */
async function tagPartnerKey() {
  const node = "dimension:partners.partner_id";
  onTestFinished(async () => {
    await migrator.query(
      "delete from catalog_node where id = any($1::text[])",
      [[node, "policy_tag:pii"]],
    );
  });
  await migrator.query(
    `insert into catalog_node (id, kind, layer, name, attrs, datasets)
     values ($1, 'dimension', 'semantic', 'partner_id', '{"policy_tags":["pii"]}'::jsonb, array['partners'])
     on conflict (id) do update set attrs = excluded.attrs`,
    [node],
  );
  await piiPolicy("sha256");
}

it("lists no entity keys a policy tag masks for the reader, and lists them for one who may read the tag", async () => {
  await tagPartnerKey();
  const built = build([]);
  const app = maskedApp(built, maskedService(RECORD_TYPES));
  const viewer = await signIn(built, ["viewer"]);
  const reader = await signIn(built, ["viewer", "pii_reader"]);
  const masked = await get(app, "/records/partner_note/find", viewer);
  expect(masked.status).toBe(403);
  const refusal = z
    .looseObject({
      error: z.string(),
      field: z.string(),
      suggestion: z.string(),
    })
    .parse(await masked.json());
  expect(refusal).toMatchObject({
    error: "masked_field_denied",
    field: "key",
  });
  expect(JSON.stringify(refusal)).not.toContain(key);
  // A key the reader brings is the key they hold: nothing is revealed by listing it.
  const held = await get(
    app,
    `/records/partner_note/find?key=${encodeURIComponent(key)}`,
    viewer,
  );
  expect(held.status).toBe(200);
  // A reader who may read the tag lists every key.
  const clear = await get(
    app,
    "/records/partner_note/find?page_size=200",
    reader,
  );
  expect(clear.status).toBe(200);
  expect(
    findAnswer
      .parse(await clear.json())
      .records.some((each) => each.key === key),
  ).toBe(true);
});

const projectApp = (
  name: string,
  role: string,
  records?: string[],
): ProjectApp => ({
  name,
  label: name,
  owner: "supply@example.com",
  contract: "trial-1",
  origin: `https://${name}.example.com`,
  permissions: { see: { label: "See it", roles: [role] } },
  screens: { home: { label: "Home", path: "/", permission: "see" } },
  ...(records && { records }),
});
// One that lists the types, one open to the person that lists none, and one that is
// not theirs to open.
const APPS = [
  projectApp("purchasing", "viewer", ["partner_note", "annotation"]),
  projectApp("suppliers", "viewer"),
  projectApp("payroll", "finance_viewer", ["partner_note"]),
];
const LISTED = "/records/partner_note/find?page_size=200";
const keysOf = async (response: Response) => {
  expect(response.status).toBe(200);
  return findAnswer.parse(await response.json()).records.map(({ key }) => key);
};

// Spec 2026-12-23, D7: a tagged column arrives masked at an app's origin even for a
// person who may see it, so a list, which names keys the app did not bring, is refused.
it("lists no tagged keys for an app's page, also for a person who may read the tag", async () => {
  const built = build([]);
  const app = maskedApp(
    built,
    maskedService(RECORD_TYPES, open, undefined, APPS),
  );
  const before = maskedApp(built, maskedService(RECORD_TYPES));
  const viewer = await signIn(built, ["viewer"]);
  const reader = await signIn(built, ["viewer", "pii_reader"]);
  // An untagged key is listed for the app as for the person.
  for (const cookie of [viewer, reader])
    expect(
      await keysOf(await get(app, `${LISTED}&app=purchasing`, cookie)),
    ).toContain(key);

  await tagPartnerKey();
  const refused = await stable(
    await get(app, `${LISTED}&app=purchasing`, reader),
  );
  expect(refused.status).toBe(403);
  expect(JSON.parse(refused.body)).toMatchObject({
    error: "forbidden",
    field: "key",
  });
  for (const name of [key, "partner_id", "partners.", "pii"])
    expect(refused.body).not.toContain(name);
  // The same bytes to who sees it masked: the page learns nothing of the person's tags.
  const masked = await stable(
    await get(app, `${LISTED}&app=purchasing`, viewer),
  );
  expect([masked.status, masked.body]).toEqual([refused.status, refused.body]);

  // A key the app brings is one it holds already.
  const byKey = encodeURIComponent(key);
  for (const cookie of [viewer, reader])
    for (const path of [
      `/records/partner_note/find?key=${byKey}&app=purchasing`,
      `/records/partner_note?keys=${byKey}&app=purchasing`,
    ]) {
      const response = await get(app, path, cookie);
      expect(response.status, path).toBe(200);
      const { records } = z
        .object({ records: z.array(z.object({ key: z.string() })) })
        .parse(await response.json());
      expect(new Set(records.map((each) => each.key)), path).toEqual(
        new Set([key]),
      );
    }

  // Without the parameter nothing changed: the person's own screens list what they see.
  expect(await keysOf(await get(app, LISTED, reader))).toContain(key);
  for (const [path, cookie] of [
    [LISTED, viewer],
    [`/records/partner_note/find?key=${byKey}`, reader],
    [`/records/partner_note?keys=${byKey}`, reader],
    ["/records/partner_note/find?no_such=1", reader],
    ["/records/partner_note?no_such=1", reader],
  ] as const)
    expect(await stable(await get(app, path, cookie)), path).toEqual(
      await stable(await get(before, path, cookie)),
    );
});

it("reads records for an app's page only while the person may open the app, it is not paused and it lists the type", async () => {
  onTestFinished(async () => {
    await migrator.query("delete from paused where name='purchasing'");
  });
  const built = build([]);
  const service = maskedService(RECORD_TYPES, open, undefined, APPS);
  const app = maskedApp(built, service);
  const viewer = await signIn(built, ["viewer"]);
  const both = (type: string, name: string) => [
    `/records/${type}/find?app=${name}`,
    `/records/${type}/find?key=${key}&app=${name}`,
    `/records/${type}?keys=${key}&app=${name}`,
  ];
  const answers = (paths: string[]) =>
    Promise.all(
      paths.map(async (path) => stable(await get(app, path, viewer))),
    );
  for (const path of both("partner_note", "purchasing"))
    expect((await get(app, path, viewer)).status, path).toBe(200);

  // The audit says which app a read was for, a refused one too. A read without
  // `app` is on record as it was.
  const audited = async (path: string) => {
    await migrator.query(
      "delete from audit_event where resource_kind = 'record_read'",
    );
    await get(app, path, viewer);
    const { rows } = await migrator.query<{
      status: string;
      reason: string | null;
    }>(
      "select status, reason from audit_event where resource_kind = 'record_read'",
    );
    return rows;
  };
  const named = (name: string) => JSON.stringify({ app: name });
  for (const path of both("partner_note", "purchasing"))
    expect(await audited(path), path).toEqual([
      { status: "ok", reason: named("purchasing") },
    ]);
  for (const path of both("partner_note", "suppliers"))
    expect(await audited(path), path).toEqual([
      { status: "record_type_not_found", reason: named("suppliers") },
    ]);
  expect(await audited(`/records/partner_note?keys=${key}`)).toEqual([
    { status: "ok", reason: null },
  ]);
  expect(await audited(`/records/no_such_type?keys=${key}`)).toEqual([
    { status: "record_type_not_found", reason: "record_type_not_found" },
  ]);
  // A name no app has is the caller's own text, so it is not written as sent.
  const [unknown] = await audited(`/records/partner_note?keys=${key}&app=nope`);
  expect(unknown?.status).toBe("app_not_found");
  expect(unknown?.reason).toBe(JSON.stringify({ app: invalidName("nope") }));

  // A type the app's file does not list is as one that does not exist.
  const unlisted = await answers(both("partner_note", "suppliers"));
  for (const { status, body: text } of unlisted) {
    expect(status).toBe(404);
    expect(text).toContain("record_type_not_found");
  }
  expect(unlisted).toEqual(await answers(both("no_such_type", "suppliers")));
  // Another app's name reads nothing where the person may not open that app.
  const foreign = await answers(both("partner_note", "payroll"));
  for (const { status, body: text } of foreign) {
    expect(status).toBe(404);
    expect(text).toContain("app_not_found");
  }
  expect(foreign).toEqual(await answers(both("partner_note", "no_such_app")));
  // Nor does a caller that is not the person's own browser.
  const elsewhere: Principal = {
    kind: "person",
    id: "person-1",
    roles: ["viewer"],
    attributes: {},
    via: "cli",
    client_id: null,
  };
  await expect(
    service.find(elsewhere, "partner_note", {
      where: {},
      pageSize: 5,
      app: "purchasing",
    }),
  ).rejects.toMatchObject({ code: "app_not_found" });
  await expect(
    service.listByKeys(
      elsewhere,
      "partner_note",
      [key],
      undefined,
      "purchasing",
    ),
  ).rejects.toMatchObject({ code: "app_not_found" });
  // A read on a metric's dates answers narrow values, which no app's page asks for.
  const dated = await get(
    app,
    "/records/annotation?metric=net_sales&from=2026-03-01&to=2026-03-31&app=purchasing",
    viewer,
  );
  expect(dated.status).toBe(400);
  expect(await dated.json()).toMatchObject({ field: "app" });

  await migrator.query(
    "insert into paused(name,paused_by) values('purchasing','operator')",
  );
  for (const { status, body: text } of await answers(
    both("partner_note", "purchasing"),
  )) {
    expect(status).toBe(409);
    expect(text).toContain("apps.paused");
    expect(text).not.toContain("operator");
  }
  // The person's own screens go on.
  expect(
    (await get(app, `/records/partner_note/find?key=${key}`, viewer)).status,
  ).toBe(200);
});

it("names no column or tag to an app's page where a row rule reads a masked one, and keeps the reason in the audit", async () => {
  const { types, window } = await taggedNote(REAL_CUSTOMER, "2034");
  const digest = "e".repeat(64);
  onTestFinished(await publishRecordRowPolicy(migrator, "orders", digest));
  const built = build([]);
  const app = maskedApp(
    built,
    maskedService(
      types,
      {
        ...open,
        semanticSourceDigest: digest,
        rowRules: (dataset) =>
          dataset === "orders"
            ? [{ field: CUSTOMER, attribute: "customers" }]
            : [],
      },
      undefined,
      APPS,
    ),
  );
  const viewer = await signIn(built, ["viewer"], {
    customers: [REAL_CUSTOMER],
  });
  const path = findPath("annotation", { metric: "net_sales", ...window });
  const own = await get(app, path, viewer);
  expect(own.status).toBe(403);
  expect(await own.json()).toMatchObject({
    error: "masked_field_filter",
    field: `narrow.${CUSTOMER}`,
  });
  const told = await get(app, `${path}&app=purchasing`, viewer);
  expect(told.status).toBe(403);
  const text = await told.text();
  expect(JSON.parse(text)).toMatchObject({ error: "forbidden" });
  for (const name of [CUSTOMER, "customer_id", "pii", REAL_CUSTOMER])
    expect(text).not.toContain(name);
  const { rows } = await migrator.query<{ status: string }>(
    "select status from audit_event where request_id=$1 and resource_kind='record_read'",
    [told.headers.get("x-request-id")],
  );
  expect(rows).toEqual([{ status: "masked_field_filter" }]);
  // A refusal of the engine may name a column too. The app hears that it failed.
  const engine = new ServiceError(
    503,
    "unavailable",
    `${CUSTOMER} is not recorded.`,
  );
  await expect(
    wordedForApp("purchasing", Promise.reject(engine)),
  ).rejects.toMatchObject({
    status: 503,
    message: expect.not.stringContaining(CUSTOMER) as string,
  });
  await expect(wordedForApp(undefined, Promise.reject(engine))).rejects.toBe(
    engine,
  );
});

it("counts the record reads of a person's own browser, and of nobody else", async () => {
  const built = build([]);
  const seen: Parameters<AuditLog["record"]>[0][] = [];
  const log: AuditLog = {
    ...audit,
    record: (event) => {
      seen.push(event);
      return audit.record(event);
    },
  };
  const app = createApp({
    pool,
    auth: built.auth,
    logger,
    gitSha: "test",
    recordService: createRecordService({
      store,
      authorizer: real,
      catalog: open,
      recordTypes: RECORD_TYPES,
      pool,
      audit: log,
    }),
    recordAdmission: createRecordAdmission({
      limiter: recordReadLimiter(pool, 3),
      audit: log,
      types: RECORD_TYPES,
    }),
    apiKeys: apiKeyRuntime(pool),
  });
  const [person, other] = [
    await signIn(built, ["account_manager"]),
    await signIn(built, ["account_manager"]),
  ];
  // A window that turns in between starts the count again.
  const left = 60_000 - (Date.now() % 60_000);
  if (left < 10_000)
    await new Promise((resolve) => setTimeout(resolve, left + 100));
  // Every read of the routes takes one, whatever it finds.
  const paths = [
    `/records/partner_note?keys=${key}`,
    "/records/partner_note/find",
    `/records/partner_note/${noteId}/history`,
  ];
  for (const path of paths)
    expect((await get(app, path, person)).status).not.toBe(429);
  for (const path of [...paths, "/records/no_such_type?keys=a"]) {
    const refused = await get(app, path, person);
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await refused.json()).toMatchObject({ error: "rate_limited" });
  }
  // A loop leaves one row.
  expect(seen.filter(({ status }) => status === "rate_limited")).toMatchObject([
    {
      decision: "deny",
      resource: { kind: "record_read", id: "record:partner_note" },
    },
  ]);
  for (const path of paths)
    expect((await get(app, path, other)).status).not.toBe(429);
});

it("lets no browser read while its count cannot be taken, and counts no other caller", async () => {
  const taken: string[] = [];
  const admit = createRecordAdmission({
    limiter: {
      take: ({ id }) => {
        taken.push(id);
        return Promise.reject(new Error("the counter is down"));
      },
    },
    audit,
    types: RECORD_TYPES,
  });
  const person: Principal = {
    kind: "person",
    id: "person-1",
    roles: ["viewer"],
    attributes: {},
    via: "browser",
    client_id: null,
    connection: { kind: "session", id: "session-1" },
  };
  await expect(
    admit(person, randomUUID(), "partner_note"),
  ).rejects.toMatchObject({ status: 503 });
  expect(taken).toEqual(["records:person-1"]);
  await admit({ ...person, via: "cli" }, randomUUID(), "partner_note");
  await admit(
    { ...person, kind: "service_account" },
    randomUUID(),
    "partner_note",
  );
  expect(taken).toHaveLength(1);
});
