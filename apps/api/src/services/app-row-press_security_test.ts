/**
 * An action on an app's operation that takes the key of a governed row: it leaves for
 * the app's server only for a row the person may see, by a key they see in the clear and
 * the operation unmasks, and only while the app is as the menu they pressed from said.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import { roleUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { noLimit } from "../../test/no-limit.js";
import type { PolicyCerbos } from "../../test/policy-cerbos.js";
import { datasetAttributes } from "../../test/project-catalog.js";
import { publishRecordRowPolicy } from "../../test/records.js";
import {
  BASE,
  body,
  build,
  from,
  migrator,
  pool,
  signIn,
} from "../../test/service-account.js";
import { serveFlaggedRun } from "../../test/lineage-flags.js";
import { STANDARD_LAYOUT } from "../../test/page-layouts.js";
import { syncDatabase } from "../../test/sync-database.js";
import { type Authorizer, createAuthorizer } from "../access/authorize.js";
import type { CatalogAction, PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { createApp } from "../app.js";
import { createAuditLog } from "../audit/audit-log.js";
import { createActionReleases } from "./action-release.js";
import { HIDDEN_ROW } from "./action-sent.js";
import { createActionService } from "./actions.js";
import { createPageService } from "./pages.js";
import type { ReadPool } from "./catalog.js";
import { heldActions, heldFill } from "./part-keys.js";
import type { QueryService } from "./query.js";
import { createRecordStore } from "./record-store.js";

const ENTITY = "purchase_orders.order_id";
const NODE = `dimension:${ENTITY}`;
const KEY = "PO-1042";
const VERSION = "menu-1";
const target = {
  app: "purchasing",
  operation: "approve_order",
  label: "Purchasing",
  object: "purchase_order",
  permission: "edit_orders",
  roles: ["buyer"],
  sensitive: false,
  digest: "a".repeat(64),
};
/** Refuses a key whose column carries any tag. */
const approve: CatalogAction = {
  name: "approve_order",
  label: "Approve order",
  roles: [],
  entity: ENTITY,
  fields: [],
  target,
};
/** Lets the tag out, for a person who may see it. */
const unmasked: CatalogAction = {
  ...approve,
  name: "approve_tagged",
  target: { ...target, operation: "approve_tagged", unmask: ["pii"] },
};
/** Asked about again before it leaves. */
const limited: CatalogAction = {
  ...unmasked,
  name: "approve_amount",
  policy: "approve",
  decide_on: { fields: ["amount"] },
  fields: [{ name: "amount", type: "number", required: true, min: 0 }],
  target: { ...target, operation: "approve_amount", unmask: ["pii"] },
};
/** For the app's own page alone: its key is the app's own word. */
const own: CatalogAction = {
  name: "close_order",
  label: "Close order",
  roles: [],
  fields: [],
  target: { ...target, operation: "close_order" },
};
const connected: CatalogAction = {
  name: "send_task",
  label: "Send a task",
  roles: ["buyer"],
  entity: ENTITY,
  fields: [],
  target: { connection: "crm", operation: "create_task" },
};
const actions = [approve, unmasked, limited, own, connected];
const connections = [
  {
    name: "crm",
    kind: "http" as const,
    origin: "https://crm.example.com",
    secret_names: ["CONNECTION__CRM__TOKEN"],
    allow: [
      { operation: "create_task", method: "POST" as const, path: "/tasks" },
    ],
  },
];
const POLICY = `
apiVersion: api.cerbos.dev/v1
resourcePolicy:
  resource: action
  version: approve
  rules:
    - actions: [submit]
      effect: EFFECT_ALLOW
      roles: [buyer]
      condition:
        match:
          expr: R.attr.fields.amount <= 1000.0
`;
const DIGEST = "d".repeat(64);

const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const audit = createAuditLog(auditPool, pool);
const database = syncDatabase();
const built = build([]);
let policy: PolicyCerbos;
let authorizer: Authorizer;
let unpublish: (() => Promise<void>) | undefined;

