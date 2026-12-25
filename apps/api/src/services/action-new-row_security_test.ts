/**
 * An object an app has just made has no row in the warehouse until the next load. An
 * action goes on with its key alone, and says so, only where that tells nobody of a row
 * that is not theirs: no row rule is on the entity's data, and nothing is decided on the
 * row or sent of it. Everywhere else a missing row and a row of somebody else get one
 * answer, to the byte.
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
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import { roleUrl } from "../../test/database.js";
import { noLimit } from "../../test/no-limit.js";
import type { PolicyCerbos } from "../../test/policy-cerbos.js";
import { datasetAttributes } from "../../test/project-catalog.js";
import {
  BASE,
  body,
  build,
  from,
  migrator,
  pool,
  signIn,
} from "../../test/service-account.js";
import { syncDatabase } from "../../test/sync-database.js";
import { type Authorizer, createAuthorizer } from "../access/authorize.js";
import type { CatalogAction } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { createApp } from "../app.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createLogger } from "../log.js";
import { rowDigestKey } from "./action-row-shown.js";
import { createActionService } from "./actions.js";
import type { DatasetCatalog, QueryService } from "./query.js";
import { createRecordStore } from "./record-store.js";

const ENTITY = "orders_made.order_id";
const TITLE = "orders_made.title";
const COUNTRY = "orders_made.country";
const KEY = "PO-1042";
const NAME = "Winter lamps 7341";
const DIGEST = "d".repeat(64);

/** Asks to confirm, and shows what the row is called. */
const hold: CatalogAction = {
  name: "hold_order",
  label: "Hold order",
  roles: ["buyer"],
  entity: ENTITY,
  entity_label: { dimension: TITLE, datasets: ["sales"] },
  fields: [],
  confirm: true,
  target: { connection: "shop", operation: "hold" },
};
/** Does not ask to confirm, so a press without a digest runs. */
const watch: CatalogAction = {
  ...hold,
  name: "watch_order",
  confirm: undefined,
};
const approve: CatalogAction = {
  ...hold,
  name: "approve_order",
  label: "Approve order",
  roles: [],
  target: {
    app: "purchasing",
    operation: "approve_order",
    label: "Purchasing",
    object: "purchase_order",
    permission: "edit_orders",
    roles: ["buyer"],
    sensitive: false,
    digest: "a".repeat(64),
  },
};
/** Sends a column of the row. */
const listed: CatalogAction = {
  ...hold,
  name: "list_order",
  from_row: [TITLE],
  target: { connection: "shop", handler: "list_order" },
  uses: ["shop.hold"],
  limits: {
    timeout_seconds: 60,
    calls: 10,
    call_seconds: 15,
    request_bytes: 32768,
  },
  handler_digest: "b".repeat(64),
};
/** Its policy reads a column of the row, and would let anybody through. */
const decided: CatalogAction = {
  ...hold,
  name: "decide_order",
  policy: "open",
  decide_on: { row: [COUNTRY] },
};
/** The name stands in another model, whose join can leave a row out. */
const joined: CatalogAction = {
  ...hold,
  name: "chase_order",
  entity_label: { dimension: "suppliers.name", datasets: ["sales"] },
};
const actions = [hold, watch, approve, listed, decided, joined];
const connections = [
  {
    name: "shop",
    kind: "http" as const,
    origin: "https://shop.example.com",
    secret_names: ["CONNECTION__SHOP__TOKEN"],
    allow: [{ operation: "hold", method: "POST" as const, path: "/orders" }],
  },
];
const POLICY = `
apiVersion: api.cerbos.dev/v1
resourcePolicy:
  resource: action
  version: open
  rules:
    - actions: [submit]
      effect: EFFECT_ALLOW
      roles: [buyer]
`;

const logger = createLogger("error", () => undefined);
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const database = syncDatabase();
const built = build([]);
let policy: PolicyCerbos;
let authorizer: Authorizer;

