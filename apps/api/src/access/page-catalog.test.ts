import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { FILL_LAYOUT, STANDARD_LAYOUT } from "../../test/page-layouts.js";
import {
  alertCondition,
  alertConditionError,
  catalogDigest,
  layoutDefinition,
  loadPageCatalog,
  offeredAction,
  pageResourceOf,
  pageResourcesOf,
  personalAlertConditionError,
  recordType,
  recordTypeResource,
  sharedAlertName,
  type PageCatalog,
} from "./page-catalog.js";

const empty = {
  shell: {
    groups: [],
    filters: [],
    exports: ["present", "markdown", "pdf", "pptx"],
    csv: true,
  },
  pages: [],
  actions: [],
  record_types: [],
  connections: [],
  alert_rules: [],
};
it("accepts the layouts mb build resolves, both of them, with no field it does not know", () => {
  for (const layout of [STANDARD_LAYOUT, FILL_LAYOUT])
    expect(layoutDefinition.parse(layout)).toEqual(layout);
});

it("reads the columns chosen for a model's rows, and refuses an empty choice", () => {
  const root = mkdtempSync(join(tmpdir(), "mb_rows_catalog_"));
  const load = (rows: unknown) => {
    mkdirSync(join(root, "catalog"), { recursive: true });
    writeFileSync(
      join(root, "catalog/pages.json"),
      JSON.stringify({ ...empty, rows }),
    );
    return loadPageCatalog(root);
  };
  try {
    const rows = { order_lines: ["orders.order_number", "products.title"] };
    expect(load(rows).rows).toEqual(rows);
    expect(() => load({ order_lines: [] })).toThrow();
  } finally {
    rmSync(root, { recursive: true });
  }
});

