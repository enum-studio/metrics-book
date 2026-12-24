/**
 * A browser never decides what may be picked. A row is read as the person at the
 * press, and a choice of `options_from` is held to the person's own kept answer of
 * the read. Every refusal of a row reads the same, and no refusal holds the value.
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
import { createActionService } from "./actions.js";
import type { QueryService } from "./query.js";
import { createRecordStore } from "./record-store.js";

const SUPPLIER = "S-7341";
const LIMITS = {
  timeout_seconds: 60,
  calls: 10,
  call_seconds: 15,
  request_bytes: 32768,
};
const picking: CatalogAction = {
  name: "pick_supplier",
  label: "Pick supplier",
  roles: ["buyer"],
  entity: "picked.sku",
  fields: [
    {
      name: "supplier",
      type: "row",
      of: "sellers.seller_id",
      datasets: ["sales"],
      required: true,
    },
  ],
  target: { connection: "shop", operation: "update" },
};
const lists: CatalogAction = {
  name: "list_lists",
  label: "Lists",
  roles: ["buyer"],
  fields: [],
  does: "read",
  starts_from: "nothing",
  target: { connection: "shop", handler: "list_lists" },
  uses: ["shop.read"],
  limits: LIMITS,
  handler_digest: "a".repeat(64),
  result: [
    {
      name: "lists",
      type: "table",
      columns: [
        { name: "id", type: "text" },
        { name: "title", type: "text" },
      ],
    },
  ],
};
const choice: CatalogAction["fields"][number] = {
  name: "list",
  type: "choice",
  required: true,
  options_from: {
    action: "list_lists",
    value: "id",
    label: "title",
    table: "lists",
    row: false,
  },
};
const adding: CatalogAction = {
  name: "add_member",
  label: "Add member",
  roles: ["buyer"],
  does: "create",
  starts_from: "nothing",
  fields: [choice],
  target: { connection: "shop", operation: "update" },
};
const bounded: CatalogAction = {
  ...adding,
  name: "add_in_market",
  fields: [{ ...choice, within: "markets" }],
};
const several: CatalogAction = {
  ...adding,
  name: "add_members",
  fields: [{ ...choice, type: "list", min: 1, max: 3 }],
};
const boundedList: CatalogAction = {
  ...adding,
  name: "add_markets",
  fields: [
    {
      name: "list",
      type: "list",
      options: ["DK", "SE", "NO"],
      within: "markets",
      required: true,
      min: 1,
      max: 3,
    },
  ],
};
const actions = [picking, lists, adding, bounded, several, boundedList];
const connections = [
  {
    name: "shop",
    kind: "http" as const,
    origin: "https://shop.example.com",
    secret_names: ["CONNECTION__SHOP__TOKEN"],
    allow: [
      { operation: "update", method: "POST" as const, path: "/members" },
      { operation: "read", method: "GET" as const, path: "/lists" },
    ],
  },
];

const logger = createLogger("error", () => undefined);
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const database = syncDatabase();
const built = build([]);
let policy: PolicyCerbos;
let authorizer: Authorizer;

/** Whether the person's row rules give them the row, and whether its key is masked. */
let theirs = true;
let hidden = false;
const queryDataset = vi.fn(
  (
    _: Principal,
    { input }: { input: { filters: { values: readonly string[] }[] } },
  ) => {
    const found = theirs && input.filters[0]?.values[0] === SUPPLIER;
    return Promise.resolve({
      has_more: false,
      next_cursor: null,
      columns: [{ name: "row_key", semantic_type: "text" }],
      result: {
        fields: ["row_key"],
        records: found ? [[hidden ? "h4sh" : SUPPLIER]] : [],
      },
      masked_fields: hidden
        ? [{ field: "row_key", tag: "pii", mask: "sha256" }]
        : [],
    });
  },
);
let app: ReturnType<typeof createApp>;
const press = (cookie: string, name: string, payload: object) =>
  from(app, `/api/v1/actions/${name}`, {
    method: "POST",
    headers: { origin: BASE, "content-type": "application/json", cookie },
    body: JSON.stringify({ press_id: randomUUID(), ...payload }),
  });