/** What the warehouse holds, and whether the row rule gives it to this person. */
let row: { order_id: string; title: string; country: string } | undefined;
let theirs = true;
let away = false;
const queryDataset = vi.fn(
  (
    _: Principal,
    {
      aql,
      input,
    }: { aql: string; input: { filters: { values: readonly string[] }[] } },
  ) => {
    if (away) return Promise.reject(new Error("the engine is away"));
    const columns = [...aql.matchAll(/(\w+): (\w+)\.(\w+)/gu)].map(
      ([, name = "", model = "", column = ""]) => ({ name, model, column }),
    );
    // The supplier of this order is not in the data, so the join drops the order.
    const found =
      theirs &&
      row?.order_id === input.filters[0]?.values[0] &&
      columns.every(({ model }) => model !== "suppliers")
        ? row
        : undefined;
    return Promise.resolve({
      has_more: false,
      next_cursor: null,
      columns: columns.map(({ name }) => ({ name, semantic_type: "text" })),
      result: {
        fields: columns.map(({ name }) => name),
        records: found
          ? [columns.map(({ column }) => found[column as keyof typeof found])]
          : [],
      },
    });
  },
);

type Rules = Pick<DatasetCatalog, "rowRules" | "semanticSourceDigest">;
/** Both the api and the published catalog say that no rule is on the data. */
const OPEN: Rules = { rowRules: () => [], semanticSourceDigest: DIGEST };
const RULED: Rules = {
  ...OPEN,
  rowRules: () => [{ field: COUNTRY, attribute: "markets" }],
};
let rules: Rules = OPEN;
const publish = (attrs: unknown) =>
  attrs === null
    ? migrator.query("delete from catalog_node where id='dataset:sales'")
    : migrator.query(
        `insert into catalog_node(id,kind,layer,name,attrs)
         values('dataset:sales','dataset','semantic','sales',$1::jsonb)
         on conflict(id) do update set attrs=excluded.attrs`,
        [JSON.stringify(attrs)],
      );
const app = () =>
  createApp({
    pool,
    auth: built.auth,
    logger,
    gitSha: "test",
    actionService: createActionService({
      assistants: "run_at_once",
      pool,
      logger,
      authorizer,
      audit: createAuditLog(auditPool, pool),
      // One deployment has one key, however many apps a test makes.
      digestKey: rowDigestKey("a secret of these tests"),
      actions,
      connections,
      recordTypes: [],
      records: createRecordStore(pool, authorizer, {
        actions,
        record_types: [],
      }),
      limiter: noLimit,
      queries: { queryDataset } as unknown as Pick<
        QueryService,
        "queryDataset" | "metricReading"
      >,
      catalog: {
        names: () => ["sales"],
        attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
        ...rules,
      },
    }),
  });
const press = (
  cookie: string,
  name: string,
  { query = "", ...payload }: Record<string, unknown> & { query?: string } = {},
) =>
  from(app(), `/api/v1/actions/${name}${query}`, {
    method: "POST",
    headers: { origin: BASE, "content-type": "application/json", cookie },
    body: JSON.stringify({
      entity_key: KEY,
      fields: {},
      press_id: randomUUID(),
      ...payload,
    }),
  });
const shown = (cookie: string, name: string) =>
  from(app(), `/api/v1/actions/${name}?entity_key=${KEY}`, {
    headers: { cookie },
  });
type Shown = { name: Record<string, unknown>; digest: string };
const rowOf = async (answer: Response) => (await body(answer)).row as Shown;
const person = () => signIn(built, ["buyer", "viewer"], { markets: ["DK"] });
/** Every door that looks the row up: the limits, a dry run, and the press. */
const everywhere = async (cookie: string, name: string) => [
  await shown(cookie, name),
  await press(cookie, name, { query: "?dry_run=true" }),
  await press(cookie, name, { row_digest: "0".repeat(64) }),
];
const said = async (answers: Response[]) =>
  Promise.all(
    answers.map(async (answer) => ({
      status: answer.status,
      text: await answer.text(),
    })),
  );
