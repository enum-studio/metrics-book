/**
 * An action may send columns of its row to an outside service (`from_row`). The api reads
 * them as the person, only values they were shown and confirmed leave, a masked one never
 * does, and the values are gone when the send ends. The row's name is read, shown and
 * confirmed in the same way, and never leaves.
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
  withApiKeys,
} from "../../test/service-account.js";
import { syncDatabase } from "../../test/sync-database.js";
import { type Authorizer, createAuthorizer } from "../access/authorize.js";
import type { CatalogAction } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { createApp } from "../app.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import { type AuditLog, createAuditLog } from "../audit/audit-log.js";
import { createLogger } from "../log.js";
import { createActionReleases } from "./action-release.js";
import { rowDigestKey } from "./action-row-shown.js";
import { createActionService } from "./actions.js";
import type { QueryService } from "./query.js";
import { createRecordStore } from "./record-store.js";
import { ServiceError } from "./service-error.js";

const KEY = "SKU-1";
const TITLE = "products.title";
const PRICE = "products.price";
/** What the row holds, as nothing else in a test does. */
const SECRET = "Crimson mug 7341";

const send: CatalogAction = {
  name: "list_product",
  label: "List in shop",
  roles: ["buyer"],
  entity: "products.sku",
  fields: [{ name: "note", type: "text", max: 100 }],
  from_row: [TITLE, PRICE],
  target: { connection: "shop", handler: "list_product" },
  uses: ["shop.update"],
  confirm: true,
  limits: {
    timeout_seconds: 60,
    calls: 10,
    call_seconds: 15,
    request_bytes: 32768,
  },
  handler_digest: "a".repeat(64),
};
const unmasked: CatalogAction = {
  ...send,
  name: "list_tagged",
  unmask: ["pii"],
};
/** Asked about again before it leaves. */
const decided: CatalogAction = {
  ...unmasked,
  name: "list_decided",
  policy: "list",
  decide_on: { fields: ["amount"] },
  fields: [{ name: "amount", type: "number", required: true, min: 0 }],
};
const plain: CatalogAction = {
  ...send,
  name: "touch_product",
  from_row: undefined,
};
const entity_label = { dimension: TITLE, datasets: ["sales"] };
/** Asks to confirm, and sends nothing of its row: only its name is shown. */
const called: CatalogAction = {
  ...plain,
  name: "hold_product",
  label: "Hold product",
  entity_label,
};
const calm: CatalogAction = {
  ...called,
  name: "watch_product",
  confirm: undefined,
};
const priced: CatalogAction = {
  ...send,
  name: "price_product",
  from_row: [PRICE],
  entity_label,
};
/** What it is called stands in no dataset the action is about. */
const elsewhere: CatalogAction = {
  ...called,
  name: "hold_elsewhere",
  entity_label: { dimension: TITLE, datasets: ["finance"] },
};
/** Nothing in its file says that it deletes, but the operation it uses does. */
const removed: CatalogAction = {
  ...send,
  name: "remove_product",
  label: "Take out of the shop",
  uses: ["shop.remove"],
};
const actions = [
  send,
  removed,
  unmasked,
  decided,
  plain,
  called,
  calm,
  priced,
  elsewhere,
];
const connections = [
  {
    name: "shop",
    kind: "http" as const,
    origin: "https://shop.example.com",
    secret_names: ["CONNECTION__SHOP__TOKEN"],
    allow: [
      { operation: "update", method: "POST" as const, path: "/products" },
      {
        operation: "remove",
        method: "DELETE" as const,
        path: "/products/{entity_key}",
      },
    ],
  },
];
const POLICY = `
apiVersion: api.cerbos.dev/v1
resourcePolicy:
  resource: action
  version: list
  rules:
    - actions: [submit]
      effect: EFFECT_ALLOW
      roles: [buyer]
      condition:
        match:
          expr: R.attr.fields.amount <= 1000.0
`;

const logged: string[] = [];
const logger = createLogger("debug", (line) => logged.push(line));
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const audit = createAuditLog(auditPool, pool);
const database = syncDatabase();
const built = build([]);
let policy: PolicyCerbos;
let authorizer: Authorizer;