it("accepts optional typed goal plans and refuses unknown plan fields", () => {
  const root = mkdtempSync(join(tmpdir(), "mb_goals_catalog_"));
  const node = {
    metric: "sales.revenue",
    direction: "higher_is_better",
    target: { kind: "vs_last_year", value: "0.10" },
    children: [],
  };
  const plan = {
    year: 2026,
    team: "marketing",
    title: "Marketing",
    objective: "Grow",
    root: node.metric,
    file: "goals/2026/marketing.yml",
    tree: node,
    guardrails: [],
    status: {
      at_risk: "0.98",
      off_track: "0.93",
      band: { on_track: "0.03", at_risk: "0.08" },
    },
  };
  try {
    mkdirSync(join(root, "catalog"));
    writeFileSync(
      join(root, "catalog/pages.json"),
      JSON.stringify({ ...empty, goals: [plan] }),
    );
    expect(loadPageCatalog(root).goals).toEqual([plan]);
    writeFileSync(
      join(root, "catalog/pages.json"),
      JSON.stringify({ ...empty, goals: [{ ...plan, unknown: "refuse" }] }),
    );
    expect(() => loadPageCatalog(root)).toThrow("rebuild the api image");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
it("takes each way a connection signs in, by name and never with a value", () => {
  const root = mkdtempSync(join(tmpdir(), "mb_sign_in_catalog_"));
  const url = "https://login.example.test/token";
  const id = "CONNECTION__CRM__ID";
  const load = (auth: unknown) => {
    const connection = {
      name: "crm",
      kind: "http",
      origin: "https://crm.example.test",
      secret_names: [id],
      auth,
      allow: [{ operation: "create", method: "POST", path: "/tasks" }],
    };
    mkdirSync(join(root, "catalog"), { recursive: true });
    writeFileSync(
      join(root, "catalog/pages.json"),
      JSON.stringify({ ...empty, connections: [connection] }),
    );
    return loadPageCatalog(root).connections[0]?.auth;
  };
  const client = { url, client_id: id, client_secret: id };
  try {
    for (const auth of [
      { query: { name: "key", secret: id } },
      {
        client_credentials: {
          ...client,
          send: "basic",
          extra: { tenant: "one" },
          header: "X-Token",
          prefix: "",
        },
      },
      {
        refresh_token: {
          ...client,
          refresh_token: id,
          scope: "tasks",
          changes: false,
        },
      },
      {
        jwt: {
          algorithm: "RS256",
          key: id,
          key_field: "private_key",
          issuer: { field: "client_email" },
          subject: "app",
          claims: { aud: url, admin: false, groups: ["one"], level: 2 },
          lifetime: 600,
          exchange: { url, grant: "jwt_bearer", token: "token" },
        },
      },
    ])
      expect(load(auth)).toEqual(auth);
    for (const auth of [
      { client_credentials: { ...client, client_secret: "a value" } },
      { client_credentials: { ...client, url: "http://login.example.test" } },
      { refresh_token: { ...client, refresh_token: id } },
      { refresh_token: { ...client, refresh_token: id, changes: true } },
      { script: true },
    ])
      expect(() => load(auth)).toThrow("rebuild the api image");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
it("serves every kind of action, with what it does and may call", () => {
  const root = mkdtempSync(join(tmpdir(), "mb_action_kinds_"));
  const base = {
    label: "Hide product",
    entity: "products.product_id",
    fields: [{ name: "market", type: "text", max: 2, required: true }],
    target: { connection: "shop", operation: "hide" },
    roles: ["buyer"],
  };
  const result = [
    {
      name: "categories",
      type: "table",
      columns: [{ name: "id", type: "text", policy_tags: ["personal"] }],
    },
  ];
  const load = (actions: unknown[], allow: unknown[] = [], more = {}) => {
    mkdirSync(join(root, "catalog"), { recursive: true });
    writeFileSync(
      join(root, "catalog/pages.json"),
      JSON.stringify({
        ...empty,
        ...more,
        actions,
        connections: [
          {
            name: "shop",
            kind: "http",
            origin: "https://shop.example.test",
            secret_names: ["CONNECTION__SHOP__TOKEN"],
            allow: [
              { operation: "hide", method: "DELETE", path: "/products" },
              ...allow,
            ],
          },
        ],
      }),
    );
    return loadPageCatalog(root);
  };
  try {
    const nothing = { starts_from: "nothing" };
    const price = { name: "price", type: "number", min: 0, required: true };
    const counted = {
      fields: [price],
      policy: "refund",
      decide_on: { totals: ["refunded"] },
      totals: { refunded: { sum: "price", per: "person", within: "31d" } },
    };
    const limits = {
      timeout_seconds: 600,
      calls: 100,
      call_seconds: 15,
      request_bytes: 32768,
    };
    const leaves = {
      target: { connection: "shop", handler: "hide_product" },
      uses: ["shop.hide"],
      confirm: true,
      limits,
      handler_digest: "a".repeat(64),
      from_row: ["products.product_name"],
      steps: ["Hide the product"],
      waits: { pause_seconds: 5, wakes: 60, total_seconds: 3600 },
    };
    const picked = {
      name: "shelf",
      type: "row",
      of: "shelves.shelf_id",
      datasets: ["stock"],
    };
    const served = load(
      [
        { name: "plain", ...base },
        {
          name: "removes",
          ...base,
          does: "delete",
          confirm: true,
          uses: ["shop.hide"],
        },
        { name: "makes", ...base, does: "create", ...nothing },
        { name: "looks", ...base, does: "read", result },
        {
          name: "looks_anywhere",
          ...base,
          entity: undefined,
          does: "read",
          ...nothing,
          unscoped: "The same for every market.",
          result,
        },
        { name: "answers", ...base, result },
        {
          name: "handled",
          ...base,
          target: { connection: "shop", handler: "hide_product" },
          uses: ["shop.hide"],
          confirm: true,
          limits,
          handler_digest: "a".repeat(64),
        },
        {
          name: "handled_by_two",
          ...base,
          target: { connections: ["shop", "books"], handler: "hide_product" },
          uses: ["shop.hide", "books.note"],
          limits,
          handler_digest: "a".repeat(64),
          result: [
            ...result,
            { name: "link", type: "url" },
            { name: "note", type: "text", max: 100 },
          ],
        },
        {
          name: "narrowed",
          ...base,
          fields: [{ ...base.fields[0], within: "markets" }],
        },
        {
          name: "decided",
          ...base,
          policy: "refund",
          decide_on: {
            fields: [base.fields[0]?.name],
            row: [`${base.entity.split(".")[0] ?? ""}.status`],
          },
        },
        {
          name: "counted",
          ...base,
          ...counted,
        },
        { name: "picks_a_row", ...base, fields: [picked], unmask: ["pii"] },
        {
          name: "takes_a_choice",
          ...base,
          fields: [
            {
              name: "category",
              type: "choice",
              options_from: {
                action: "looks",
                value: "id",
                label: "id",
                table: "categories",
                row: true,
              },
            },
          ],
          unmask: ["personal"],
        },
        { name: "for_all", ...base, roles: "everyone", policy: "refund" },
        { name: "sends_its_row", ...base, ...leaves, unmask: ["pii"] },
      ],
      [
        { operation: "categories", method: "GET", path: "/categories" },
        { operation: "search", method: "POST", path: "/q", reads: true },
        {
          operation: "change",
          method: "POST",
          path: "/q",
          refused_at: ["data.change.userErrors"],
        },
      ],
    );
    expect(served.actions.map(({ name }) => name)).toEqual([
      "plain",
      "removes",
      "makes",
      "looks",
      "looks_anywhere",
      "answers",
      "handled",
      "handled_by_two",
      "narrowed",
      "decided",
      "counted",
      "picks_a_row",
      "takes_a_choice",
      "for_all",
      "sends_its_row",
    ]);
    // The word, and not a list with a role of that name.
    expect(served.actions.at(-2)?.roles).toBe("everyone");
    expect(served.actions[1]).toEqual({
      name: "removes",
      ...base,
      does: "delete",
      confirm: true,
      uses: ["shop.hide"],
    });
    // A screen knows which columns leave. An app's page may hear what comes of them,
    // so it lists no action that unmasks one.
    const sends = { name: "sends", ...base, ...leaves };
    expect(offeredAction.strip().parse(sends)).toMatchObject({
      from_row: leaves.from_row,
    });
    const listing = { apps: [{ ...app, actions: ["sends"] }] };
    expect(load([sends], [], listing).actions).toHaveLength(1);
    expect(() => load([{ ...sends, unmask: ["pii"] }], [], listing)).toThrow(
      "rebuild the api image",
    );
    // A screen is given what to ask for, without what only the sender reads.
    const [shown] = served.actions
      .slice(6)
      .map((each) => offeredAction.strip().parse(each));
    expect(shown).toEqual({
      name: "handled",
      ...base,
      target: { connection: "shop", handler: "hide_product" },
      confirm: true,
    });
    for (const wrong of [
      // Not left out in silence: only a create or a read has no entity.
      { ...base, entity: undefined },
      { ...base, entity: undefined, does: "delete", confirm: true },
      { ...base, does: "update" },
      { ...base, does: "purge" },
      { ...base, starts_from: "a row" },
      // For everyone, with nothing to decide, or as who may write a record type.
      { ...base, roles: "everyone" },
      {
        ...base,
        roles: "everyone",
        policy: "refund",
        target: { records: "note" },
      },
      { ...base, roles: "support", policy: "refund" },
      // A policy whose question would be short of what it decides on.
      { ...base, policy: "default" },
      { ...base, policy: "Refund" },
      { ...base, decide_on: {} },
      { ...base, policy: "refund", decide_on: { totals: ["refunded"] } },
      // A total that would limit nothing, or could be taken from.
      { ...base, ...counted, policy: undefined, decide_on: undefined },
      { ...base, ...counted, decide_on: { fields: ["price"] } },
      { ...base, ...counted, decide_on: { totals: ["times"] } },
      { ...base, policy: "refund", totals: {} },
      { ...base, ...counted, fields: [{ ...price, min: -1 }] },
      { ...base, ...counted, fields: [{ ...price, min: undefined }] },
      { ...base, ...counted, fields: [{ ...price, required: false }] },
      { ...base, ...counted, fields: [{ ...price, type: "text" }] },
      ...[
        { sum: "unknown", per: "person", within: "1d" },
        { sum: "price", count: true, per: "person", within: "1d" },
        { per: "person", within: "1d" },
        { count: false, per: "person", within: "1d" },
        { count: true, per: "team", within: "1d" },
        { count: true, per: "person", within: "32d" },
        { count: true, per: "person", within: "745h" },
        { count: true, per: "person", within: "0h" },
        { count: true, per: "person", within: "30m" },
      ].map((refunded) => ({
        ...base,
        ...counted,
        decide_on: { totals: ["refunded"] },
        totals: { refunded },
      })),
      { ...base, policy: "refund", decide_on: { fields: ["unknown"] } },
      { ...base, policy: "refund", decide_on: { row: ["other_model.status"] } },
      {
        ...base,
        policy: "refund",
        does: "create",
        starts_from: "nothing",
        decide_on: { row: [base.entity] },
      },
      { ...base, result: [{ ...result[0], type: "file" }] },
      { ...base, handler_digest: "changed" },
      { ...base, from_row: leaves.from_row },
      { ...base, ...leaves, from_row: [] },
      { ...base, ...leaves, from_row: ["other_model.status"] },
      { ...base, ...leaves, from_row: [base.entity, base.entity] },
      { ...base, ...leaves, ...nothing },
      { ...base, steps: leaves.steps },
      { ...base, ...leaves, steps: [] },
      { ...base, ...leaves, steps: ["Hide it", "Hide it"] },
      { ...base, ...leaves, steps: ["x".repeat(61)] },
      { ...base, ...leaves, steps: ["Two\nlines"] },
      { ...base, waits: leaves.waits },
      ...[
        { pause_seconds: 4 },
        { wakes: 0 },
        { wakes: 61 },
        { total_seconds: 3601 },
        { pause_seconds: 700, total_seconds: 600 },
        { pause_seconds: 600, total_seconds: 600 },
        { pause_seconds: 3600 },
      ].map((other) => ({
        ...base,
        ...leaves,
        waits: { ...leaves.waits, ...other },
      })),
      { ...base, ...leaves, from_row: undefined, unmask: ["pii"] },
      { ...base, unmask: ["pii"] },
      // A record keeps the key here, so there is nothing to let out.
      {
        ...base,
        target: { records: "note" },
        fields: [picked],
        unmask: ["pii"],
      },
      {
        ...base,
        target: { ...base.target, handler: "hide_product" },
      },
    ])
      expect(() => load([{ name: "wrong", ...wrong }])).toThrow(
        "rebuild the api image",
      );
    const change = { operation: "change", method: "POST", path: "/q" };
    for (const refused_at of [
      [],
      ["a", "b", "c", "d", "e", "f"],
      ["a".repeat(201)],
      [""],
      ["a..b"],
      ["a.0"],
      ["$.a"],
    ])
      expect(() => load([], [{ ...change, refused_at }])).toThrow(
        "rebuild the api image",
      );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
const app = {
  name: "purchasing",
  label: "Purchasing",
  owner: "supply@example.com",
  contract: "trial-1",
  origin: "https://purchasing.example.com",
  permissions: {
    see_orders: { label: "See purchase orders", roles: ["viewer"] },
    configure: { label: "Change the settings", roles: [] },
  },
  screens: {
    orders: {
      label: "Purchase orders",
      path: "/orders",
      permission: "see_orders",
    },
  },
  feeds: {
    purchase_orders: {
      path: "/feeds/purchase_orders",
      key: "order_id",
      columns: {
        order_id: {
          type: "text",
          description: "The order's number.",
          policy_tags: [],
        },
      },
    },
  },
};
it("keeps the project's apps, and reads a catalog without any as before", () => {
  const root = mkdtempSync(join(tmpdir(), "mb_apps_catalog_"));
  const load = (catalog: object) => {
    writeFileSync(
      join(root, "catalog/pages.json"),
      JSON.stringify({ ...empty, ...catalog }),
    );
    return loadPageCatalog(root);
  };
  try {
    mkdirSync(join(root, "catalog"));
    expect(load({})).not.toHaveProperty("apps");
    expect(load({ apps: [app] }).apps).toEqual([app]);
    for (const refused of [
      { ...app, surprise: true },
      { ...app, origin: "http://purchasing.example.com" },
      {
        ...app,
        permissions: { see_orders: { label: "See", roles: "viewer" } },
      },
      { ...app, permissions: { see_orders: { label: "See" } } },
      {
        ...app,
        screens: {
          orders: { ...app.screens.orders, permission: "hasOwnProperty" },
        },
      },
      {
        ...app,
        screens: {
          orders: { ...app.screens.orders, path: "//evil.example.com" },
        },
      },
    ])
      expect(() => load({ apps: [refused] })).toThrow("rebuild the api image");
    expect(() => load({ apps: [app, app] })).toThrow("rebuild the api image");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
it("keeps what a table's row opens in an app, and nothing beside its app and name", () => {
  const withOpen = (open: object) =>
    load({
      ...empty,
      shell: {
        ...empty.shell,
        groups: [{ name: "Metrics Book", book: true, pages: ["guides/start"] }],
      },
      pages: [
        {
          ...guide,
          sections: [{ blocks: [{ table: { rows: "shop.customer", open } }] }],
        },
      ],
    });
  const open = { app: "purchasing", name: "customer" };
  expect(withOpen(open).pages[0]?.sections[0]?.blocks[0]?.table?.open).toEqual(
    open,
  );
  for (const refused of [
    { app: "purchasing" },
    { name: "customer" },
    { ...open, path: "//evil.example.com" },
  ])
    expect(() => withOpen(refused)).toThrow("rebuild the api image");
});
it("keeps what a row's action fields start from, and only columns by name", () => {
  const withFill = (fill: unknown) =>
    load({
      ...empty,
      shell: {
        ...empty.shell,
        groups: [{ name: "Metrics Book", book: true, pages: ["guides/start"] }],
      },
      pages: [
        {
          ...guide,
          sections: [{ blocks: [{ table: { rows: "shop.order", fill } }] }],
        },
      ],
    });
  const fill = { approve_order: { comment: "shop.note" } };
  expect(withFill(fill).pages[0]?.sections[0]?.blocks[0]?.table?.fill).toEqual(
    fill,
  );
  for (const refused of [
    "shop.note",
    { approve_order: "shop.note" },
    { approve_order: { comment: ["shop.note"] } },
    { approve_order: { comment: "" } },
  ])
    expect(() => withFill(refused)).toThrow("rebuild the api image");
});
it("keeps an app's entries out of the shell's pages, and their places beside", () => {
  const root = mkdtempSync(join(tmpdir(), "mb_apps_shell_"));
  const load = (pages: unknown[]) => {
    writeFileSync(
      join(root, "catalog/pages.json"),
      JSON.stringify({
        ...empty,
        shell: { ...empty.shell, groups: [{ name: "Supply", pages }] },
        apps: [app],
      }),
    );
    return loadPageCatalog(root);
  };
  try {
    mkdirSync(join(root, "catalog"));
    const placed = [
      "stock",
      { app: "purchasing" },
      { app: "goals" },
      { app: "purchasing", screen: "orders" },
      { page: "orders" },
    ];
    const loaded = load(placed);
    expect(loaded.shell.groups).toEqual([
      {
        name: "Supply",
        pages: ["stock", { app: "goals" }, { page: "orders" }],
      },
    ]);
    expect(loaded.placed_apps).toEqual([placed]);
    expect(load(["stock", { app: "goals" }])).not.toHaveProperty("placed_apps");
    // A tab asks again when an app, its origin or its place changes.
    const moved = {
      ...loaded,
      apps: [{ ...app, origin: "https://purchasing.staging.example.com" }],
    };
    expect(
      new Set([
        catalogDigest(loaded),
        catalogDigest(load(placed.toReversed())),
        catalogDigest(moved as unknown as PageCatalog),
      ]).size,
    ).toBe(3);
    for (const refused of [
      { app: "receiving" },
      { app: "purchasing", screen: "suppliers" },
      { app: "purchasing", screen: "hasOwnProperty" },
    ])
      expect(() => load([refused])).toThrow("rebuild the api image");
    expect(() => load([{ app: "goals", screen: "orders" }])).toThrow(
      "rebuild the api image",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
it("takes a custom block's settings as pairs of plain values, never as a map", () => {
  const root = mkdtempSync(join(tmpdir(), "mb_settings_catalog_"));
  const load = (settings: unknown) => {
    const custom = { script: "split", datasets: ["sales"], settings };
    const page = {
      path: "overview",
      title: "Overview",
      parent: null,
      subpages: [],
      tab: "Overview",
      subtitle: "",
      kind: "dashboard",
      layout_definition: STANDARD_LAYOUT,
      audience: "everyone",
      parameter: null,
      dimension: null,
      filters: [],
      exports: [],
      csv: true,
      sections: [{ blocks: [{ custom }] }],
    };
    writeFileSync(
      join(root, "catalog/pages.json"),
      JSON.stringify({ ...empty, pages: [page] }),
    );
    return loadPageCatalog(root).pages[0]?.sections[0]?.blocks[0]?.custom;
  };
  try {
    mkdirSync(join(root, "catalog"));
    const settings = [
      { name: "dataset", value: "payroll" },
      { name: "floors", value: [30, true, "x"] },
    ];
    expect(load(settings)?.settings).toEqual(settings);
    for (const refused of [
      { dataset: "payroll" },
      [{ name: "rows", value: { dataset: "payroll" } }],
      [{ name: "rows", value: "x", dataset: "payroll" }],
      [{ name: "__proto__", value: "x" }],
    ])
      expect(() => load(refused)).toThrow("rebuild the api image");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
it("reads the built snapshot and leaves it unchanged after the file changes", () => {
  const root = mkdtempSync(join(tmpdir(), "mb_catalog_"));
  try {
    mkdirSync(join(root, "catalog"));
    writeFileSync(join(root, "catalog/pages.json"), JSON.stringify(empty));
    const loaded = loadPageCatalog(root);
    writeFileSync(join(root, "catalog/pages.json"), "{}");
    expect(loaded).toEqual(empty);
    expect(() => loadPageCatalog(root)).toThrow("rebuild the api image");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
it.each([
  undefined,
  "{",
  {},
  { ...empty, pages: [{ path: "../escape" }] },
  { ...empty, alert_rules: [{ name: "up", metric: "unresolved" }] },
  { ...empty, connections: [{ name: "crm", token: "forbidden" }] },
])("refuses a missing or malformed snapshot: %j", (value) => {
  const root = mkdtempSync(join(tmpdir(), "mb_catalog_"));
  try {
    mkdirSync(join(root, "catalog"));
    if (value !== undefined)
      writeFileSync(
        join(root, "catalog/pages.json"),
        typeof value === "string" ? value : JSON.stringify(value),
      );
    expect(() => loadPageCatalog(root)).toThrow("rebuild the api image");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("shares the record resource shape while keeping read and write roles explicit", () => {
  const type = {
    name: "order_note",
    entity: "orders.number",
    edit: "own",
  } as const;
  expect(recordTypeResource(type)).toEqual({
    kind: "record_type",
    id: "order_note",
    attr: { entity: type.entity, edit: "own", writers: [] },
  });
  expect(recordTypeResource(type, ["viewer", "admin"])).toMatchObject({
    attr: { writers: ["admin", "viewer"] },
  });
  expect(recordTypeResource(undefined)).toEqual({
    kind: "record_type",
    id: "(unknown)",
    attr: { entity: null, edit: null, writers: [] },
  });
});

it.each([
  {
    kind: "table",
    dataset: "sales",
    columns: [
      { metric: "revenue", dataset: "sales" },
      { metric: "orders", dataset: "sales" },
    ],
    valid: true,
  },
  {
    kind: "table",
    dataset: undefined,
    columns: [
      { metric: "revenue", dataset: "sales" },
      { metric: "orders", dataset: "sales" },
    ],
    valid: true,
  },
  {
    kind: "table",
    dataset: undefined,
    columns: [
      { metric: "revenue", dataset: "sales" },
      { metric: "cost", dataset: "profit" },
    ],
    valid: false,
  },
  {
    kind: "table",
    dataset: "profit",
    columns: [{ metric: "revenue", dataset: "sales" }],
    valid: true,
  },
  {
    kind: "table",
    dataset: "sales",
    columns: [
      { metric: "amount", dataset: "sales" },
      { metric: "amount", dataset: "profit" },
    ],
    valid: false,
  },
  {
    kind: "trend",
    dataset: undefined,
    columns: [
      { metric: "revenue", dataset: "sales" },
      { metric: "cost", dataset: "profit" },
    ],
    valid: true,
  },
])(
  "asks a table of several datasets to name its main one, and no other block: %j",
  ({ kind, dataset, columns, valid }) => {
    const root = mkdtempSync(join(tmpdir(), "mb_catalog_"));
    try {
      mkdirSync(join(root, "catalog"));
      const block =
        kind === "table"
          ? { table: { rows: "orders.order", dataset, columns } }
          : { trend: { metrics: columns } };
      writeFileSync(
        join(root, "catalog/pages.json"),
        JSON.stringify({
          ...empty,
          pages: [
            {
              path: "orders",
              title: "Orders",
              subtitle: "",
              parent: null,
              subpages: [],
              tab: "Orders",
              kind: "dashboard",
              layout_definition: STANDARD_LAYOUT,
              audience: "everyone",
              parameter: null,
              dimension: null,
              filters: [],
              exports: ["markdown"],
              csv: true,
              sections: [{ blocks: [block] }],
            },
          ],
        }),
      );
      if (valid) expect(loadPageCatalog(root).pages).toHaveLength(1);
      else expect(() => loadPageCatalog(root)).toThrow("rebuild the api image");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("accepts the additive Goals app entry without treating it as a page resource", () => {
  const root = mkdtempSync(join(tmpdir(), "mb_app_shell_"));
  try {
    mkdirSync(join(root, "catalog"));
    const shell = {
      ...empty.shell,
      groups: [
        { name: "Overview", pages: ["management/overview", { app: "goals" }] },
      ],
    };
    writeFileSync(
      join(root, "catalog/pages.json"),
      JSON.stringify({ ...empty, shell }),
    );
    expect(loadPageCatalog(root).shell).toEqual(shell);
    for (const entry of [
      { app: "unknown" },
      { app: "goals", page: "management/overview" },
    ]) {
      writeFileSync(
        join(root, "catalog/pages.json"),
        JSON.stringify({
          ...empty,
          shell: { ...shell, groups: [{ name: "Overview", pages: [entry] }] },
        }),
      );
      expect(() => loadPageCatalog(root)).toThrow("rebuild the api image");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("offers split_by only on period types and keeps narrow_by out of periods", () => {
  const base = {
    name: "budget",
    fields: [],
    edit: "owner",
    owners_from: ["budget"],
  };
  const metrics = [{ metric: "net_sales", dataset: "orders" }];
  expect(
    recordType.safeParse({
      ...base,
      attach: { metrics, date: "period" },
      split_by: { net_sales: ["country"] },
    }).success,
  ).toBe(true);
  for (const date of ["point", "range"])
    expect(
      recordType.safeParse({
        ...base,
        attach: { metrics, date, narrow_by: [] },
        split_by: { net_sales: ["country"] },
      }).success,
    ).toBe(false);
  expect(
    recordType.safeParse({
      ...base,
      attach: { metrics, date: "period", narrow_by: [] },
    }).success,
  ).toBe(false);
  expect(
    recordType.safeParse({
      ...base,
      entity: "orders",
      key: "order_id",
      split_by: {},
    }).success,
  ).toBe(false);
});

it("reserves the generated personal and team alert names for the API", () => {
  for (const prefix of ["personal", "team"]) {
    expect(
      sharedAlertName.safeParse(`${prefix}_${"a".repeat(32)}`).success,
    ).toBe(false);
  }
  expect(sharedAlertName.safeParse("team_sales").success).toBe(true);
});

const familyPage = (
  path: string,
  family: { parent?: string; subpages?: string[]; parameter?: string } = {},
) => ({
  path,
  title: path,
  subtitle: "",
  parent: family.parent ?? null,
  subpages: family.subpages ?? [],
  tab: path,
  kind: "dashboard",
  layout_definition: STANDARD_LAYOUT,
  audience: "everyone",
  parameter: family.parameter ?? null,
  dimension: family.parameter === undefined ? null : "customers.customer",
  filters: [],
  exports: [],
  csv: true,
  sections: [],
});
const profit = "management/profit";
const byMarket = `${profit}/by-market`;
const bridge = `${profit}/margin-bridge`;
const customer = "sales/[customer]";
const usage = `${customer}/usage`;

/** Writes a catalog of these pages and loads it the way the api starts. */
function loadPages(pages: unknown[], shellPages: unknown[] = [profit]) {
  const root = mkdtempSync(join(tmpdir(), "mb_catalog_"));
  try {
    mkdirSync(join(root, "catalog"));
    writeFileSync(
      join(root, "catalog/pages.json"),
      JSON.stringify({
        ...empty,
        shell: {
          ...empty.shell,
          groups: [{ name: "Management", pages: shellPages }],
        },
        pages,
      }),
    );
    return loadPageCatalog(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const guide = {
  path: "guides/start",
  title: "Start",
  parent: null,
  subpages: [],
  tab: "Start",
  subtitle: "The one sum.",
  kind: "guide",
  layout_definition: STANDARD_LAYOUT,
  parameter: null,
  dimension: null,
  filters: [],
  exports: ["markdown"],
  csv: false,
  audience: "everyone",
  sections: [
    {
      blocks: [
        { bridge: { metric: { metric: "profit", dataset: "shop" } } },
        {
          drivers: {
            metric: { metric: "sales", dataset: "shop" },
            width: "half",
          },
        },
      ],
    },
  ],
};
function load(value: unknown) {
  const root = mkdtempSync(join(tmpdir(), "mb_catalog_"));
  try {
    mkdirSync(join(root, "catalog"));
    writeFileSync(join(root, "catalog/pages.json"), JSON.stringify(value));
    return loadPageCatalog(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

it("loads a parent with its sub pages in tab order", () => {
  const catalog = loadPages([
    familyPage(profit, { subpages: [byMarket, bridge] }),
    familyPage(byMarket, { parent: profit }),
    familyPage(bridge, { parent: profit }),
  ]);
  expect(catalog.pages[0]?.subpages).toEqual([byMarket, bridge]);
});

it("keeps a page's layout by name, and refuses what is no name", () => {
  expect(
    loadPages([{ ...familyPage(profit), layout: "fill" }]).pages[0]?.layout,
  ).toBe("fill");
  expect(loadPages([familyPage(profit)]).pages[0]).not.toHaveProperty("layout");
  expect(() =>
    loadPages([{ ...familyPage(profit), layout: "Not a name" }]),
  ).toThrow();
});

it("keeps an entity page's header, and refuses one on any other page or of seven facts", () => {
  const header = {
    dataset: "sales",
    status: "customers.stage",
    facts: [
      { dimension: "customers.country", label: "Country" },
      { metric: "net_sales", dataset: "sales" },
    ],
  };
  const load = (change: object, family: object = { parameter: "customer" }) =>
    loadPages([
      { ...familyPage(customer, family), header: { ...header, ...change } },
    ]).pages[0]?.header;
  expect(load({})).toEqual(header);
  const facts = [
    { metric: "net_sales", dataset: "sales", follows_period: false },
  ];
  expect(load({ facts })?.facts).toEqual(facts);
  expect(() => load({}, {})).toThrow();
  // Its fields go into a query, so only a field's name is one.
  expect(() => load({ status: "customers.stage } }" })).toThrow();
  expect(() =>
    load({ facts: Array.from({ length: 7 }, () => header.facts[0]) }),
  ).toThrow();
  expect(() => load({ facts: [{ dimension: "customers.country" }] })).toThrow();
});

it("loads an entity page whose sub pages take its parameter", () => {
  const catalog = loadPages(
    [
      familyPage(profit),
      familyPage(customer, { parameter: "customer", subpages: [usage] }),
      familyPage(usage, { parent: customer, parameter: "customer" }),
    ],
    [profit],
  );
  expect(catalog.pages[1]?.subpages).toEqual([usage]);
  expect(catalog.pages[2]?.parameter).toBe("customer");
});

it.each([
  {
    case: "a listed sub page that is not a page",
    pages: [familyPage(profit, { subpages: [byMarket] })],
  },
  {
    case: "a listed sub page naming another parent",
    pages: [
      familyPage(profit, { subpages: [byMarket] }),
      familyPage("management/cash"),
      familyPage(byMarket, { parent: "management/cash" }),
    ],
  },
  {
    case: "a listed sub page with no parent",
    pages: [familyPage(profit, { subpages: [byMarket] }), familyPage(byMarket)],
  },
  {
    case: "a sub page its parent does not list",
    pages: [familyPage(profit), familyPage(byMarket, { parent: profit })],
  },
  {
    case: "a sub page whose parent is not a page",
    pages: [familyPage(byMarket, { parent: profit })],
  },
  {
    case: "a sub page with sub pages",
    pages: [
      familyPage(profit, { subpages: [byMarket] }),
      familyPage(byMarket, { parent: profit, subpages: [`${byMarket}/eu`] }),
      familyPage(`${byMarket}/eu`, { parent: byMarket }),
    ],
  },
  {
    case: "an entity sub page",
    pages: [
      familyPage(profit, { subpages: [`${profit}/[customer]`] }),
      familyPage(`${profit}/[customer]`, {
        parent: profit,
        parameter: "customer",
      }),
    ],
  },
  {
    case: "an entity tab whose entity page is missing",
    pages: [familyPage(usage)],
  },
  {
    case: "an entity page's sub page without its parameter",
    pages: [
      familyPage(customer, { parameter: "customer", subpages: [usage] }),
      familyPage(usage, { parent: customer }),
    ],
  },
  {
    case: "an entity page's sub page with another parameter",
    pages: [
      familyPage(customer, { parameter: "customer", subpages: [usage] }),
      familyPage(usage, { parent: customer, parameter: "partner" }),
    ],
  },
  {
    case: "an entity page's sub page on another dimension",
    pages: [
      familyPage(customer, { parameter: "customer", subpages: [usage] }),
      {
        ...familyPage(usage, { parent: customer, parameter: "customer" }),
        dimension: "partners.customer",
      },
    ],
  },
  {
    case: "a sub page listed twice",
    pages: [
      familyPage(profit, { subpages: [byMarket, byMarket] }),
      familyPage(byMarket, { parent: profit }),
    ],
  },
])("refuses a catalog with $case", ({ pages }) => {
  expect(() => loadPages(pages)).toThrow("rebuild the api image");
});

it.each([
  { case: "by path", entry: byMarket },
  {
    case: "with a badge",
    entry: {
      page: byMarket,
      badge: { metric: "net_sales", dataset: "orders" },
    },
  },
])("refuses a shell group that lists a sub page $case", ({ entry }) => {
  const pages = [
    familyPage(profit, { subpages: [byMarket] }),
    familyPage(byMarket, { parent: profit }),
  ];
  expect(() => loadPages(pages, [profit])).not.toThrow();
  expect(() => loadPages(pages, [profit, entry])).toThrow(
    "rebuild the api image",
  );
});

it("decides a sub page on its parent's shell group and on its parent", () => {
  const catalog = loadPages([
    familyPage(profit, { subpages: [byMarket] }),
    familyPage(byMarket, { parent: profit }),
  ]);
  const [parent, sub] = catalog.pages;
  if (parent === undefined || sub === undefined) throw new Error("no pages");
  expect(pageResourceOf(catalog)(sub).attr).toEqual({
    path: byMarket,
    group: "Management",
    audience: "everyone",
  });
  expect(pageResourcesOf(catalog)(sub).map(({ id }) => id)).toEqual([
    `page:${byMarket}`,
    `page:${profit}`,
  ]);
  expect(pageResourcesOf(catalog)(parent).map(({ id }) => id)).toEqual([
    `page:${profit}`,
  ]);
});

it("carries the Metrics Book group, reading minutes and the bridge and drivers blocks", () => {
  const loaded = load({
    ...empty,
    shell: {
      ...empty.shell,
      groups: [{ name: "Metrics Book", book: true, pages: ["guides/start"] }],
    },
    pages: [{ ...guide, reading_minutes: 7.5 }],
    areas: [
      { name: "sales", label: "Sales", question: "More?", reading_minutes: 2 },
    ],
  });
  expect(loaded.shell.groups[0]?.book).toBe(true);
  expect(loaded.pages[0]?.reading_minutes).toBe(7.5);
  expect(loaded.areas?.[0]?.reading_minutes).toBe(2);
  expect(loaded.pages[0]?.sections[0]?.blocks[0]?.bridge?.metric).toEqual({
    metric: "profit",
    dataset: "shop",
  });
  // A catalog without any of them still parses.
  expect(load({ ...empty, pages: [guide] }).pages[0]?.reading_minutes).toBe(
    undefined,
  );
});
it("loads a table column's printed heading, the page it opens and a statement's facts, and refuses a heading `mb check` would", () => {
  const withColumns = (columns: unknown[]) =>
    load({
      ...empty,
      shell: {
        ...empty.shell,
        groups: [{ name: "Metrics Book", book: true, pages: ["guides/start"] }],
      },
      pages: [
        {
          ...guide,
          sections: [
            {
              blocks: [
                {
                  statement: {
                    label: "shop.customer",
                    dataset: "shop",
                    facts: ["shop.country"],
                  },
                },
                { table: { rows: "shop.customer", columns } },
              ],
            },
          ],
        },
      ],
    });
  const loaded = withColumns([
    { metric: "sales", dataset: "shop", label: "Net sales" },
    { dimension: "country", label: "Country" },
    // A column that opens the page of what it names, by its key or its own value.
    { dimension: "partner_name", link: "partners/[partner]", key: "partner" },
    { dimension: "partner", link: "partners/[partner]" },
  ]);
  const blocks = loaded.pages[0]?.sections[0]?.blocks;
  expect(blocks?.[1]?.table?.columns).toEqual([
    { metric: "sales", dataset: "shop", label: "Net sales" },
    { dimension: "country", label: "Country" },
    { dimension: "partner_name", link: "partners/[partner]", key: "partner" },
    { dimension: "partner", link: "partners/[partner]" },
  ]);
  expect(blocks?.[0]?.statement?.facts).toEqual(["shop.country"]);
  expect(() =>
    withColumns([
      { dimension: "country", label: `${"x".repeat(59)}\u{1F600}` },
    ]),
  ).not.toThrow();
  for (const label of ["", "   ", "\ufeff", "a\u202eb", "x".repeat(61)]) {
    expect(() =>
      withColumns([{ metric: "sales", dataset: "shop", label }]),
    ).toThrow("rebuild the api image");
    expect(() => withColumns([{ dimension: "country", label }])).toThrow(
      "rebuild the api image",
    );
  }
});
it("refuses two Metrics Book groups and negative reading minutes", () => {
  const groups = ["One", "Two"].map((name) => ({
    name,
    book: true,
    pages: [],
  }));
  expect(() => load({ ...empty, shell: { ...empty.shell, groups } })).toThrow(
    "rebuild the api image",
  );
  expect(() =>
    load({ ...empty, pages: [{ ...guide, reading_minutes: -1 }] }),
  ).toThrow("rebuild the api image");
});

it("accepts an icon on a shell entry and refuses an empty one", () => {
  const pages = [familyPage(profit)];
  expect(() =>
    loadPages(pages, [{ page: profit, icon: "coins" }]),
  ).not.toThrow();
  expect(() => loadPages(pages, [{ page: profit, icon: "" }])).toThrow(
    "rebuild the api image",
  );
});

it("keeps the folder of a shell entry, and decides its page on the group as before", () => {
  const folder = { name: "Profit", icon: "coins" };
  const entries = [
    { page: profit, folder },
    { app: "goals", folder: { name: "Profit" } },
  ];
  const loaded = loadPages([familyPage(profit)], entries);
  expect(loaded.shell.groups[0]?.pages).toEqual(entries);
  const [page] = loaded.pages;
  if (page === undefined) throw new Error("No page");
  expect(pageResourceOf(loaded)(page).attr).toMatchObject({
    group: "Management",
  });
  expect(() =>
    loadPages([familyPage(profit)], [{ page: profit, folder: { name: "" } }]),
  ).toThrow();
});

it("refuses a guide job's anchor outside what the compiler makes", () => {
  const shellGuides = (anchor: string) =>
    load({
      ...empty,
      shell: {
        ...empty.shell,
        guides: [
          {
            key: "follow",
            title: "Keep track",
            pages: [
              {
                path: "help/alerts",
                core: true,
                feature: null,
                jobs: [{ title: "Set an alert", line: "Follow.", anchor }],
              },
            ],
          },
        ],
      },
    });
  expect(
    shellGuides("follow-a-metric").shell.guides?.[0]?.pages[0]?.jobs,
  ).toEqual([
    { title: "Set an alert", line: "Follow.", anchor: "follow-a-metric" },
  ]);
  for (const bad of ["Follow", "a b", "a--b", "-a", 'a"onclick', "a#b", "a/b"])
    expect(() => shellGuides(bad)).toThrow("rebuild the api image");
});

// mb check allows what page.schema.json names, and mb build passes it on: a key
// this schema lacks would stop the api from starting. The file is what the pages
// that use every documented key compile to (apps/cli/tests/pages/test_every_key.py).
it("loads every key a page file may write, and keeps each", () => {
  const pages = JSON.parse(
    readFileSync(
      new URL("../../test/every-page-key.json", import.meta.url),
      "utf8",
    ),
  ) as { path: string }[];
  expect(pages.map(({ path }) => path)).toContain("every_key/tables");
  expect(load({ ...empty, pages }).pages).toMatchObject(pages);
});

it("loads a figure limited by where on tiles, trends and table columns, and refuses one a reader could take for the whole metric", () => {
  const withBlock = (block: object) =>
    load({
      ...empty,
      shell: {
        ...empty.shell,
        groups: [{ name: "Metrics Book", book: true, pages: ["guides/start"] }],
      },
      pages: [{ ...guide, sections: [{ blocks: [block] }] }],
    });
  const where = [
    { field: "orders.channel", label: "Channel", values: ["web", "app"] },
    { field: "orders.is_gift", label: "Gift", values: [true] },
  ];
  const figure = { metric: "sales", dataset: "shop", label: "Web", where };
  const table = (column: object) => ({
    table: { rows: "shop.customer", columns: [column] },
  });
  const balance = { dataset: "stock", metric: "units" };
  const term = { dataset: "shop", metric: "sales", where };
  const waterfall = (step: object) => ({
    waterfall: { count: balance, steps: [step] },
  });
  for (const block of [
    waterfall({ label: "Retail", terms: [term] }),
    { kpi_tiles: { metrics: [figure] } },
    { trend: { metrics: [figure] } },
    table(figure),
  ])
    expect(withBlock(block).pages[0]?.sections[0]?.blocks).toEqual([block]);
  const unlabelled = { metric: "sales", dataset: "shop", where };
  const limitedTo = (values: unknown[], field = "orders.channel") => ({
    ...figure,
    where: [{ field, label: "Channel", values }],
  });
  for (const block of [
    {
      waterfall: {
        count: balance,
        datasets: ["extra"],
        steps: [{ terms: [balance] }],
      },
    },
    waterfall({ label: "Retail", terms: [term, { ...balance, metric: " " }] }),
    waterfall({ terms: [term] }),
    waterfall({ label: "Retail", terms: [{ ...term, where: [] }] }),
    waterfall({
      label: "Retail",
      terms: [limitedTo(["web"], "channel) | x(")],
    }),
    { kpi_tiles: { metrics: [unlabelled] } },
    { trend: { metrics: [unlabelled] } },
    table(unlabelled),
    // A block that does not read the filter would show the whole metric.
    { pivot: { rows: "a.b", columns: "c.d", metrics: [figure] } },
    { map: { metrics: [figure] } },
    { kpi_tiles: { metrics: [{ ...figure, where: [] }] } },
    { kpi_tiles: { metrics: [limitedTo([])] } },
    { kpi_tiles: { metrics: [limitedTo(["web", "web"])] } },
    { kpi_tiles: { metrics: [limitedTo(["a\u0000"])] } },
    { kpi_tiles: { metrics: [limitedTo(["web"], "channel) | x(")] } },
    { kpi_tiles: { metrics: [{ ...figure, where: "channel == 'web'" }] } },
  ])
    expect(() => withBlock(block), JSON.stringify(block)).toThrow(
      "rebuild the api image",
    );
});

it("passes a map's places to the browser and refuses what mb check refuses", () => {
  const withPlaces = (places: unknown) =>
    load({
      ...empty,
      shell: {
        ...empty.shell,
        groups: [{ name: "Metrics Book", book: true, pages: ["guides/start"] }],
      },
      pages: [{ ...guide, sections: [{ blocks: [{ map: { places } }] }] }],
    });
  const bounds = { west: -9.25, south: 38.68, east: -9.08, north: 38.8 };
  const lisbon = { name: "Lisbon", bounds };
  expect(withPlaces([lisbon]).pages[0]?.sections[0]?.blocks).toEqual([
    { map: { places: [lisbon] } },
  ]);
  for (const places of [
    [],
    [lisbon, lisbon],
    [{ ...lisbon, name: "a\u0007" }],
    [{ ...lisbon, name: "a".repeat(61) }],
    [{ ...lisbon, zoom: 12 }],
    [{ ...lisbon, bounds: { ...bounds, west: -9 } }],
    [{ ...lisbon, bounds: { ...bounds, north: 86 } }],
  ])
    expect(() => withPlaces(places), JSON.stringify(places)).toThrow(
      "rebuild the api image",
    );
});

it.each([
  [{ above: 50, at_most: 100 }, true],
  [{ below: 100, at_least: 50 }, true],
  [{ above: 50 }, true],
  [{ above: 50, at_most: 50 }, false],
  [{ above: 50, at_most: 49.99 }, false],
  [{ below: 50, at_least: 50 }, false],
  [{ below: 50, at_least: 60 }, false],
  [{ at_most: 100 }, false],
  [{ at_least: 5 }, false],
  [{ below: 5, at_most: 100 }, false],
  [{ above: 5, at_least: 1 }, false],
  [{ above: 50, below: 100 }, false],
  [{ above: 50, at_most: "100" }, false],
])("reads the alert condition %j as valid: %s", (when, valid) => {
  expect(alertCondition.safeParse(when).success).toBe(valid);
});

it("names at_most when a range is written with above and below", () => {
  const result = alertCondition.safeParse({ above: 50, below: 100 });
  expect(result.success).toBe(false);
  expect(result.error?.issues[0]?.message).toContain("at_most");
});

it("does not offer outside: expected in a personal alert's refusal", () => {
  const issue = { input: { outside: "expected" } };
  expect(personalAlertConditionError(issue)).not.toContain("outside");
  expect(personalAlertConditionError(issue)).toContain("at_most");
  expect(alertConditionError(issue)).toContain("outside: expected");
  expect(personalAlertConditionError({ input: { above: 5, below: 9 } })).toBe(
    alertConditionError({ input: { above: 5, below: 9 } }),
  );
});

it("keeps a page's resolved layout whole, and refuses one that is missing or off the contract", () => {
  const bare: Partial<ReturnType<typeof familyPage>> = familyPage(profit);
  delete bare.layout_definition;
  expect(
    loadPages([
      { ...familyPage(profit), layout: "fill", layout_definition: FILL_LAYOUT },
    ]).pages[0]?.layout_definition,
  ).toEqual(FILL_LAYOUT);
  expect(() => loadPages([bare])).toThrow();
  const { desktop, ...widths } = STANDARD_LAYOUT.widths;
  expect(() =>
    loadPages([
      {
        ...familyPage(profit),
        layout_definition: { name: "standard", widths },
      },
    ]),
  ).toThrow();
  // `top_band` as mb build writes it: a height in rem, or null, never left out.
  const banded = (top_band: unknown) => {
    const body = { ...desktop.body, top_band } as typeof desktop.body;
    const definition = {
      name: "standard",
      widths: { ...widths, desktop: { ...desktop, body } },
    };
    return () =>
      loadPages([{ ...familyPage(profit), layout_definition: definition }]);
  };
  expect(banded("4rem")).not.toThrow();
  expect(banded(null)).not.toThrow();
  for (const wrong of [undefined, 64, "64px"]) expect(banded(wrong)).toThrow();
  const wide = structuredClone(desktop);
  wide.settings.freshness = { size: "huge", class: [] } as never;
  expect(() =>
    loadPages([
      {
        ...familyPage(profit),
        layout_definition: {
          name: "standard",
          widths: { ...widths, desktop: wide },
        },
      },
    ]),
  ).toThrow();
});

it.each([
  {
    name: "its own dataset",
    dataset: "shop",
    of: ["shop", "shop"],
    valid: true,
  },
  {
    name: "another dataset",
    dataset: "shop",
    of: ["shop", "ops"],
    valid: true,
  },
  { name: "no dataset named", dataset: undefined, of: ["shop"], valid: false },
  {
    name: "thirty-one",
    dataset: "shop",
    of: Array.from({ length: 31 }, () => "shop"),
    valid: false,
  },
])(
  "holds the metrics a drawn table lists to at most 30, of any dataset, and its own dataset named: $name",
  ({ dataset, of, valid }) => {
    const root = mkdtempSync(join(tmpdir(), "mb_catalog_"));
    try {
      mkdirSync(join(root, "catalog"));
      writeFileSync(
        join(root, "catalog/pages.json"),
        JSON.stringify({
          ...empty,
          pages: [
            {
              path: "orders",
              title: "Orders",
              subtitle: "",
              parent: null,
              subpages: [],
              tab: "Orders",
              kind: "dashboard",
              layout_definition: STANDARD_LAYOUT,
              audience: "everyone",
              parameter: null,
              dimension: null,
              filters: [],
              exports: ["markdown"],
              csv: true,
              sections: [
                {
                  blocks: [
                    {
                      table: {
                        rows: "shop.order",
                        dataset,
                        draw: "comparison",
                        columns: [{ dimension: "shop.order" }],
                        metrics: of.map((from, index) => ({
                          dataset: from,
                          metric: `m${String(index)}`,
                        })),
                      },
                    },
                  ],
                },
              ],
            },
          ],
        }),
      );
      if (valid) expect(loadPageCatalog(root).pages).toHaveLength(1);
      else expect(() => loadPageCatalog(root)).toThrow("rebuild the api image");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("takes an action on an app only as the app's file has its permission", () => {
  const root = mkdtempSync(join(tmpdir(), "mb_app_actions_catalog_"));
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
  const approve = {
    name: "approve_order",
    label: "Approve order",
    fields: [],
    roles: [],
    target,
  };
  const declared = {
    ...app,
    permissions: {
      ...app.permissions,
      edit_orders: { label: "Edit orders", roles: ["buyer"], writes: true },
    },
    operations: {
      approve_order: {
        path: "/operations/approve_order",
        object: "purchase_order",
        permission: "edit_orders",
      },
    },
  };
  const load = (action: object, of: object = declared) => {
    writeFileSync(
      join(root, "catalog/pages.json"),
      JSON.stringify({ ...empty, apps: [of], actions: [action] }),
    );
    return loadPageCatalog(root);
  };
  try {
    mkdirSync(join(root, "catalog"));
    expect(load(approve).actions).toEqual([approve]);
    // What a reader is given says nothing of who holds it or what is signed.
    expect(offeredAction.strip().parse(approve).target).toEqual({
      app: "purchasing",
      operation: "approve_order",
      object: "purchase_order",
      permission: "edit_orders",
    });
    for (const refused of [
      { ...approve, roles: ["viewer"] },
      { ...approve, roles: "everyone", policy: "own" },
      { ...approve, entity: "orders.order_id" },
      { ...approve, does: "read" },
      { ...approve, starts_from: "nothing" },
      ...[
        { app: "payroll" },
        { operation: "pay" },
        { permission: "see_orders" },
        { roles: ["buyer", "viewer"] },
        { object: "invoice" },
        { sensitive: true },
        { policy: "own_desk" },
        { digest: "" },
      ].map((other) => ({ ...approve, target: { ...target, ...other } })),
      {
        ...approve,
        entity: "orders.order_id",
        target: { connection: "crm", operation: "approve_order" },
      },
    ])
      expect(() => load(refused)).toThrow("rebuild the api image");
    // The entity and what it unmasks are the operation's words, and no other's.
    const { approve_order } = declared.operations;
    const keyed = {
      ...declared,
      operations: {
        approve_order: {
          ...approve_order,
          entity: "orders.order_id",
          unmask: ["pii"],
        },
      },
    };
    const row = {
      ...approve,
      entity: "orders.order_id",
      target: { ...target, unmask: ["pii"] },
    };
    expect(load(row, keyed).actions).toEqual([row]);
    expect(offeredAction.strip().parse(row).target).not.toHaveProperty(
      "unmask",
    );
    for (const refused of [
      approve,
      { ...row, entity: "orders.reference" },
      { ...row, entity: undefined },
      { ...row, target },
      { ...row, target: { ...target, unmask: ["pii", "pay"] } },
      { ...row, policy: "own", decide_on: { row: ["orders.amount"] } },
    ])
      expect(() => load(refused, keyed)).toThrow("rebuild the api image");
    // Nor may the action leave out the policy that narrows its permission.
    const { edit_orders } = declared.permissions;
    const narrowed = {
      ...declared,
      permissions: {
        ...declared.permissions,
        edit_orders: { ...edit_orders, policy: "own_desk" },
      },
    };
    expect(() => load(approve, narrowed)).toThrow("rebuild the api image");
    const told = { ...approve, target: { ...target, policy: "own_desk" } };
    expect(load(told, narrowed).actions).toEqual([told]);
    // A permission that does not say it writes opens no operation.
    const quiet = { label: "Edit orders", roles: ["buyer"] };
    expect(() =>
      load(approve, {
        ...declared,
        permissions: { ...declared.permissions, edit_orders: quiet },
      }),
    ).toThrow("rebuild the api image");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("takes a project's layout with columns, buttons of its own and classes, and what a page says of them", () => {
  const layout = structuredClone(STANDARD_LAYOUT);
  layout.name = "side";
  for (const [width, arrangement] of Object.entries(layout.widths)) {
    arrangement.body.columns = [
      { name: "main", span: 4, sticky: false, class: [] },
      { name: "summary", span: 2, sticky: true, class: ["summary-panel"] },
    ];
    arrangement.body.stack = width === "desktop" ? [] : ["summary", "main"];
    arrangement.body.tiles = { per_row: 3 };
    arrangement.settings.filters.class = ["quiet"];
    arrangement.top[1]?.end.push(
      "actions.save",
      "actions.usage",
      "actions.alert",
      "actions.export",
      "actions.space",
    );
  }
  const page = {
    ...familyPage(profit),
    layout: "side",
    layout_definition: layout,
    class: ["wide"],
    sections: [
      {
        in: "summary",
        class: ["summary-panel"],
        tiles: { per_row: 2 },
        blocks: [
          { prose: { text: "One", width: "two_thirds", class: ["quiet"] } },
        ],
      },
    ],
  };
  const [loaded] = loadPages([page]).pages;
  expect(loaded).toMatchObject({
    layout: "side",
    layout_definition: layout,
    class: ["wide"],
    sections: page.sections,
  });
  // What mb check holds, the api holds too: a class is a name, on the page or
  // on a block, and a row of tiles holds two to six.
  for (const refused of [
    { ...page, class: ['"><script'] },
    { ...page, sections: [{ tiles: { per_row: 7 }, blocks: [] }] },
    {
      ...page,
      sections: [
        { blocks: [{ prose: { text: "One", class: ["Not a name"] } }] },
      ],
    },
  ])
    expect(() => loadPages([refused])).toThrow("rebuild the api image");
});