const sends = async () =>
  (
    await migrator.query<{ entity_key: string; row_not_in_data: boolean }>(
      "select entity_key,row_not_in_data from action_send",
    )
  ).rows;
const clear = async () => {
  await migrator.query("delete from action_send_grant");
  await migrator.query("delete from action_send");
  await migrator.query("delete from audit_event where resource_kind='action'");
};
const NOT_YET = {
  dimension: TITLE,
  text: null,
  hidden: false,
  not_in_data: true,
};

/** What the dataset said before this file, for the tests beside it. */
let before: unknown = null;
beforeAll(async () => {
  policy = startCerbosPolicy({}, { "actions/open.yaml": POLICY });
  authorizer = createAuthorizer(policy.url);
  await database.start();
  before =
    (
      await migrator.query<{ attrs: unknown }>(
        "select attrs from catalog_node where id='dataset:sales'",
      )
    ).rows[0]?.attrs ?? null;
  await migrator.query(
    `insert into catalog_node(id,kind,layer,name,datasets,attrs) values
       ('model:orders_made','model','semantic','orders_made',array['sales'],'{}'),
       ('dimension:orders_made.order_id','dimension','semantic','order_id',array['sales'],'{"primary_key":true,"type":"text"}'),
       ('dimension:orders_made.title','dimension','semantic','title',array['sales'],'{"type":"text"}'),
       ('dimension:orders_made.country','dimension','semantic','country',array['sales'],'{"type":"text"}')
     on conflict(id) do update set datasets=excluded.datasets,attrs=excluded.attrs`,
  );
  await migrator.query(
    `insert into catalog_edge(child_id,parent_id,level,edge_type)
       select 'dimension:orders_made.'||c,'model:orders_made','column','contains'
       from unnest(array['order_id','title','country']) c on conflict do nothing`,
  );
}, 180_000);
beforeEach(async () => {
  await clear();
  await publish({ row_scoped: false, semantic_source_digest: DIGEST });
  rules = OPEN;
  row = undefined;
  theirs = true;
  away = false;
  queryDataset.mockClear();
});
afterAll(async () => {
  await clear();
  await publish(before);
  await migrator.query(
    "delete from catalog_edge where parent_id='model:orders_made'",
  );
  await migrator.query(
    "delete from catalog_node where id='model:orders_made' or id like 'dimension:orders_made.%'",
  );
  policy.close();
  await Promise.all([auditPool.end(), database.stop()]);
});