/** The row as the person's own governed query answers it now. */
let row: Record<string, string | null> | undefined;
let masked: string[] = [];
let denied: string[] = [];
const readers: Principal[] = [];
const queryDataset = vi.fn(
  (
    principal: Principal,
    {
      aql,
      input,
    }: { aql: string; input: { filters: { values: readonly string[] }[] } },
  ) => {
    readers.push(principal);
    const columns = [...aql.matchAll(/(\w+): products\.(\w+)/gu)].map(
      ([, name = "", column = ""]) => ({ name, column }),
    );
    if (columns.some(({ column }) => denied.includes(column)))
      return Promise.reject(
        new ServiceError(403, "masked_field_denied", "It is withheld."),
      );
    const found = row?.sku === input.filters[0]?.values[0] ? row : undefined;
    return Promise.resolve({
      has_more: false,
      next_cursor: null,
      columns: columns.map(({ name, column }) => ({
        name,
        semantic_type: column === "price" ? "number" : "text",
      })),
      result: {
        fields: columns.map(({ name }) => name),
        records: found
          ? [
              columns.map(({ column }) =>
                masked.includes(column) ? "h4sh" : (found[column] ?? null),
              ),
            ]
          : [],
      },
      masked_fields: columns
        .filter(({ column }) => masked.includes(column))
        .map(({ name }) => ({ field: name, tag: "pii", mask: "sha256" })),
    });
  },
);
const service = (over: { digestKey?: Buffer; audit?: AuditLog } = {}) =>
  createActionService({
    assistants: "run_at_once",
    pool,
    logger,
    authorizer,
    audit,
    ...over,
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
    },
  });
let app: ReturnType<typeof createApp>;
const press = (
  cookie: string,
  name: string,
  { query = "", ...payload }: Record<string, unknown> & { query?: string } = {},
) =>
  from(app, `/api/v1/actions/${name}${query}`, {
    method: "POST",
    headers: { origin: BASE, "content-type": "application/json", cookie },
    body: JSON.stringify({
      entity_key: KEY,
      fields: {},
      press_id: randomUUID(),
      ...payload,
    }),
  });
const shown = (cookie: string, name = send.name, key = KEY) =>
  from(app, `/api/v1/actions/${name}?entity_key=${key}`, {
    headers: { cookie },
  });
type Shown = {
  name?: { dimension: string; text: string | null; hidden: boolean };
  digest: string;
  read_at: string;
  columns: { name: string; value: unknown; type: string | null }[];
};
const rowOf = async (answer: Response) => (await body(answer)).row as Shown;
const person = (...roles: string[]) =>
  signIn(built, ["buyer", "viewer", ...roles], { markets: ["DK"] });
const kept = async () =>
  (
    await migrator.query<{ columns: Record<string, unknown> }>(
      "select columns from action_send_row",
    )
  ).rows.map(({ columns }) => columns);
const sends = async () =>
  (await migrator.query<{ id: string }>("select id from action_send")).rows;
/** One press as a person makes it: shown, then confirmed. */
const confirmed = async (
  cookie: string,
  name = send.name,
  payload: Record<string, unknown> = {},
) => {
  const { digest } = await rowOf(await shown(cookie, name));
  const answer = await press(cookie, name, { row_digest: digest, ...payload });
  expect(answer.status).toBe(202);
  return String((await body(answer)).send_id);
};
const tag = (tags: string[], column = TITLE) =>
  migrator.query("update catalog_node set attrs=$2::jsonb where id=$1", [
    `dimension:${column}`,
    JSON.stringify({
      type: column === PRICE ? "number" : "text",
      ...(tags.length > 0 && { policy_tags: tags }),
    }),
  ]);
const take = (id: string) =>
  database.consumer.query(
    "select public.action_send_take(p.id,p.connection,p.operation,p.body_digest,p.operation_digest) from public.action_send_pending p where p.id=$1",
    [id],
  );
const read = async (id: string) =>
  (
    await database.consumer.query<{ given: unknown }>(
      "select public.action_send_row_read($1) as given",
      [id],
    )
  ).rows[0]?.given;
const clear = async () => {
  await migrator.query("delete from action_send_grant");
  await migrator.query("delete from action_send");
  await migrator.query("delete from audit_event where resource_kind='action'");
};

beforeAll(async () => {
  policy = startCerbosPolicy({}, { "actions/list.yaml": POLICY });
  authorizer = createAuthorizer(policy.url);
  await database.start();
  await migrator.query(
    `insert into catalog_node(id,kind,layer,name,datasets,attrs) values
       ('model:products','model','semantic','products',array['sales'],'{}'),
       ('dimension:products.sku','dimension','semantic','sku',array['sales'],'{"primary_key":true,"type":"text"}'),
       ('dimension:products.title','dimension','semantic','title',array['sales'],'{"type":"text"}'),
       ('dimension:products.price','dimension','semantic','price',array['sales'],'{"type":"number"}')
     on conflict(id) do update set datasets=excluded.datasets,attrs=excluded.attrs`,
  );
  await migrator.query(
    `insert into catalog_edge(child_id,parent_id,level,edge_type)
       select 'dimension:products.'||c,'model:products','column','contains'
       from unnest(array['sku','title','price']) c on conflict do nothing`,
  );
  // Which column each is read from. Without it a dimension counts as reading any
  // column of its model, so a tag on one of them would hold them all.
  await migrator.query(
    `insert into catalog_node(id,kind,layer,name,datasets,attrs)
       select 'dbt_column:products.'||c,'dbt_column','mart',c,array['sales'],'{}'
       from unnest(array['sku','title','price']) c on conflict do nothing`,
  );
  await migrator.query(
    `insert into catalog_edge(child_id,parent_id,level,edge_type)
       select 'dimension:products.'||c,'dbt_column:products.'||c,'column','reads'
       from unnest(array['sku','title','price']) c on conflict do nothing`,
  );
  await migrator.query(
    "update catalog_node set label='Product title' where id=$1",
    [`dimension:${TITLE}`],
  );
  app = createApp({
    pool,
    auth: built.auth,
    logger,
    gitSha: "test",
    actionService: service(),
  });
}, 180_000);
beforeEach(async () => {
  await clear();
  await tag([]);
  await tag([], PRICE);
  row = { sku: KEY, title: SECRET, price: "120.50" };
  masked = [];
  denied = [];
  readers.length = 0;
  logged.length = 0;
  queryDataset.mockClear();
});
afterAll(async () => {
  await clear();
  await migrator.query(
    "delete from catalog_edge where parent_id='model:products'",
  );
  await migrator.query(
    "delete from catalog_node where id='model:products' or id like 'dimension:products.%' or id like 'dbt_column:products.%'",
  );
  policy.close();
  await Promise.all([auditPool.end(), database.stop()]);
});

