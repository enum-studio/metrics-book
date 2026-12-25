/**
 * A browser never decides what may be picked. A row is read as the person at the
 * press, and a choice of `options_from` is held to the person's own kept answer of
 * the read. Every refusal of a row reads the same, and no refusal holds the value. Both
 * are asked again before the send leaves, and what nobody can say then ends nothing.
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
import { createActionReleases } from "./action-release.js";
import { createActionService } from "./actions.js";
import type { DatasetCatalog, QueryService } from "./query.js";
import type { TagPolicies } from "./query-masking.js";
import { createRecordStore } from "./record-store.js";
import { mayRunEach } from "./visibility.js";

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
const supplier = picking.fields[0] as (typeof picking.fields)[number];
/** Two rows of one dataset, which its own row is in too. */
const two: CatalogAction = {
  ...picking,
  name: "pick_two",
  fields: [supplier, { ...supplier, name: "second", required: false }],
};
/** Two choices of one read. */
const twice: CatalogAction = {
  ...adding,
  name: "add_twice",
  fields: [choice, { ...choice, name: "second" }],
};
/** An operation of an app, whose permission is asked, with a read that is asked to run. */
const onApp: CatalogAction = {
  name: "assign_list",
  label: "Assign list",
  roles: [],
  fields: [choice],
  target: {
    app: "desk",
    operation: "assign_list",
    label: "Desk",
    object: "order",
    permission: "edit_orders",
    roles: ["buyer"],
    sensitive: false,
    digest: "d".repeat(64),
  },
};
const unmasking: CatalogAction = {
  ...picking,
  name: "pick_unmasked",
  unmask: ["pii"],
};
/** A read of the row it starts from, and an action on that row with a choice of it. */
const ofRow: CatalogAction = {
  ...lists,
  name: "row_lists",
  entity: "picked.sku",
  starts_from: undefined,
};
const onRow: CatalogAction = {
  ...picking,
  name: "add_to_row",
  fields: [
    {
      ...choice,
      options_from: {
        action: "row_lists",
        value: "id",
        label: "title",
        table: "lists",
        row: true,
      },
    },
  ],
};
/** A read that takes a text, which its service may repeat in the answer. */
const echoing: CatalogAction = {
  ...lists,
  name: "find_lists",
  fields: [{ name: "q", type: "text", max: 100 }],
};
const fromEcho: CatalogAction = {
  ...adding,
  name: "add_found",
  fields: [
    {
      ...choice,
      options_from: {
        action: "find_lists",
        value: "id",
        label: "title",
        table: "lists",
        row: false,
      },
    },
  ],
};
/** A read whose value column carries a policy tag. */
const tagged: CatalogAction = {
  ...lists,
  name: "tagged_lists",
  result: [
    {
      name: "lists",
      type: "table",
      columns: [
        { name: "id", type: "text", policy_tags: ["pii"] },
        { name: "title", type: "text" },
      ],
    },
  ],
};
const fromTagged: CatalogAction = {
  ...adding,
  name: "add_tagged",
  fields: [
    {
      ...choice,
      options_from: {
        action: "tagged_lists",
        value: "id",
        label: "title",
        table: "lists",
        row: false,
      },
    },
  ],
};
/** Its handler may ask to be run again later. */
const patient: CatalogAction = {
  ...adding,
  name: "add_patiently",
  target: { connection: "shop", handler: "add_patiently" },
  uses: ["shop.update"],
  limits: LIMITS,
  handler_digest: "c".repeat(64),
  waits: { pause_seconds: 5, wakes: 3, total_seconds: 600 },
};
/** The same for an action that picks a row. */
const patientPicking: CatalogAction = {
  ...picking,
  name: "pick_patiently",
  target: { connection: "shop", handler: "pick_patiently" },
  uses: patient.uses,
  limits: patient.limits,
  handler_digest: patient.handler_digest,
  waits: patient.waits,
};
const actions = [
  picking,
  lists,
  adding,
  bounded,
  several,
  boundedList,
  two,
  twice,
  onApp,
  unmasking,
  ofRow,
  onRow,
  echoing,
  fromEcho,
  tagged,
  fromTagged,
  patient,
  patientPicking,
];
const READS = [lists.name, ofRow.name, echoing.name, tagged.name];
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
const audit = createAuditLog(auditPool, pool);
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
/** The api over these services, as another deployment of the project would have it. */
const serve = (
  declared: readonly CatalogAction[] = actions,
  over: { tagPolicies?: TagPolicies } = {},
  rules: Partial<DatasetCatalog> = {},
) =>
  createActionService({
    assistants: "run_at_once",
    pool,
    logger,
    authorizer,
    audit,
    actions: [...declared],
    connections,
    recordTypes: [],
    records: createRecordStore(pool, authorizer, {
      actions: [...declared],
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
    ...over,
  });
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
const person = (markets = ["DK"], ...roles: string[]) =>
  signIn(built, ["buyer", "viewer", ...roles], { markets });
/** What the sender writes down of a read that went well: without it no answer counts. */
const READ_WELL = {
  status: "done",
  cause: null,
  message: null,
  error: null,
  calls: [
    {
      operation: "shop.read",
      status: 200,
      ms: 1,
      write: false,
      started: true,
    },
  ],
};
/** The read is run and the sender's part is played: it ends with these rows. */
async function fetched(
  cookie: string,
  ids: string[],
  name = lists.name,
  payload: object = {},
) {
  const answer = await press(cookie, name, { fields: {}, ...payload });
  expect(answer.status).toBe(202);
  const id = String((await body(answer)).send_id);
  await database.consumer.query(
    "select public.action_send_take(p.id,p.connection,p.operation,p.body_digest,p.operation_digest) from public.action_send_pending p where p.id=$1",
    [id],
  );
  await database.consumer.query(
    "select public.action_send_finish($1,'done',null,$2::jsonb,$3::jsonb)",
    [
      id,
      JSON.stringify({ lists: ids.map((each) => ({ id: each, title: each })) }),
      JSON.stringify(READ_WELL),
    ],
  );
  return id;
}
const queued = async () =>
  (
    await migrator.query("select from action_send where action<>all($1)", [
      READS,
    ])
  ).rowCount;
const refusal = async (answer: Response) => ({
  status: answer.status,
  text: await answer.text(),
});
const sent = async (answer: Response) => {
  expect(answer.status).toBe(202);
  return String((await body(answer)).send_id);
};
/** The sender looks for work, which asks the api about each send that needs a release. */
const next = () =>
  database.consumer.query("select id from public.action_send_next()");
/** What the api answers the sender now, over this deployment of the project. */
const asked = async (...deployed: Parameters<typeof serve>) => {
  await next();
  const outcome = await createActionReleases({
    actions: deployed[0] ?? actions,
    connections,
    pool,
    listener: () => pool.connect(),
    decision: serve(...deployed).decision,
    access: built.access,
    audit,
    logger,
  }).drain();
  const { rows } = await migrator.query<{ reason: string | null }>(
    "select reason from audit_event where resource_kind='action' and action='release' order by id desc limit 1",
  );
  return { outcome, reason: rows[0]?.reason };
};
const stateOf = async (id: string) =>
  (
    await migrator.query<{ status: string; reason: string | null }>(
      "select status,reason from action_send where id=$1",
      [id],
    )
  ).rows[0];
const ENDED = { status: "failed", reason: "access_changed" };
const WAITS = { status: "pending", reason: null };
const without = (...changed: CatalogAction[]) =>
  actions.map((each) => changed.find(({ name }) => name === each.name) ?? each);
/** What tags the column of a picked row's key carries now. */
const tag = (tags: string[]) =>
  migrator.query(
    "update catalog_node set attrs=$1::jsonb where id='dimension:sellers.seller_id'",
    [
      JSON.stringify({
        primary_key: true,
        type: "text",
        ...(tags.length > 0 && { policy_tags: tags }),
      }),
    ],
  );
/** Takes these roles away from whoever sent it. */
const withdraw = async (id: string, role: string) => {
  const { rowCount } = await migrator.query(
    'update access_assignment a set roles=array_remove(a.roles,$2),revision=revision+1 from "user" u, action_send s where s.id=$1 and u.id=s.requested_by and a.email=u.email',
    [id, role],
  );
  expect(rowCount).toBe(1);
};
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
       ('dimension:sellers.seller_id','dimension','semantic','seller_id',array['sales'],'{"primary_key":true,"type":"text"}'),
       ('dbt_column:picked.sku','dbt_column','mart','sku',array['sales'],'{}'),
       ('dbt_column:sellers.seller_id','dbt_column','mart','seller_id',array['sales'],'{}')
     on conflict(id) do update set datasets=excluded.datasets,attrs=excluded.attrs`,
  );
  await migrator.query(
    `insert into catalog_edge(child_id,parent_id,level,edge_type) values
       ('dimension:picked.sku','model:picked','column','contains'),
       ('dimension:sellers.seller_id','model:sellers','column','contains'),
       ('dimension:picked.sku','dbt_column:picked.sku','column','reads'),
       ('dimension:sellers.seller_id','dbt_column:sellers.seller_id','column','reads')
     on conflict do nothing`,
  );
  app = createApp({
    pool,
    auth: built.auth,
    logger,
    gitSha: "test",
    actionService: serve(),
  });
}, 180_000);
beforeEach(async () => {
  await clear();
  await tag([]);
  theirs = true;
  hidden = false;
  queryDataset.mockClear();
});
afterAll(async () => {
  await clear();
  await migrator.query(
    "delete from catalog_edge where child_id in ('dimension:picked.sku','dimension:sellers.seller_id')",
  );
  await migrator.query(
    "delete from catalog_node where id in ('model:picked','model:sellers','dimension:picked.sku','dimension:sellers.seller_id','dbt_column:picked.sku','dbt_column:sellers.seller_id')",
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

describe("a key with a policy tag", () => {
  const held = async (answer: Response) => {
    expect(answer.status).toBe(403);
    const text = await answer.text();
    expect(JSON.parse(text)).toMatchObject({
      error: "actions.key_held",
      field: "supplier",
    });
    expect(text).not.toContain(SUPPLIER);
    return text.replace(/"request_id":"[^"]*"/u, "");
  };
  const unmasked = (cookie: string, key = SUPPLIER) =>
    press(cookie, unmasking.name, {
      entity_key: "SKU-1",
      fields: { supplier: key },
    });

  it("leaves only where unmask names it, for a person who sees it", async () => {
    await tag(["pii"]);
    const reader = await person(["DK"], "pii_reader");

    await held(await pick(reader, SUPPLIER));
    expect((await unmasked(reader)).status).toBe(202);
    await tag(["pii", "pay"]);
    await held(await unmasked(reader));
    expect(await queued()).toBe(1);
  });

  it("is refused before the row, so alike for a row that is not there", async () => {
    await tag(["pii"]);
    const cookie = await person();

    const there = await held(await unmasked(cookie));
    expect(await held(await unmasked(cookie, "S-none"))).toBe(there);
    expect(queryDataset).not.toHaveBeenCalled();
    expect(await queued()).toBe(0);
  });

  it("holds nothing up where no such row is picked", async () => {
    await tag(["pii"]);
    const cookie = await person();
    await fetched(cookie, ["a"]);
    expect((await add(cookie, "a")).status).toBe(202);
  });
});

describe("the choices of a read", () => {
  const notOne = async (answer: Response) => {
    expect((await body(answer)).error).toBe("actions.choice_not_fetched");
    expect(await queued()).toBe(0);
  };

  it("are those of the row the action starts from, and no other's", async () => {
    const cookie = await person();
    await fetched(cookie, ["a"], ofRow.name, { entity_key: "SKU-1" });
    const on = (entity_key: string) =>
      press(cookie, onRow.name, { entity_key, fields: { list: "a" } });

    await notOne(await on("SKU-2"));
    expect((await on("SKU-1")).status).toBe(202);
  });

  it("never hold what the person had the read repeat", async () => {
    const cookie = await person();
    const typed = { fields: { q: "mine" } };
    await fetched(cookie, ["mine"], echoing.name, typed);
    await notOne(await add(cookie, "mine", fromEcho.name));

    await fetched(cookie, ["a"], echoing.name);
    await fetched(cookie, ["mine"], echoing.name, typed);
    await notOne(await add(cookie, "mine", fromEcho.name));
    expect((await add(cookie, "a", fromEcho.name)).status).toBe(202);
  });

  it("are none where the person sees their column masked", async () => {
    const cookie = await person();
    await fetched(cookie, ["a"], tagged.name);
    await notOne(await add(cookie, "a", fromTagged.name));

    const reader = await person(["DK"], "pii_reader");
    await fetched(reader, ["a"], tagged.name);
    expect((await add(reader, "a", fromTagged.name)).status).toBe(202);
  });

  it("offer their action only to who may run the read, and never without it", async () => {
    const buyer: Principal = {
      kind: "person",
      id: "somebody",
      roles: ["buyer"],
      attributes: {},
      via: "browser",
      client_id: null,
    };
    const may = (...all: CatalogAction[]) =>
      mayRunEach(authorizer, buyer, [adding], all);

    expect(await may(adding, lists)).toEqual([true]);
    expect(await may(adding, { ...lists, roles: ["lister"] })).toEqual([false]);
    expect(await may(adding)).toEqual([false]);
  });
});

describe("a send that rests on more than its own row", () => {
  it.each([
    [
      "a row of the dataset its own is in",
      picking.name,
      { entity_key: "SKU-1", fields: { supplier: SUPPLIER } },
    ],
    [
      "two rows of one dataset",
      two.name,
      {
        entity_key: "SKU-1",
        fields: { supplier: SUPPLIER, second: SUPPLIER },
      },
    ],
    [
      "two choices of one read",
      twice.name,
      { fields: { list: "a", second: "b" } },
    ],
    [
      "an app's operation and a connection's read",
      onApp.name,
      { entity_key: "PO-1", fields: { list: "a" } },
    ],
  ])(
    "is told with its status and in the list: %s",
    async (_, name, payload) => {
      const cookie = await person(["DK"], "admin");
      await fetched(cookie, ["a", "b"]);
      const id = await sent(await press(cookie, name, payload));

      const status = await from(app, `/api/v1/actions/sends/${id}`, {
        headers: { cookie },
      });
      expect(status.status).toBe(200);
      expect(await body(status)).toMatchObject({ status: "pending" });
      for (const query of ["", "?everyone=true"]) {
        const list = await from(app, `/api/v1/action-sends${query}`, {
          headers: { cookie },
        });
        expect(list.status).toBe(200);
        expect((await body(list)).sends).toContainEqual(
          expect.objectContaining({ send_id: id, action: name, opens: true }),
        );
      }
    },
  );
});

describe("before the send leaves", () => {
  const picked = async (cookie: string, name = picking.name) =>
    sent(
      await press(cookie, name, {
        entity_key: "SKU-1",
        fields: { supplier: SUPPLIER },
      }),
    );
  const chosen = async (cookie: string, name = adding.name) =>
    sent(await add(cookie, "a", name));

  it("passes where nothing has changed", async () => {
    const cookie = await person();
    await fetched(cookie, ["a"]);
    await picked(cookie);
    await chosen(cookie);

    expect((await asked()).outcome).toEqual(["released", "released"]);
  });

  it("a row that is no longer theirs ends it", async () => {
    const id = await picked(await person());
    theirs = false;

    expect(await asked()).toEqual({
      outcome: ["refused"],
      reason: "actions.row_unknown",
    });
    expect(await stateOf(id)).toEqual(ENDED);
  });

  it("a row whose rules are not published yet leaves it waiting", async () => {
    const id = await picked(await person());
    theirs = false;

    const { outcome } = await asked(
      actions,
      {},
      {
        rowRules: () => [{ field: "sellers.country", attribute: "markets" }],
        semanticSourceDigest: "f".repeat(64),
      },
    );
    expect(outcome).toEqual(["undecided"]);
    expect(await stateOf(id)).toEqual(WAITS);
  });

  it("a key whose column has a new tag ends it", async () => {
    const id = await picked(await person(["DK"], "pii_reader"));
    await tag(["pii"]);

    expect(await asked()).toEqual({ outcome: ["refused"], reason: "key_held" });
    expect(await stateOf(id)).toEqual(ENDED);
  });

  it("a key the person may no longer see in the clear ends it", async () => {
    await tag(["pii"]);
    const id = await picked(await person(["DK"], "pii_reader"), unmasking.name);
    await withdraw(id, "pii_reader");

    expect(await asked()).toEqual({ outcome: ["refused"], reason: "key_held" });
    expect(await stateOf(id)).toEqual(ENDED);
  });

  it("a newer answer without the choice ends it", async () => {
    const cookie = await person();
    await fetched(cookie, ["a"]);
    const id = await chosen(cookie);
    await fetched(cookie, ["b"]);

    expect(await asked()).toEqual({
      outcome: ["refused"],
      reason: "actions.choice_not_fetched",
    });
    expect(await stateOf(id)).toEqual(ENDED);
  });

  it("a choice whose column they now see masked ends it", async () => {
    const cookie = await person(["DK"], "pii_reader");
    await fetched(cookie, ["a"], tagged.name);
    const id = await chosen(cookie, fromTagged.name);
    await withdraw(id, "pii_reader");

    expect(await asked()).toEqual({
      outcome: ["refused"],
      reason: "actions.choice_not_fetched",
    });
    expect(await stateOf(id)).toEqual(ENDED);
  });

  it("a mask that cannot be checked leaves it waiting", async () => {
    const cookie = await person(["DK"], "pii_reader");
    await fetched(cookie, ["a"], tagged.name);
    const id = await chosen(cookie, fromTagged.name);
    await withdraw(id, "pii_reader");

    const { outcome } = await asked(actions, {
      tagPolicies: () => Promise.reject(new Error("the catalog is away")),
    });
    expect(outcome).toEqual(["undecided"]);
    expect(await stateOf(id)).toEqual(WAITS);
  });

  it("a right to the read that is gone ends it", async () => {
    const cookie = await person();
    await fetched(cookie, ["a"]);
    const id = await chosen(cookie);

    const { outcome } = await asked(without({ ...lists, roles: ["lister"] }));
    expect(outcome).toEqual(["refused"]);
    expect(await stateOf(id)).toEqual(ENDED);
  });

  it("another version of the read ends it, as its answer is of the old one", async () => {
    const cookie = await person();
    await fetched(cookie, ["a"]);
    const id = await chosen(cookie);

    expect(
      await asked(without({ ...lists, handler_digest: "b".repeat(64) })),
    ).toEqual({
      outcome: ["refused"],
      reason: "actions.choice_not_fetched",
    });
    expect(await stateOf(id)).toEqual(ENDED);
  });

  it("a choice of a read on a row leaves it waiting until that row's rules are published", async () => {
    const cookie = await person();
    await fetched(cookie, ["a"], ofRow.name, { entity_key: "SKU-1" });
    const id = await sent(
      await press(cookie, onRow.name, {
        entity_key: "SKU-1",
        fields: { list: "a" },
      }),
    );

    expect(
      await asked(
        actions,
        {},
        {
          rowRules: () => [{ field: "picked.country", attribute: "markets" }],
          semanticSourceDigest: "f".repeat(64),
        },
      ),
    ).toMatchObject({ outcome: ["undecided"] });
    expect(await stateOf(id)).toEqual(WAITS);
  });

  /** It leaves, its handler asks to be run again, and that time has come. */
  const waited = async (id: string) => {
    expect((await asked()).outcome).toEqual(["released"]);
    await database.consumer.query(
      "select public.action_send_take(p.id,p.connection,p.operation,p.body_digest,p.operation_digest) from public.action_send_pending p where p.id=$1",
      [id],
    );
    await database.consumer.query(
      "select public.action_send_wait($1,5,600,3,$2,1,20,false,$3::jsonb)",
      [
        id,
        JSON.stringify({ job: "1" }),
        JSON.stringify({
          status: "waiting",
          cause: null,
          message: null,
          error: null,
          calls: [],
        }),
      ],
    );
    await migrator.query(
      `update action_send set requested_at=requested_at-d,started_at=started_at-d,woken_at=woken_at-d,
         wakes_at=wakes_at-d,waits_until=waits_until-d from (select interval '6 seconds' as d) gone where id=$1`,
      [id],
    );
  };

  it("a key whose column gets a tag while its handler waits ends it", async () => {
    const id = await picked(
      await person(["DK"], "pii_reader"),
      patientPicking.name,
    );
    await waited(id);
    await tag(["pii"]);

    expect(await asked()).toEqual({ outcome: ["refused"], reason: "key_held" });
    expect(await stateOf(id)).toEqual(ENDED);
  });

  it("a send that has left and waited is not held to its choices again", async () => {
    const cookie = await person();
    await fetched(cookie, ["a"]);
    const id = await chosen(cookie, patient.name);
    await waited(id);
    await fetched(cookie, ["b"]);

    expect((await asked()).outcome).toEqual(["released"]);
    expect(await stateOf(id)).toEqual(WAITS);
  });
});