const pick = (cookie: string, supplier: string) =>
  press(cookie, picking.name, { entity_key: "SKU-1", fields: { supplier } });
const add = (cookie: string, list: string, name = adding.name) =>
  press(cookie, name, { fields: { list } });
const person = (markets = ["DK"]) =>
  signIn(built, ["buyer", "viewer"], { markets });
/** The read is run and the sender's part is played: it ends with these rows. */
async function fetched(cookie: string, ids: string[]) {
  const answer = await press(cookie, lists.name, { fields: {} });
  expect(answer.status).toBe(202);
  const id = String((await body(answer)).send_id);
  await database.consumer.query(
    "select public.action_send_take(p.id,p.connection,p.operation,p.body_digest,p.operation_digest) from public.action_send_pending p where p.id=$1",
    [id],
  );
  await database.consumer.query(
    "select public.action_send_finish($1,'done',null,$2::jsonb,'{}'::jsonb)",
    [
      id,
      JSON.stringify({ lists: ids.map((each) => ({ id: each, title: each })) }),
    ],
  );
  return id;
}
const queued = async () =>
  (
    await migrator.query("select from action_send where action<>$1", [
      lists.name,
    ])
  ).rowCount;
const refusal = async (answer: Response) => ({
  status: answer.status,
  text: await answer.text(),
});
const clear = async () => {
  await migrator.query("delete from action_send_grant");
  await migrator.query("delete from action_send");
  await migrator.query("delete from audit_event where resource_kind='action'");
};

beforeAll(async () => {
  policy = startCerbosPolicy({}, {});
  authorizer = createAuthorizer(policy.url);
  await database.start();
  await migrator.query(
    `insert into catalog_node(id,kind,layer,name,datasets,attrs) values
       ('model:picked','model','semantic','picked',array['sales'],'{}'),
       ('model:sellers','model','semantic','sellers',array['sales'],'{}'),
       ('dimension:picked.sku','dimension','semantic','sku',array['sales'],'{"primary_key":true,"type":"text"}'),
       ('dimension:sellers.seller_id','dimension','semantic','seller_id',array['sales'],'{"primary_key":true,"type":"text"}')
     on conflict(id) do update set datasets=excluded.datasets,attrs=excluded.attrs`,
  );
  await migrator.query(
    `insert into catalog_edge(child_id,parent_id,level,edge_type) values
       ('dimension:picked.sku','model:picked','column','contains'),
       ('dimension:sellers.seller_id','model:sellers','column','contains')
     on conflict do nothing`,
  );
  app = createApp({
    pool,
    auth: built.auth,
    logger,
    gitSha: "test",
    actionService: createActionService({
      pool,
      logger,
      authorizer,
      audit: createAuditLog(auditPool, pool),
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
      },
    }),
  });
}, 180_000);
beforeEach(async () => {
  await clear();
  theirs = true;
  hidden = false;
  queryDataset.mockClear();
});
afterAll(async () => {
  await clear();
  await migrator.query(
    "delete from catalog_edge where parent_id in ('model:picked','model:sellers')",
  );
  await migrator.query(
    "delete from catalog_node where id in ('model:picked','model:sellers','dimension:picked.sku','dimension:sellers.seller_id')",
  );
  policy.close();
  await Promise.all([auditPool.end(), database.stop()]);
});

describe("a picked row", () => {
  it("goes with the send where the person sees it", async () => {
    expect((await pick(await person(), SUPPLIER)).status).toBe(202);
  });

  it("answers a row that is missing, not theirs or masked alike, and sends nothing", async () => {
    const cookie = await person();
    const missing = await refusal(await pick(cookie, "S-none"));
    theirs = false;
    const unseen = await refusal(await pick(cookie, SUPPLIER));
    theirs = true;
    hidden = true;
    const masked = await refusal(await pick(cookie, SUPPLIER));

    expect(missing.status).toBe(403);
    expect(missing.text).toContain("actions.row_unknown");
    expect(missing.text).not.toContain("S-none");
    for (const other of [unseen, masked]) {
      expect(other.status).toBe(403);
      expect(other.text.replace(/"request_id":"[^"]*"/u, "")).toBe(
        missing.text.replace(/"request_id":"[^"]*"/u, ""),
      );
    }
    expect(await queued()).toBe(0);
  });
});