describe("what a person is shown", () => {
  it("is what the press sends, exactly, read as themselves both times", async () => {
    const buyer = await person();
    const answer = await shown(buyer);
    expect(answer.status).toBe(200);
    const before = await rowOf(answer);
    expect(before.columns).toEqual([
      { name: TITLE, label: "Product title", value: SECRET, type: "text" },
      { name: PRICE, value: "120.50", type: "number" },
    ]);
    expect(Number.isNaN(Date.parse(before.read_at))).toBe(false);
    const dry = await press(buyer, send.name, { query: "?dry_run=true" });
    expect(await rowOf(dry)).toMatchObject({
      digest: before.digest,
      columns: before.columns,
    });
    expect(await sends()).toEqual([]);
    expect(await kept()).toEqual([]);
    const sent = await press(buyer, send.name, { row_digest: before.digest });
    expect(sent.status).toBe(202);
    expect(await kept()).toEqual([{ [TITLE]: SECRET, [PRICE]: "120.50" }]);
    expect(new Set(readers.map(({ id }) => id)).size).toBe(1);
    expect(readers.length).toBe(3);
  });

  it("says that a value is empty, and sends it as nothing", async () => {
    row = { sku: KEY, title: null, price: "0" };
    await confirmed(await person());
    expect(await kept()).toEqual([{ [TITLE]: null, [PRICE]: "0" }]);
  });

  it("is a missing action for a row they do not see", async () => {
    const buyer = await person();
    row = undefined;
    const refused = await shown(buyer);
    expect(refused.status).toBe(404);
    expect(await body(refused)).toMatchObject({ error: "action_not_found" });
    expect(
      (await press(buyer, send.name, { row_digest: "0".repeat(64) })).status,
    ).toBe(404);
    expect(await sends()).toEqual([]);
  });

  it("has a digest under the server's key, so no value can be guessed from it", async () => {
    const buyer = await person();
    const digestUnder = async (secret: string) => {
      const on = createApp({
        pool,
        auth: built.auth,
        logger,
        gitSha: "test",
        actionService: service({ digestKey: rowDigestKey(secret) }),
      });
      const answer = await from(
        on,
        `/api/v1/actions/${send.name}?entity_key=${KEY}`,
        { headers: { cookie: buyer } },
      );
      return (await rowOf(answer)).digest;
    };
    const first = await digestUnder("one secret");
    expect(await digestUnder("one secret")).toBe(first);
    expect(await digestUnder("another secret")).not.toBe(first);
  });

  it("refuses a value with a NUL at the read, naming the column", async () => {
    row = { sku: KEY, title: `${SECRET}\u0000`, price: "1" };
    const buyer = await person();
    for (const refused of [
      await shown(buyer),
      await press(buyer, send.name, { query: "?dry_run=true" }),
      await press(buyer, send.name, { row_digest: "0".repeat(64) }),
    ]) {
      expect(refused.status).toBe(409);
      const text = await refused.text();
      expect(JSON.parse(text)).toMatchObject({
        error: "actions.row_unsendable",
        value: TITLE,
      });
      expect(text).not.toContain(SECRET);
    }
    expect(await sends()).toEqual([]);
  });

  it("is nothing to who may not run the action", async () => {
    const viewer = await signIn(built, ["viewer"], { markets: ["DK"] });
    const refused = await shown(viewer);
    expect(refused.status).toBe(404);
    expect(await refused.text()).not.toContain(SECRET);
    expect(queryDataset).not.toHaveBeenCalled();
  });
});