describe("a key without a row, where no rule is on the data", () => {
  it.each([hold.name, approve.name])(
    "goes on with the key alone in %s, once that was confirmed",
    async (name) => {
      const buyer = await person();
      const limits = await rowOf(await shown(buyer, name));
      expect(limits).toMatchObject({ name: NOT_YET, columns: [] });
      const dry = await press(buyer, name, { query: "?dry_run=true" });
      expect(dry.status).toBe(200);
      expect(await rowOf(dry)).toMatchObject({
        name: NOT_YET,
        digest: limits.digest,
      });
      expect(await sends()).toEqual([]);

      const refused = await press(buyer, name);
      expect(refused.status).toBe(409);
      const answer = await body(refused);
      expect(answer).toMatchObject({
        error: "actions.row_unconfirmed",
        row: { name: NOT_YET, digest: limits.digest },
      });
      expect(answer.message).toContain(`${KEY} (not in our data yet)`);
      expect(await sends()).toEqual([]);

      const sent = await press(buyer, name, { row_digest: limits.digest });
      expect(sent.status).toBe(202);
      expect(await sends()).toEqual([
        { entity_key: KEY, row_not_in_data: true },
      ]);
    },
  );

  it("runs without a digest where the action does not ask to confirm", async () => {
    expect((await press(await person(), watch.name)).status).toBe(202);
    expect(queryDataset).not.toHaveBeenCalled();
  });

  it.each([hold.name, watch.name])(
    "sends nothing of %s once the row has arrived, and says its name",
    async (name) => {
      const buyer = await person();
      const { digest } = await rowOf(await shown(buyer, name));
      row = { order_id: KEY, title: NAME, country: "DK" };
      const refused = await press(buyer, name, { row_digest: digest });
      expect(refused.status).toBe(409);
      const answer = await body(refused);
      expect(answer.error).toBe("actions.row_changed");
      expect(answer.message).toContain(`"${NAME}" (${KEY})`);
      expect((answer.row as Shown).name).toEqual({
        dimension: TITLE,
        text: NAME,
        hidden: false,
      });
      expect(await sends()).toEqual([]);
    },
  );

  it("sends nothing where the row was named and is gone since", async () => {
    row = { order_id: KEY, title: NAME, country: "DK" };
    const buyer = await person();
    const { digest } = await rowOf(await shown(buyer, hold.name));
    row = undefined;
    const answer = await body(
      await press(buyer, hold.name, { row_digest: digest }),
    );
    expect(answer).toMatchObject({
      error: "actions.row_changed",
      row: { name: NOT_YET },
    });
    expect(await sends()).toEqual([]);
  });

  it("has another digest than a row that is there without a name", async () => {
    const buyer = await person();
    const missing = await rowOf(await shown(buyer, hold.name));
    row = { order_id: KEY, title: " ", country: "DK" };
    const nameless = await rowOf(await shown(buyer, hold.name));
    expect(nameless.name).not.toHaveProperty("not_in_data");
    expect(nameless.digest).not.toBe(missing.digest);
  });

  it("keeps in Sent and in the audit that no name was known, also after the load", async () => {
    const buyer = await person();
    const { digest } = await rowOf(await shown(buyer, hold.name));
    await press(buyer, hold.name, { row_digest: digest });
    row = { order_id: KEY, title: NAME, country: "DK" };
    const later = await rowOf(await shown(buyer, hold.name));
    await press(buyer, hold.name, { row_digest: later.digest });
    const list = await body(
      await from(app(), "/api/v1/action-sends", { headers: { cookie: buyer } }),
    );
    expect((list.sends as { on: unknown }[]).map(({ on }) => on)).toEqual([
      { label: `Order ${KEY}`, visible: true, key: KEY, name: NAME },
      { label: `Order ${KEY}`, visible: true, not_in_data: true },
    ]);
    const { rows } = await migrator.query<{ after: unknown }>(
      "select after from audit_event where resource_kind='action' and action='run' and status='accepted' order by id",
    );
    expect(rows.map(({ after }) => after)).toEqual([
      { row_not_in_data: true },
      null,
    ]);
  });
});