describe("a choice from a read", () => {
  const refused = async (answer: Response) => {
    expect(answer.status).toBe(409);
    expect((await body(answer)).error).toBe("actions.choice_not_fetched");
    expect(await queued()).toBe(0);
  };

  it("is taken from the person's own newest answer", async () => {
    const cookie = await person();
    await fetched(cookie, ["DK", "old"]);
    await fetched(cookie, ["DK", "a"]);

    await refused(await add(cookie, "old"));
    expect((await add(cookie, "a")).status).toBe(202);
  });

  it("is refused without an answer, and outside it", async () => {
    const cookie = await person();
    await refused(await add(cookie, "a"));
    await fetched(cookie, ["a"]);
    await refused(await add(cookie, "b"));
  });

  it("is never taken from another person's answer", async () => {
    await fetched(await person(), ["a"]);

    await refused(await add(await person(), "a"));
  });

  it("is refused once the answer is more than 24 hours old", async () => {
    const cookie = await person();
    const id = await fetched(cookie, ["a"]);
    await migrator.query(
      `update action_send set requested_at=requested_at-interval '25 hours',
         started_at=started_at-interval '25 hours',finished_at=finished_at-interval '25 hours'
       where id=$1`,
      [id],
    );
    await migrator.query(
      "update action_send_result set kept_at=kept_at-interval '25 hours' where send_id=$1",
      [id],
    );

    await refused(await add(cookie, "a"));
  });

  it("is held to within too, though the answer holds it", async () => {
    const cookie = await person(["DK"]);
    await fetched(cookie, ["DK", "SE"]);

    const outside = await add(cookie, "SE", bounded.name);
    expect((await body(outside)).error).toBe("actions.outside_within");
    expect((await add(cookie, "DK", bounded.name)).status).toBe(202);
  });
});

describe("a list of choices", () => {
  const addAll = (cookie: string, list: string[], name = several.name) =>
    press(cookie, name, { fields: { list } });

  it("holds every choice to the person's own answer of the read", async () => {
    const cookie = await person();
    await fetched(cookie, ["a", "b"]);

    const outside = await addAll(cookie, ["a", "c"]);
    expect((await body(outside)).error).toBe("actions.choice_not_fetched");
    expect(await queued()).toBe(0);
    expect((await addAll(cookie, ["a", "b"])).status).toBe(202);
  });

  it("holds every choice to within, and keeps the order of the options", async () => {
    const cookie = await person(["DK", "SE"]);

    const outside = await addAll(cookie, ["DK", "NO"], boundedList.name);
    expect((await body(outside)).error).toBe("actions.outside_within");
    const none = await addAll(cookie, [], boundedList.name);
    expect((await body(none)).error).toBe("records.choice_count");
    expect(await queued()).toBe(0);
    expect((await addAll(cookie, ["SE", "DK"], boundedList.name)).status).toBe(
      202,
    );
    const { rows } = await migrator.query<{ fields: unknown }>(
      "select fields from action_send where action=$1",
      [boundedList.name],
    );
    expect(rows).toEqual([{ fields: { list: ["DK", "SE"] } }]);
  });
});

describe("an action that picks a row", () => {
  it("is not there for someone who may not query its dataset", async () => {
    const cookie = await signIn(built, ["buyer"], { markets: ["DK"] });

    const answer = await pick(cookie, SUPPLIER);

    expect(answer.status).not.toBe(202);
    expect(queryDataset).not.toHaveBeenCalled();
    expect(await queued()).toBe(0);
  });
});