describe("a press", () => {
  it("without the digest sends nothing, and gives the values to show", async () => {
    const buyer = await person();
    const refused = await press(buyer, send.name);
    expect(refused.status).toBe(409);
    const answer = await body(refused);
    expect(answer).toMatchObject({
      error: "actions.row_unconfirmed",
      field: "row_digest",
    });
    const { digest, columns } = answer.row as Shown;
    expect(columns[0]?.value).toBe(SECRET);
    expect(answer.suggestion).toContain(digest);
    expect(await sends()).toEqual([]);
    expect((await press(buyer, send.name, { row_digest: digest })).status).toBe(
      202,
    );
  });

  it("sends nothing where the row changed after it was shown", async () => {
    const buyer = await person();
    const { digest } = await rowOf(await shown(buyer));
    row = { sku: KEY, title: SECRET, price: "99.00" };
    const refused = await press(buyer, send.name, { row_digest: digest });
    expect(refused.status).toBe(409);
    const answer = await body(refused);
    expect(answer.error).toBe("actions.row_changed");
    const now = answer.row as Shown;
    expect(now.columns[1]?.value).toBe("99.00");
    expect(now.digest).not.toBe(digest);
    expect(await sends()).toEqual([]);
    expect(await kept()).toEqual([]);
  });

  it("takes no digest of another row or another action", async () => {
    const buyer = await person();
    const { digest } = await rowOf(await shown(buyer));
    expect(
      await body(await press(buyer, unmasked.name, { row_digest: digest })),
    ).toMatchObject({ error: "actions.row_changed" });
    row = { sku: "SKU-2", title: SECRET, price: "120.50" };
    expect(
      await body(
        await press(buyer, send.name, {
          entity_key: "SKU-2",
          row_digest: digest,
        }),
      ),
    ).toMatchObject({ error: "actions.row_changed" });
    expect(await sends()).toEqual([]);
  });

  it("cannot bring a value of its own", async () => {
    const buyer = await person();
    const { digest } = await rowOf(await shown(buyer));
    const forged = { [TITLE]: "forged", [PRICE]: "1" };
    for (const smuggled of [
      { row: forged },
      { columns: forged },
      { from_row: forged },
      { row: { digest, columns: [{ name: TITLE, value: "forged" }] } },
      { [TITLE]: "forged" },
      { fields: { [TITLE]: "forged" } },
      { fields: { title: "forged" } },
    ]) {
      const refused = await press(buyer, send.name, {
        row_digest: digest,
        ...smuggled,
      });
      expect(refused.status).toBe(400);
    }
    expect(await sends()).toEqual([]);
    // A field that says the same is a field, and stands apart from the row.
    await confirmed(buyer, send.name, { fields: { note: "forged" } });
    expect(await kept()).toEqual([{ [TITLE]: SECRET, [PRICE]: "120.50" }]);
  });

  it("repeated gives the first send, whatever the row holds by then", async () => {
    const buyer = await person();
    const press_id = randomUUID();
    const { digest } = await rowOf(await shown(buyer));
    const id = await confirmed(buyer, send.name, { press_id });
    row = { sku: KEY, title: "Another", price: "1" };
    const again = await body(
      await press(buyer, send.name, { press_id, row_digest: digest }),
    );
    expect(again).toMatchObject({ send_id: id, repeated: true });
    expect(await kept()).toEqual([{ [TITLE]: SECRET, [PRICE]: "120.50" }]);
  });

  it("under a used press_id with another row_digest, or none, is refused", async () => {
    const buyer = await person();
    const press_id = randomUUID();
    const { digest } = await rowOf(await shown(buyer));
    const id = await confirmed(buyer, send.name, { press_id });
    row = { sku: KEY, title: SECRET, price: "99.00" };
    const { digest: later } = await rowOf(await shown(buyer));
    const refusedAsReused = async () => {
      for (const other of [
        { row_digest: later },
        {},
        { query: "?dry_run=true" },
      ]) {
        const refused = await press(buyer, send.name, { press_id, ...other });
        expect(refused.status).toBe(409);
        expect(await body(refused)).toMatchObject({
          error: "actions.press_reused",
        });
      }
    };
    await refusedAsReused();
    // And once the send has ended, when its values are gone.
    await take(id);
    await database.consumer.query(
      "select public.action_send_finish($1,'done',null)",
      [id],
    );
    await refusedAsReused();
    const again = await press(buyer, send.name, {
      press_id,
      row_digest: digest,
    });
    expect(await body(again)).toMatchObject({ send_id: id, repeated: true });
    expect(await sends()).toHaveLength(1);
  });

  it("is refused while viewing as someone, also as a dry run, and nothing is read", async () => {
    const buyer = await person();
    const { digest } = await rowOf(await shown(buyer));
    const [reader] = readers;
    if (reader === undefined) throw new Error("nothing was read");
    const viewing: Principal = {
      ...reader,
      impersonation: {
        id: randomUUID(),
        actor_person_id: "the-admin",
        actor_session_id: "the-admins-session",
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
    };
    // The audit of a view-as records reads alone, so a stand-in takes this one.
    const unrecorded = vi.fn(() => Promise.resolve());
    const own = service({
      audit: { record: unrecorded, recordAll: unrecorded },
    });
    queryDataset.mockClear();
    for (const dryRun of [false, true])
      await expect(
        own.run(
          viewing,
          randomUUID(),
          send.name,
          {
            entity_key: KEY,
            fields: {},
            press_id: randomUUID(),
            row_digest: digest,
          },
          dryRun,
        ),
      ).rejects.toMatchObject({ code: "access.impersonation_read_only" });
    expect(queryDataset).not.toHaveBeenCalled();
    expect(await sends()).toEqual([]);
  });

  it("of a service account reads the row as the account and sends what it confirmed", async () => {
    const account = await withApiKeys({ roles: ["buyer", "viewer"] });
    const { key } = await account.make();
    const on = createApp({
      pool,
      auth: account.built.auth,
      logger,
      gitSha: "test",
      apiKeys: apiKeyRuntime(pool),
      actionService: service(),
    });
    const headers = {
      origin: BASE,
      "content-type": "application/json",
      authorization: `Bearer ${key}`,
    };
    const answer = await from(
      on,
      `/api/v1/actions/${send.name}?entity_key=${KEY}`,
      { headers },
    );
    expect(answer.status).toBe(200);
    const { digest } = await rowOf(answer);
    const sent = await from(on, `/api/v1/actions/${send.name}`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        entity_key: KEY,
        fields: {},
        press_id: randomUUID(),
        row_digest: digest,
      }),
    });
    expect(sent.status).toBe(202);
    expect(await kept()).toEqual([{ [TITLE]: SECRET, [PRICE]: "120.50" }]);
    expect(new Set(readers.map(({ kind }) => kind))).toEqual(
      new Set(["service_account"]),
    );
  });

  it("names no digest for an action that sends nothing of its row", async () => {
    const buyer = await person();
    const refused = await press(buyer, plain.name, {
      row_digest: "0".repeat(64),
    });
    expect(refused.status).toBe(400);
    expect(await body(refused)).toMatchObject({ field: "row_digest" });
  });

  it("refuses values that are too large", async () => {
    row = { sku: KEY, title: "x".repeat(30_001), price: "1" };
    const refused = await shown(await person());
    expect(refused.status).toBe(409);
    expect(await body(refused)).toMatchObject({
      error: "actions.row_too_large",
    });
  });
});