/** The rows the row rule lets this person see now. */
const visible = new Set<string>();
/** How often the rows were read. */
let reads = 0;
const queryDataset = (
  _: Principal,
  { input }: { input: { filters: { values: readonly string[] }[] } },
) => {
  reads += 1;
  return Promise.resolve({
    has_more: false,
    next_cursor: null,
    result: {
      fields: ["entity_key"],
      records: (input.filters[0]?.values ?? [])
        .filter((key) => visible.has(key))
        .map((key) => [key]),
    },
  });
};
/** The version of the app in the menu as it is now; none where they see no app. */
let menu: string | undefined = VERSION;
const service = () =>
  createActionService({
    assistants: "run_at_once",
    pool,
    logger,
    authorizer,
    audit,
    actions,
    connections,
    recordTypes: [],
    records: createRecordStore(pool, authorizer, { actions, record_types: [] }),
    limiter: noLimit,
    queries: { queryDataset } as unknown as Pick<
      QueryService,
      "queryDataset" | "metricReading"
    >,
    catalog: {
      names: () => ["sales"],
      attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
      semanticSourceDigest: DIGEST,
      rowRules: () => [
        { field: "purchase_orders.country", attribute: "markets" },
      ],
    },
    appVersion: (_, app) =>
      Promise.resolve(app === "purchasing" ? menu : undefined),
  });
const app = () =>
  createApp({
    pool,
    auth: built.auth,
    logger,
    gitSha: "test",
    actionService: service(),
  });