describe("a key without a row is a missing action", () => {
  /** What an action that nobody declared answers. */
  const gone = async (cookie: string) =>
    (await shown(cookie, "no_such_action")).text();

  it.each([hold.name, approve.name])(
    "in %s where a rule is on the data, byte for byte as a row of somebody else",
    async (name) => {
      rules = RULED;
      await publish({ row_scoped: true, semantic_source_digest: DIGEST });
      const buyer = await person();
      const missing = await said(await everywhere(buyer, name));
      row = { order_id: KEY, title: NAME, country: "SE" };
      theirs = false;
      const hidden = await said(await everywhere(buyer, name));
      expect(hidden).toEqual(missing);
      const text = await gone(buyer);
      for (const each of missing) expect(each).toEqual({ status: 404, text });
      // And the row that is theirs is there, so the two were asked for real.
      theirs = true;
      expect((await shown(buyer, name)).status).toBe(200);
      expect(await sends()).toEqual([]);
    },
  );

  it("where a rule is on the data and the row goes between the two reads of it", async () => {
    rules = RULED;
    await publish({ row_scoped: true, semantic_source_digest: DIGEST });
    row = { order_id: KEY, title: NAME, country: "DK" };
    const answered = queryDataset.getMockImplementation();
    if (answered === undefined) throw new Error("no reader");
    queryDataset.mockImplementationOnce(async (principal, query) => {
      const answer = await answered(principal, query);
      row = undefined;
      return answer;
    });
    const buyer = await person();
    const answer = await shown(buyer, hold.name);
    expect(answer.status).toBe(404);
    expect(await answer.text()).toBe(await gone(buyer));
    expect(queryDataset).toHaveBeenCalledTimes(2);
  });

  it.each<[string, Rules, Record<string, unknown> | null]>([
    ["the published catalog has no such dataset", OPEN, null],
    [
      "the published catalog does not say",
      OPEN,
      { semantic_source_digest: DIGEST },
    ],
    [
      "the api does not say",
      { semanticSourceDigest: DIGEST },
      { row_scoped: false, semantic_source_digest: DIGEST },
    ],
  ])("where %s whether there is a rule", async (_, given, published) => {
    rules = given;
    await publish(published);
    const buyer = await person();
    const text = await gone(buyer);
    for (const each of await said(await everywhere(buyer, hold.name)))
      expect(each).toEqual({ status: 404, text });
    expect(await sends()).toEqual([]);
  });

  it.each([listed.name, decided.name])(
    "in %s, which needs the row",
    async (name) => {
      const buyer = await person();
      const text = await gone(buyer);
      for (const each of await said(await everywhere(buyer, name)))
        expect(each).toEqual({ status: 404, text });
      expect(await sends()).toEqual([]);
      row = { order_id: KEY, title: NAME, country: "DK" };
      expect((await shown(buyer, name)).status).toBe(200);
    },
  );

  it("where the row is there and the join to its name leaves it out", async () => {
    row = { order_id: KEY, title: NAME, country: "DK" };
    const buyer = await person();
    for (const each of await said(await everywhere(buyer, joined.name)))
      expect(each.status).toBe(404);
    row = undefined;
    expect((await rowOf(await shown(buyer, joined.name))).name).toMatchObject({
      not_in_data: true,
    });
  });

  it("where no row can have the key, though the read of it failed", async () => {
    await migrator.query(
      `update catalog_node set attrs=attrs||'{"type":"number"}' where id=$1`,
      [`dimension:${ENTITY}`],
    );
    away = true;
    try {
      for (const each of await said(
        await everywhere(await person(), hold.name),
      ))
        expect(each.status).toBe(404);
    } finally {
      await migrator.query(
        `update catalog_node set attrs=attrs||'{"type":"text"}' where id=$1`,
        [`dimension:${ENTITY}`],
      );
    }
  });
});

describe("nobody can say whether the row is there", () => {
  it.each<[string, () => unknown]>([
    ["the read failed", () => (away = true)],
    [
      "the published rules are ahead of this api's",
      () => publish({ row_scoped: true, semantic_source_digest: DIGEST }),
    ],
    ["the api's rules are not published yet", () => (rules = RULED)],
  ])("so it is try again where %s", async (_, given) => {
    await given();
    const buyer = await person();
    for (const { status, text } of await said(
      await everywhere(buyer, hold.name),
    )) {
      expect(status).toBe(503);
      expect(JSON.parse(text)).toMatchObject({ error: "unavailable" });
      expect(text).not.toContain("not_in_data");
      expect(text).not.toContain("not in our data");
    }
    expect(await sends()).toEqual([]);
  });

  it("also where the rule is published between the read and the answer", async () => {
    const buyer = await person();
    const answered = queryDataset.getMockImplementation();
    if (answered === undefined) throw new Error("no reader");
    queryDataset.mockImplementationOnce(async (principal, query) => {
      const answer = await answered(principal, query);
      await publish({ row_scoped: true, semantic_source_digest: DIGEST });
      return answer;
    });
    expect((await shown(buyer, hold.name)).status).toBe(503);
  });
});