describe("what a screen writes it with", () => {
  it("is the format of a number, which changes nothing of what is confirmed", async () => {
    const buyer = await person();
    const before = await rowOf(await shown(buyer));
    await migrator.query(
      `update catalog_node set attrs=attrs||'{"format":"#,##0.0"}' where id=any($1)`,
      [[`dimension:${PRICE}`, `dimension:${TITLE}`]],
    );
    const { columns, digest } = await rowOf(await shown(buyer));
    // A text has none, whatever its file says.
    expect(columns).toEqual([
      { name: TITLE, label: "Product title", value: SECRET, type: "text" },
      { name: PRICE, format: "#,##0.0", value: "120.50", type: "number" },
    ]);
    expect(digest).toBe(before.digest);
  });

  it("is that an action deletes, also where only its operation says so", async () => {
    const buyer = await person();
    expect(await body(await shown(buyer, removed.name))).toMatchObject({
      deletes: true,
    });
    expect(await body(await shown(buyer))).not.toHaveProperty("deletes");
    const dry = await body(
      await press(buyer, removed.name, { query: "?dry_run=true" }),
    );
    expect(typeof dry.confirm).toBe("string");
    expect(await sends()).toEqual([]);
  });
});

describe("a column that may not leave", () => {
  /** Refused at the read before the press, at a dry run and at the press. */
  const refusedEverywhere = async (cookie: string, name: string) => {
    for (const refused of [
      await shown(cookie, name),
      await press(cookie, name, { query: "?dry_run=true" }),
      await press(cookie, name),
      await press(cookie, name, { row_digest: "0".repeat(64) }),
    ]) {
      expect(refused.status).toBe(403);
      const text = await refused.text();
      expect(JSON.parse(text)).toMatchObject({
        error: "actions.row_held",
        value: TITLE,
        columns: [{ name: TITLE, label: "Product title" }],
      });
      for (const value of [SECRET, "h4sh", "120.50"])
        expect(text).not.toContain(value);
    }
    expect(await sends()).toEqual([]);
    expect(await kept()).toEqual([]);
  };

  it("is one the governed read masks for them, though the file says nothing", async () => {
    masked = ["title"];
    await refusedEverywhere(await person(), send.name);
  });

  it("is one the governed read withholds, and it alone is named", async () => {
    denied = ["title"];
    await refusedEverywhere(await person(), send.name);
  });

  it("is one that got a policy tag after the build, also for who sees it", async () => {
    await tag(["pii"]);
    await refusedEverywhere(await person("pii_reader"), send.name);
    expect(queryDataset).not.toHaveBeenCalled();
  });

  it("is one with an unmasked tag for a person who sees it masked", async () => {
    await tag(["pii"]);
    await refusedEverywhere(await person(), unmasked.name);
  });

  it("leaves with an unmasked tag for a person who sees it", async () => {
    await tag(["pii"]);
    await confirmed(await person("pii_reader"), unmasked.name);
    expect(await kept()).toEqual([{ [TITLE]: SECRET, [PRICE]: "120.50" }]);
  });

  it("is asked about once for all the columns, and each answers for itself", async () => {
    await tag(["pii"]);
    await tag(["pay"], PRICE);
    const reader = await person("pii_reader");
    expect(await body(await shown(reader, unmasked.name))).toMatchObject({
      error: "actions.row_held",
      value: PRICE,
    });
    await tag(["pii"], PRICE);
    expect(
      await body(await shown(await person(), unmasked.name)),
    ).toMatchObject({
      error: "actions.row_held",
      value: `${TITLE}, ${PRICE}`,
      columns: [{ name: TITLE, label: "Product title" }, { name: PRICE }],
    });
    const asked = vi.spyOn(authorizer, "authorize");
    expect((await shown(reader, unmasked.name)).status).toBe(200);
    expect(
      asked.mock.calls.filter(([, action]) => action === "unmask"),
    ).toHaveLength(1);
    asked.mockRestore();
  });

  it("stops a press between the showing and the sending", async () => {
    const buyer = await person();
    const { digest } = await rowOf(await shown(buyer));
    await tag(["pii"]);
    expect(
      await body(await press(buyer, send.name, { row_digest: digest })),
    ).toMatchObject({ error: "actions.row_held" });
    expect(await sends()).toEqual([]);
  });

  it("stops a send that waits for its release, and its values go", async () => {
    await tag(["pii"]);
    const buyer = await person("pii_reader");
    const id = await confirmed(buyer, decided.name, { fields: { amount: 9 } });
    await database.consumer.query("select public.action_send_next()");
    await tag(["pii", "pay"]);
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
    expect(rows).toEqual([{ reason: "row_held" }]);
    expect(await kept()).toEqual([]);
    expect(await read(id)).toBeNull();
  });
});