const press = (
  cookie: string,
  name = approve.name,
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
const limits = (cookie: string, name = approve.name, key = KEY) =>
  from(app(), `/api/v1/actions/${name}?entity_key=${key}`, {
    headers: { cookie },
  });
const person = (...roles: string[]) =>
  signIn(built, ["buyer", "viewer", ...roles], { markets: ["DK"] });
const sends = async () =>
  (
    await migrator.query<{ status: string; reason: string | null }>(
      "select status,reason from action_send",
    )
  ).rows;
const tag = (tags: string[]) =>
  migrator.query("update catalog_node set attrs=$2::jsonb where id=$1", [
    NODE,
    JSON.stringify({
      primary_key: true,
      type: "text",
      ...(tags.length > 0 && { policy_tags: tags }),
    }),
  ]);
const clear = async () => {
  await migrator.query("delete from paused where name='purchasing'");
  await migrator.query("delete from action_send_grant");
  await migrator.query("delete from action_send");
  await migrator.query("delete from audit_event where resource_kind='action'");
};

beforeAll(async () => {
  policy = startCerbosPolicy({}, { "actions/approve.yaml": POLICY });
  authorizer = createAuthorizer(policy.url);
  await database.start();
  await migrator.query(
    `insert into catalog_node(id,kind,layer,name,datasets,attrs) values
       ('model:purchase_orders','model','semantic','purchase_orders',array['sales'],'{}'),
       ($1,'dimension','semantic','order_id',array['sales'],'{"primary_key":true,"type":"text"}')
     on conflict(id) do update set datasets=excluded.datasets,attrs=excluded.attrs`,
    [NODE],
  );
  await migrator.query(
    "insert into catalog_edge(child_id,parent_id,level,edge_type) values($1,'model:purchase_orders','column','contains') on conflict do nothing",
    [NODE],
  );
  unpublish = await publishRecordRowPolicy(migrator, "sales", DIGEST);
}, 180_000);
beforeEach(async () => {
  await clear();
  visible.clear();
  visible.add(KEY);
  reads = 0;
  menu = VERSION;
});
afterEach(() => tag([]));
afterAll(async () => {
  await clear();
  await unpublish?.();
  await migrator.query("delete from catalog_edge where child_id=$1", [NODE]);
  await migrator.query(
    "delete from catalog_node where id in ('model:purchase_orders',$1)",
    [NODE],
  );
  policy.close();
  await Promise.all([auditPool.end(), database.stop()]);
});

describe("a row's key", () => {
  it("leaves for a row the person may see, bound to its entity and datasets", async () => {
    const buyer = await person();
    expect((await limits(buyer)).status).toBe(200);
    const answer = await press(buyer, approve.name, { app_version: VERSION });
    expect(answer.status).toBe(202);
    const { rows } = await migrator.query(
      "select connection,operation,entity_key,action_entity,key_dimension,required_datasets from action_send",
    );
    expect(rows).toEqual([
      {
        connection: "purchasing",
        operation: "approve_order",
        entity_key: KEY,
        action_entity: ENTITY,
        key_dimension: ENTITY,
        required_datasets: ["sales"],
      },
    ]);
  });

  it("is refused for a row outside theirs as for one that is not there", async () => {
    const buyer = await person();
    visible.clear();
    for (const query of ["", "?dry_run=true"]) {
      const refused = await press(buyer, approve.name, { query });
      expect(refused.status).toBe(404);
      expect(await body(refused)).toMatchObject({ error: "action_not_found" });
    }
    expect((await limits(buyer)).status).toBe(404);
    expect(await sends()).toEqual([]);
  });

  it("is refused to who lacks the permission, though they see the row", async () => {
    const viewer = await signIn(built, ["viewer"], { markets: ["DK"] });
    const refused = await press(viewer, approve.name, { app_version: "old" });
    expect(refused.status).toBe(404);
    expect(await body(refused)).toMatchObject({ error: "action_not_found" });
    expect(reads).toBe(0);
    expect(await sends()).toEqual([]);
  });

  it("is refused to who may not query what the row is of", async () => {
    const buyer = await signIn(built, ["buyer"], { markets: ["DK"] });
    expect((await press(buyer)).status).toBe(404);
    expect(await sends()).toEqual([]);
  });

  it("is named in the list of what was sent only while they may see its row", async () => {
    const buyer = await person();
    expect((await press(buyer)).status).toBe(202);
    const line = async () => {
      const answer = await body(
        await from(app(), "/api/v1/action-sends", {
          headers: { cookie: buyer },
        }),
      );
      return (answer.sends as Record<string, unknown>[])[0];
    };
    expect(await line()).toMatchObject({ opens: true });
    visible.clear();
    const hidden = await line();
    expect(hidden).toMatchObject({
      on: { label: HIDDEN_ROW, visible: false },
      opens: false,
    });
    expect(JSON.stringify(hidden)).not.toContain(KEY);
  });
});

describe("a key whose column carries a tag", () => {
  beforeEach(() => tag(["pii"]));

  it.each([
    ["the operation does not unmask it", approve.name, ["pii_reader"]],
    ["the person sees it masked", unmasked.name, []],
  ])(
    "leaves by no press while %s, and says nothing of the row",
    async (_, name, roles) => {
      const buyer = await person(...roles);
      const said: unknown[] = [];
      // One they may see and one they may not, from a menu and from none.
      for (const entity_key of [KEY, "PO-9"])
        for (const more of [
          {},
          { app_version: VERSION },
          { query: "?dry_run=true" },
        ]) {
          const refused = await press(buyer, name, { entity_key, ...more });
          expect(refused.status).toBe(403);
          const answer = await body(refused);
          expect(answer).toMatchObject({
            error: "actions.key_held",
            field: "entity_key",
          });
          said.push({ ...answer, request_id: undefined });
        }
      for (const answer of said) expect(answer).toEqual(said[0]);
      expect((await limits(buyer, name)).status).toBe(403);
      expect(reads).toBe(0);
      expect(await sends()).toEqual([]);
    },
  );

  it("leaves where the operation unmasks it for a person who sees it", async () => {
    const buyer = await person("pii_reader");
    expect((await press(buyer, unmasked.name)).status).toBe(202);
  });

  it("answers a repeat with the first send, since nothing more leaves", async () => {
    await tag([]);
    const buyer = await person();
    const again = { press_id: randomUUID() };
    const first = await body(await press(buyer, approve.name, again));
    await tag(["pii"]);
    menu = "menu-2";
    expect(
      await body(
        await press(buyer, approve.name, { ...again, app_version: VERSION }),
      ),
    ).toMatchObject({ send_id: first.send_id, repeated: true });
  });

  it("holds back an action whose key is the app's own word from nobody", async () => {
    const buyer = await person();
    expect((await press(buyer, own.name)).status).toBe(202);
    expect(reads).toBe(0);
  });

  it("stops a send that waits for its release", async () => {
    await tag([]);
    const buyer = await person();
    const answer = await press(buyer, limited.name, {
      fields: { amount: 900 },
    });
    expect(answer.status).toBe(202);
    await database.consumer.query("select public.action_send_next()");
    await tag(["pii"]);
    const outcome = await createActionReleases({
      actions,
      connections,
      pool,
      listener: () => pool.connect(),
      decision: service().decision,
      access: built.access,
      audit,
      logger,
    }).drain();
    expect(outcome).toEqual(["refused"]);
    const { rows } = await migrator.query(
      "select reason from audit_event where resource_kind='action' and action='release'",
    );
    expect(rows).toEqual([{ reason: "key_held" }]);
  });

  it("is marked on the page's action, for a table that lists it", async () => {
    const reader: Principal = {
      kind: "person",
      id: "reader",
      roles: ["buyer", "viewer"],
      attributes: {},
      via: "browser",
      client_id: null,
    };
    const listing = (
      ...names: string[]
    ): PageCatalog["pages"][number]["sections"] => [
      { blocks: [{ table: { rows: ENTITY, columns: [], actions: names } }] },
    ];
    const held = async (roles: string[], ...names: string[]) => [
      ...(await heldActions(
        { pool, authorizer },
        { ...reader, roles },
        actions,
        listing(...names),
      )),
    ];
    const all = [approve.name, unmasked.name, connected.name];
    expect(await held(reader.roles, ...all)).toEqual([
      approve.name,
      unmasked.name,
    ]);
    expect(await held([...reader.roles, "pii_reader"], ...all)).toEqual([
      approve.name,
    ]);
    // Nothing is asked for what no table offers.
    expect(await held(reader.roles)).toEqual([]);
  });
});

describe("a column an action's fields start from", () => {
  const NOTE = "purchase_orders.note";
  const METRIC = "metric:sales.order_value";
  const NOTE_NODE = `dimension:${NOTE}`;
  const COLUMN = "dbt_column:purchase_orders.note";
  const fields = { comment: NOTE, amount: "order_value" };
  const both = { approve_order: fields, approve_tagged: fields };
  /** The same two fields on an action with a handler whose file names no tag. */
  const handled: CatalogAction = {
    ...connected,
    name: "hold_order",
    target: { connection: "crm", handler: "hold_order" },
  };
  /** One whose file names the tag, which counts for its `from_row` alone. */
  const listed: CatalogAction = {
    ...handled,
    name: "list_order",
    from_row: ["purchase_orders.status"],
    unmask: ["pii"],
  };
  // One that sends a single operation has no fill, whatever the file says.
  const written = {
    ...both,
    hold_order: fields,
    list_order: fields,
    send_task: fields,
  };
  const untagged = { ...written, send_task: {} };
  let served: Awaited<ReturnType<typeof serveFlaggedRun>>;

  const service = () =>
    createPageService({
      pages: {
        shell: { groups: [], filters: [], exports: [], csv: true },
        pages: [
          {
            path: "orders",
            title: "Orders",
            kind: "dashboard",
            layout_definition: STANDARD_LAYOUT,
            audience: "everyone",
            filters: [],
            parameter: null,
            parent: null,
            subpages: [],
            sections: [
              {
                blocks: [
                  {
                    table: {
                      rows: ENTITY,
                      columns: [
                        NOTE,
                        { metric: "order_value", dataset: "sales" },
                      ],
                      actions: [
                        approve.name,
                        unmasked.name,
                        handled.name,
                        listed.name,
                        connected.name,
                      ],
                      fill: written,
                    },
                  },
                ],
              },
            ],
          },
        ],
        actions: [...actions, handled, listed],
        connections,
        record_types: [],
        alert_rules: [],
        goals: [],
      } as unknown as PageCatalog,
      pool,
      authorizer,
      catalog: {
        names: () => ["sales"],
        attributes: () => Promise.resolve(datasetAttributes(["domain:sales"])),
        rowRules: () => [],
      },
      catalogService: {
        catalogTree: () => Promise.resolve({ domains: [] }),
        pageMetricDescriptors: () => Promise.resolve({}),
        pageDescriptions: () =>
          Promise.resolve({ metrics: {}, dimensions: {} }),
        drawnMetrics: () => Promise.resolve({}),
        pageDataFreshness: () => Promise.resolve(undefined),
      },
      audit,
      logger,
    } as unknown as Parameters<typeof createPageService>[0]);
  const filled = async (...roles: string[]) => {
    const answer = await service().getPage(
      {
        kind: "person",
        id: "reader",
        roles: ["buyer", "viewer", ...roles],
        attributes: { markets: ["DK"] },
        via: "browser",
        client_id: null,
      },
      "orders",
    );
    return answer.sections[0]?.blocks[0]?.table?.fill;
  };
  /** What a run tags after the build, as the catalog sync then publishes it. */
  const tagged = (id: string) =>
    migrator.query(
      `update catalog_node set attrs=attrs||'{"policy_tags":["pii"]}' where id=$1`,
      [id],
    );
  const synced = () =>
    migrator.query(
      "insert into catalog_sync(git_sha,status,finished_at) values('row-fill','passed',clock_timestamp())",
    );

  beforeAll(async () => {
    served = await serveFlaggedRun(migrator);
  });
  beforeEach(async () => {
    await migrator.query(
      `insert into catalog_node(id,kind,layer,name,dataset,datasets,attrs) values
         ($1,'dimension','semantic','note',null,array['sales'],'{"type":"text"}'),
         ($2,'metric','semantic','order_value','sales',array['sales'],'{}')
       on conflict(id) do update set attrs=excluded.attrs`,
      [NOTE_NODE, METRIC],
    );
    // The column the note reads: without it a dimension takes every tag.
    await migrator.query(
      "insert into catalog_node(id,kind,layer,name,datasets) values($1,'dbt_column','mart','note',array['sales']) on conflict do nothing",
      [COLUMN],
    );
    await migrator.query(
      "insert into catalog_edge(child_id,parent_id,level,edge_type) values($1,$2,'column','reads') on conflict do nothing",
      [NOTE_NODE, COLUMN],
    );
    await synced();
  });
  afterEach(async () => {
    await migrator.query("delete from catalog_edge where child_id=$1", [
      NOTE_NODE,
    ]);
    await migrator.query("delete from catalog_sync where git_sha='row-fill'");
    await migrator.query("delete from catalog_node where id in ($1,$2,$3)", [
      NOTE_NODE,
      METRIC,
      COLUMN,
    ]);
  });
  afterAll(() => served.drop());

  it("stays in the page answer while it carries no tag", async () => {
    expect(await filled()).toEqual(untagged);
  });

  it.each([
    ["a dimension", NOTE_NODE, { amount: "order_value" }],
    ["a metric", METRIC, { comment: NOTE }],
  ])(
    "leaves %s out once tagged, unless the operation unmasks it for a person who sees it",
    async (_, id, left) => {
      await tagged(id);
      expect(await filled()).toEqual({
        approve_order: left,
        approve_tagged: left,
        hold_order: left,
        list_order: left,
        send_task: {},
      });
      // A handler's action gives none, whatever its file unmasks and this person may
      // see. This replaced the rule that its own `unmask` let the value through: a
      // filled value is kept with the send and in backups for good.
      expect(await filled("pii_reader")).toEqual({
        approve_order: left,
        approve_tagged: fields,
        hold_order: left,
        list_order: left,
        send_task: {},
      });
    },
  );

  /** Two tables of one page, both filling from the same two columns. */
  const tagsReadThrough = async (connect: ReadPool["connect"]) => {
    const table = {
      rows: ENTITY,
      columns: [NOTE, { metric: "order_value", dataset: "sales" }],
      fill: { approve_order: fields, approve_tagged: fields },
    };
    const sections = await heldFill(
      { pool: { connect }, authorizer, logger },
      {
        kind: "person",
        id: "reader",
        roles: ["buyer", "viewer"],
        attributes: { markets: ["DK"] },
        via: "browser",
        client_id: null,
      },
      [approve, unmasked],
      [{ blocks: [{ table }, { table }] }],
    );
    return sections.flatMap(({ blocks }) =>
      blocks.map((block) => block.table?.fill),
    );
  };

  it("reads each column's tags once per page answer, from one snapshot", async () => {
    // With a tag in the catalog, the dimension's own tags are asked for.
    await tagged(METRIC);
    let snapshots = 0;
    const dimensions: unknown[] = [];
    const filledTwice = await tagsReadThrough(async () => {
      snapshots += 1;
      const client = await pool.connect();
      return {
        query: (text: string, values?: unknown[]) => {
          if (text.includes("kind = 'dimension' and id = any"))
            dimensions.push(values?.[0]);
          return client.query(text, values);
        },
        release: (error?: Error) => {
          client.release(error);
        },
      };
    });
    const left = { comment: NOTE };
    expect(filledTwice).toEqual([
      { approve_order: left, approve_tagged: left },
      { approve_order: left, approve_tagged: left },
    ]);
    expect(snapshots).toBe(1);
    expect(dimensions).toEqual([[NOTE_NODE]]);
  });

  it("fills nothing where the tags cannot be read", async () => {
    const none = { approve_order: {}, approve_tagged: {} };
    expect(
      await tagsReadThrough(() => Promise.reject(new Error("no connection"))),
    ).toEqual([none, none]);
  });

  it("leaves a metric out while the catalog is behind the served run", async () => {
    await tagged(NOTE_NODE);
    await migrator.query("delete from catalog_sync where git_sha='row-fill'");
    expect(await filled("pii_reader")).toEqual({
      approve_order: {},
      approve_tagged: { comment: NOTE },
      hold_order: {},
      list_order: {},
      send_task: {},
    });
  });
});

describe("the version of the app a press was drawn from", () => {
  it.each([
    ["another one", "menu-2"],
    ["none, since they see the app no more", undefined],
  ])("is refused where the menu now holds %s", async (_, now) => {
    const buyer = await person();
    menu = now;
    for (const name of [approve.name, own.name]) {
      const refused = await press(buyer, name, { app_version: VERSION });
      expect(refused.status).toBe(409);
      const answer = await body(refused);
      expect(answer).toMatchObject({
        error: "actions.app_changed",
        field: "app_version",
      });
      expect(String(answer.message)).toContain("Reload the page");
    }
    expect(await sends()).toEqual([]);
  });

  it("is asked of nobody who drew no menu", async () => {
    const buyer = await person();
    menu = "menu-2";
    expect((await press(buyer)).status).toBe(202);
  });

  it("is refused on an action that goes to no app", async () => {
    const buyer = await person();
    const refused = await press(buyer, connected.name, {
      app_version: VERSION,
    });
    expect(refused.status).toBe(400);
    expect(await body(refused)).toMatchObject({ field: "app_version" });
  });
});

it("a paused app is said as paused, also where that changed its version", async () => {
  const buyer = await person();
  await migrator.query(
    "insert into paused(name,paused_by) values('purchasing','gone')",
  );
  menu = "menu-2";
  const refused = await press(buyer, approve.name, { app_version: VERSION });
  expect(refused.status).toBe(409);
  expect(await body(refused)).toMatchObject({ error: "actions.paused" });
  // Nobody hears of the pause through a row that is not theirs.
  visible.clear();
  expect((await press(buyer)).status).toBe(404);
  expect(await sends()).toEqual([]);
});