describe("the values", () => {
  it("are in no audit row and no log, which name the columns alone", async () => {
    const buyer = await person();
    await press(buyer, send.name);
    const id = await confirmed(buyer);
    masked = ["title"];
    await press(buyer, send.name);
    const { rows } = await migrator.query<{ line: string }>(
      "select to_jsonb(a)::text as line from audit_event a where resource_kind='action'",
    );
    expect(rows.length).toBeGreaterThan(3);
    masked = [];
    const { digest } = await rowOf(await shown(buyer));
    const written = [...rows.map(({ line }) => line), ...logged].join("\n");
    for (const value of [SECRET, "120.50", digest])
      expect(written).not.toContain(value);
    expect(rows.some(({ line }) => line.includes(TITLE))).toBe(true);
    const { rows: queued } = await migrator.query<{ line: string }>(
      "select to_jsonb(s)::text as line from action_send s where id=$1",
      [id],
    );
    expect(queued[0]?.line).not.toContain(SECRET);
  });

  it("are read by the sender alone, and only while it sends", async () => {
    const id = await confirmed(await person());
    expect(await read(id)).toBeNull();
    await take(id);
    expect(await read(id)).toEqual({ [TITLE]: SECRET, [PRICE]: "120.50" });
    await expect(
      pool.query("select public.action_send_row_read($1)", [id]),
    ).rejects.toMatchObject({ code: "42501" });
    for (const db of [pool, database.consumer])
      await expect(
        db.query("select * from public.action_send_row"),
      ).rejects.toMatchObject({ code: "42501" });
  });

  it.each([
    ["done", null],
    ["failed", "destination_refused"],
  ])("are deleted when the send ends as %s", async (status, reason) => {
    const id = await confirmed(await person());
    await take(id);
    await database.consumer.query(
      "select public.action_send_finish($1,$2,$3)",
      [id, status, reason],
    );
    expect(await kept()).toEqual([]);
  });

  it("are deleted when a send expires that nobody took", async () => {
    const id = await confirmed(await person());
    await migrator.query(
      "update action_send_grant set issued_at=now()-interval '11 minutes',expires_at=now()-interval '1 minute'",
    );
    await take(id);
    const { rows } = await migrator.query("select reason from action_send");
    expect(rows).toEqual([{ reason: "grant_expired" }]);
    expect(await kept()).toEqual([]);
  });

  const reasons = async () =>
    (
      await migrator.query<{ reason: string }>(
        "select reason from action_send order by reason",
      )
    ).rows.map(({ reason }) => reason);

  it("are deleted when the action was paused before the send left", async () => {
    const id = await confirmed(await person());
    await migrator.query(
      "insert into paused(name,paused_by) values('shop','operator')",
    );
    try {
      await take(id);
    } finally {
      await migrator.query("delete from paused");
    }
    expect(await reasons()).toEqual(["paused"]);
    expect(await kept()).toEqual([]);
  });

  it("are deleted when the person was suspended before the send left", async () => {
    const id = await confirmed(await person());
    await migrator.query(
      `update "user" set banned=true,ban_reason='Test' where id=(select requested_by from action_send where id=$1)`,
      [id],
    );
    await take(id);
    expect(await reasons()).toEqual(["access_changed"]);
    expect(await kept()).toEqual([]);
  });

  it("are deleted when a reconciliation ends a send, taken or still waiting", async () => {
    const buyer = await person();
    await take(await confirmed(buyer));
    await confirmed(buyer);
    await migrator.query(
      "update action_send set requested_at=now()-interval '2 hours',started_at=now()-interval '1 hour' where status='sending'",
    );
    // Deployed without the action, so what waits for it ends too.
    const deployed = "c".repeat(64);
    await migrator.query("delete from delivery_configuration");
    await migrator.query(
      "insert into delivery_configuration(project_name,digest,action_bindings,channels) values('from_row',$1,'{}','{}')",
      [deployed],
    );
    try {
      await pool.query("select public.delivery_reconcile('from_row',$1)", [
        deployed,
      ]);
    } finally {
      await migrator.query("delete from delivery_configuration");
    }
    expect(await reasons()).toEqual(["connection_changed", "sender_failed"]);
    expect(await kept()).toEqual([]);
  });

  it("are deleted when a sender died in the middle", async () => {
    await take(await confirmed(await person()));
    await migrator.query(
      "update action_send set requested_at=now()-interval '2 hours',started_at=now()-interval '1 hour'",
    );
    await database.consumer.query("select public.action_send_recover()");
    const { rows } = await migrator.query("select reason from action_send");
    expect(rows).toEqual([{ reason: "sender_failed" }]);
    expect(await kept()).toEqual([]);
  });

  it("cannot be put beside a send that was taken", async () => {
    const answer = await press(await person(), plain.name);
    const plainId = String((await body(answer)).send_id);
    await take(plainId);
    await pool.query("select public.action_send_row_keep($1,$2,$3)", [
      plainId,
      JSON.stringify({ [TITLE]: "late" }),
      "d".repeat(64),
    ]);
    expect(await kept()).toEqual([]);
  });
});

describe("what the row is called", () => {
  const digests = async () =>
    (
      await migrator.query<{ row_digest: string | null }>(
        "select row_digest from action_send",
      )
    ).rows.map(({ row_digest }) => row_digest);

  it("is shown with the key's row, and a press carries its digest", async () => {
    const buyer = await person();
    const answer = await rowOf(await shown(buyer, called.name));
    expect(answer.name).toEqual({
      dimension: TITLE,
      text: SECRET,
      hidden: false,
    });
    expect(answer.columns).toEqual([]);
    const dry = await press(buyer, called.name, { query: "?dry_run=true" });
    expect(await rowOf(dry)).toMatchObject({
      name: answer.name,
      digest: answer.digest,
    });
    const sent = await press(buyer, called.name, { row_digest: answer.digest });
    expect(sent.status).toBe(202);
    // Neither the name nor its digest is kept with the send: only the key leaves.
    expect(await kept()).toEqual([]);
    expect(await digests()).toEqual([null]);
  });

  it("says what the key is by its column's label, and by nothing where it has none", async () => {
    const buyer = await person();
    const bare = await rowOf(await shown(buyer, called.name));
    expect(bare.name).not.toHaveProperty("key_label");
    const label = (text: string | null) =>
      migrator.query("update catalog_node set label=$1 where id=$2", [
        text,
        "dimension:products.sku",
      ]);
    await label("SKU");
    try {
      const said = await rowOf(await shown(buyer, called.name));
      expect(said.name).toEqual({ ...bare.name, key_label: "SKU" });
      // The row is the same row, so what was confirmed of it still holds.
      expect(said.digest).toBe(bare.digest);
      const dry = await press(buyer, called.name, { query: "?dry_run=true" });
      expect((await rowOf(dry)).name).toEqual(said.name);
    } finally {
      await label(null);
    }
  });

  it("is asked for where the action asks to confirm, and only there", async () => {
    const buyer = await person();
    const refused = await press(buyer, called.name);
    expect(refused.status).toBe(409);
    const answer = await body(refused);
    expect(answer).toMatchObject({
      error: "actions.row_unconfirmed",
      field: "row_digest",
    });
    expect(answer.message).toContain(`"${SECRET}" (${KEY})`);
    expect(await sends()).toEqual([]);
    queryDataset.mockClear();
    expect((await press(buyer, calm.name)).status).toBe(202);
    expect(queryDataset).not.toHaveBeenCalled();
  });

  it.each([called.name, calm.name, priced.name])(
    "stops a press of %s that was shown another one, and says the new one",
    async (name) => {
      const buyer = await person();
      const { digest } = await rowOf(await shown(buyer, name));
      row = { sku: KEY, title: "Blue mug 9", price: "120.50" };
      const refused = await press(buyer, name, { row_digest: digest });
      expect(refused.status).toBe(409);
      const answer = await body(refused);
      expect(answer.error).toBe("actions.row_changed");
      expect(answer.message).toContain(`"Blue mug 9" (${KEY})`);
      expect(await sends()).toEqual([]);
      const now = (answer.row as Shown).digest;
      expect((await press(buyer, name, { row_digest: now })).status).toBe(202);
    },
  );

  it("is said to be hidden where it is masked or withheld, and nothing of it is given", async () => {
    const buyer = await person();
    const { digest } = await rowOf(await shown(buyer, called.name));
    for (const hide of [
      () => (masked = ["title"]),
      () => {
        masked = [];
        denied = ["title"];
      },
    ]) {
      hide();
      const limits = await shown(buyer, called.name);
      expect(limits.status).toBe(200);
      const text = await limits.text();
      expect((JSON.parse(text) as { row: Shown }).row.name).toEqual({
        dimension: TITLE,
        text: null,
        hidden: true,
      });
      const stale = await press(buyer, called.name, { row_digest: digest });
      expect(stale.status).toBe(409);
      const refusal = await stale.text();
      expect(refusal).toContain("hidden from you");
      for (const each of [text, refusal])
        for (const value of [SECRET, "h4sh"]) expect(each).not.toContain(value);
      // There is no name to confirm, so the key alone is.
      expect((await press(buyer, called.name)).status).toBe(202);
    }
  });

  it("does not hold up the values of a row whose name is hidden", async () => {
    denied = ["title"];
    const { name, columns } = await rowOf(
      await shown(await person(), priced.name),
    );
    expect(name?.hidden).toBe(true);
    expect(columns.map(({ value }) => value)).toEqual(["120.50"]);
  });

  it("is a missing action for a key they do not see, before anything is asked", async () => {
    const buyer = await person();
    const { digest } = await rowOf(await shown(buyer, called.name));
    const gone = await (await shown(buyer, "no_such_action")).text();
    for (const [title, unseen] of [
      ["no row", () => (row = undefined)],
      [
        "a masked key",
        () => {
          row = { sku: KEY, title: SECRET, price: "1" };
          masked = ["sku"];
        },
      ],
      [
        "a withheld key",
        () => {
          masked = [];
          denied = ["sku"];
        },
      ],
    ] as const) {
      unseen();
      for (const refused of [
        await shown(buyer, called.name),
        await press(buyer, called.name),
        await press(buyer, called.name, { row_digest: digest }),
        await press(buyer, called.name, { query: "?dry_run=true" }),
      ]) {
        expect(refused.status, title).toBe(404);
        expect(await refused.text(), title).toBe(gone);
      }
    }
    expect(await sends()).toEqual([]);
  });

  it("is left out of a row without one, whose key alone is confirmed", async () => {
    row = { sku: KEY, title: "  ", price: "1" };
    const buyer = await person();
    expect((await rowOf(await shown(buyer, called.name))).name).toEqual({
      dimension: TITLE,
      text: null,
      hidden: false,
    });
    expect((await press(buyer, called.name)).status).toBe(202);
  });

  it("is not read from a dataset the action is not about", async () => {
    const buyer = await person();
    expect(await body(await shown(buyer, elsewhere.name))).not.toHaveProperty(
      "row",
    );
    expect(queryDataset).not.toHaveBeenCalled();
    expect((await press(buyer, elsewhere.name)).status).toBe(202);
    const refused = await press(buyer, elsewhere.name, {
      row_digest: "0".repeat(64),
    });
    expect(refused.status).toBe(400);
  });

  it("answers a repeat of a press with the first send, also after a rename", async () => {
    const buyer = await person();
    const press_id = randomUUID();
    const { digest } = await rowOf(await shown(buyer, called.name));
    const first = await body(
      await press(buyer, called.name, { press_id, row_digest: digest }),
    );
    row = { sku: KEY, title: "Blue mug 9", price: "1" };
    const later = await rowOf(await shown(buyer, called.name));
    expect(
      await body(
        await press(buyer, called.name, {
          press_id,
          row_digest: later.digest,
        }),
      ),
    ).toMatchObject({ send_id: first.send_id, repeated: true });
    expect(await sends()).toHaveLength(1);
  });

  it("is in no log and no audit row", async () => {
    const buyer = await person();
    const { digest } = await rowOf(await shown(buyer, called.name));
    await press(buyer, called.name);
    await press(buyer, called.name, { row_digest: digest });
    row = { sku: KEY, title: "Blue mug 9", price: "1" };
    await press(buyer, called.name, { row_digest: digest });
    const { rows } = await migrator.query(
      "select to_jsonb(a) as event from audit_event a where resource_kind='action'",
    );
    expect(rows.length).toBeGreaterThan(3);
    for (const text of [JSON.stringify(rows), logged.join("\n")])
      for (const value of [SECRET, "Blue mug 9", digest])
        expect(text).not.toContain(value);
  });
});
