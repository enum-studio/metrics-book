import { z } from "zod";
import { randomUUID } from "node:crypto";
import { datasetAttributes } from "../../test/project-catalog.js";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import pg from "pg";
import { startCerbosPolicy } from "../../test/cerbos-policy.js";
import { afterAll, expect, it, vi } from "vitest";
import {
  BASE,
  body,
  build,
  from,
  migrator,
  pool,
  signIn,
} from "../../test/service-account.js";
import { cerbosUrl, roleUrl } from "../../test/database.js";
import { logger } from "../../test/log-sink.js";
import { createApp } from "../app.js";
import {
  type Authorizer,
  AuthorizerUnavailable,
  createAuthorizer,
} from "../access/authorize.js";
import { apiKeyRuntime } from "../auth/api-keys.js";
import {
  action as actionSchema,
  loadPageCatalog,
  recordType,
  type PageCatalog,
} from "../access/page-catalog.js";
import { createAuditLog } from "../audit/audit-log.js";
import { deployRecordTypes } from "../db/migrate.js";
import { createRecordStore } from "../services/record-store.js";
import { createRecordService } from "../services/records.js";
import { seedCatalog } from "../../test/catalog-fixture.js";
import { createCatalogService, type ReadPool } from "../services/catalog.js";
import { createPageService } from "../services/pages.js";
import { createBookService } from "../services/book.js";
import { visibleLabelled } from "../services/labels.js";
import type { Principal } from "../access/principal.js";
import { anonymousPrincipal } from "../access/anonymous.js";
import type { DatasetCatalog } from "../services/query.js";
import { STANDARD_LAYOUT } from "../../test/page-layouts.js";

const metric = { metric: "net_sales", dataset: "orders" };
const page = (
  path: string,
  title: string,
  audience: "everyone" | string[],
  entity?: { parameter: string; dimension: string },
): PageCatalog["pages"][number] => ({
  path,
  title,
  subtitle: "",
  parent: null,
  subpages: [],
  tab: title,
  kind: "dashboard",
  layout_definition: STANDARD_LAYOUT,
  parameter: entity?.parameter ?? null,
  dimension: entity?.dimension ?? null,
  filters: ["period"],
  exports: ["present", "pdf"],
  csv: true,
  audience,
  sections: [{ blocks: [{ prose: { text: `Body of ${title}` } }] }],
});
const catalog: PageCatalog = {
  shell: {
    groups: [
      {
        name: "Sales",
        pages: [
          { page: "overview", badge: metric },
          "sales/orders",
          "customers/[customer]",
        ],
      },
      {
        name: "Finance",
        teams: ["finance_viewer", "other_lens"],
        pages: ["finance/margins"],
      },
    ],
    filters: [{ name: "period", kind: "period", default: "last_30_days" }],
    exports: ["present", "pdf"],
    csv: true,
  },
  pages: [
    page("overview", "Overview", "everyone"),
    page("sales/orders", "Orders by day", ["viewer"]),
    page("finance/margins", "Secret margins", ["finance_viewer"]),
    page("customers/vip", "VIP customers", "everyone"),
    page("customers/[customer]", "Customer", ["finance_viewer"], {
      parameter: "customer",
      dimension: "customers.customer",
    }),
  ],
  actions: [],
  record_types: [],
  connections: [],
  alert_rules: [],
};
const TAGS: Record<string, string[]> = {
  orders: ["domain:sales"],
  margins: ["domain:finance"],
};
const datasets: DatasetCatalog = {
  names: () => Object.keys(TAGS),
  attributes: (name) =>
    Promise.resolve(TAGS[name] ? datasetAttributes(TAGS[name]) : null),
};
const hiddenMetric = { metric: "margin", dataset: "margins" };
const mixed = page("mixed", "Mixed", "everyone");
mixed.sections = [
  {
    blocks: [
      { prose: { text: "Intro" } },
      { chart: { metric } },
      { chart: { metric: hiddenMetric } },
      { table: { metrics: [metric, hiddenMetric] } },
      { table: { columns: ["day", { ...hiddenMetric, bar: true }] } },
    ],
  },
  { title: "Only margins", blocks: [{ chart: { metric: hiddenMetric } }] },
];
const sibling: PageCatalog = {
  ...catalog,
  shell: {
    ...catalog.shell,
    groups: [
      {
        name: "Sales",
        pages: [
          { page: "mixed", badge: hiddenMetric },
          "customers/vip",
          { page: "customers/[customer]", badge: metric },
        ],
      },
    ],
  },
  pages: [
    mixed,
    page("customers/vip", "Hidden VIP", ["admin"]),
    page("customers/[customer]", "Customer", "everyone", {
      parameter: "customer",
      dimension: "customers.customer",
    }),
  ],
};
const auditPool = new pg.Pool({ connectionString: roleUrl("audit_writer") });
const audit = createAuditLog(auditPool, pool);
const real = createAuthorizer(cerbosUrl());
const down: Authorizer = {
  hasAdminPermission: () => Promise.reject(new AuthorizerUnavailable()),
  authorize: () => Promise.reject(new AuthorizerUnavailable()),
};
function application(
  auth: ReturnType<typeof build>["auth"],
  authorizer: Authorizer = real,
  pages: PageCatalog = catalog,
  source: { catalog: DatasetCatalog; pool: ReadPool } = {
    catalog: datasets,
    pool,
  },
) {
  return createApp({
    pool,
    auth,
    logger,
    gitSha: "test",
    pageService: createPageService({
      pages,
      pool,
      authorizer,
      catalog: source.catalog,
      catalogService: createCatalogService({
        commit: "0000000000000000000000000000000000000000",
        ...source,
        authorizer,
        audit,
      }),
      audit,
    }),
    apiKeys: apiKeyRuntime(pool),
    recordService: createRecordService({
      pool,
      store: createRecordStore(pool, authorizer, pages),
      authorizer,
      catalog: datasets,
      recordTypes: pages.record_types,
      audit,
    }),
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
const shellTitles = (shell: Record<string, unknown>) =>
  JSON.stringify(shell.groups);

afterAll(async () => {
  await migrator.query("delete from audit_event where resource_kind = 'page'");
  await auditPool.end();
});

it("answers 401 on both routes without a credential", async () => {
  const app = application(build([]).auth);
  for (const path of ["/shell", "/pages/overview", "/pages/customers/C-1"]) {
    const response = await get(app, path);
    expect(response.status, path).toBe(401);
  }
});

it("answers the answer cache only with a credential, and only a digest and the window", async () => {
  const built = build([]);
  const app = application(built.auth, real, {
    ...catalog,
    shell: { ...catalog.shell, cache: { fresh_seconds: 900 } },
  });
  expect((await get(app, "/cache")).status).toBe(401);
  const viewer = await signIn(built, ["viewer"]);
  const first = await get(app, "/cache", viewer);
  expect(first.status).toBe(200);
  expect(first.headers.get("cache-control")).toBe("no-store");
  const answer = (await first.json()) as Record<string, unknown>;
  expect(Object.keys(answer).sort()).toEqual(["fresh_seconds", "version"]);
  expect(answer.fresh_seconds).toBe(900);
  expect(answer.version).toMatch(/^[0-9a-f]{32}$/);
  // The same reader asks again and gets the same version; another reader,
  // with other roles, gets another.
  expect(await body(await get(app, "/cache", viewer))).toEqual(answer);
  const admin = await body(
    await get(app, "/cache", await signIn(built, ["admin"])),
  );
  expect(admin.version).not.toBe(answer.version);
  // A catalog built before the setting keeps the default window.
  const older = application(built.auth);
  expect((await body(await get(older, "/cache", viewer))).fresh_seconds).toBe(
    300,
  );
});

it("lists only the pages a person may view and drops an emptied group", async () => {
  const built = build([]);
  const app = application(built.auth);
  const viewer = await body(
    await get(app, "/shell", await signIn(built, ["viewer"])),
  );
  expect(viewer.groups).toEqual([
    {
      name: "Sales",
      pages: [
        {
          path: "overview",
          title: "Overview",
          kind: "dashboard",
          subpages: [],
          badge: metric,
          icon: null,
        },
        {
          path: "sales/orders",
          title: "Orders by day",
          kind: "dashboard",
          subpages: [],
          badge: null,
          icon: null,
        },
      ],
    },
  ]);
  for (const hidden of [
    "Secret margins",
    "finance/margins",
    "Finance",
    "other_lens",
  ])
    expect(shellTitles(viewer)).not.toContain(hidden);
  expect(viewer.filters).toEqual(catalog.shell.filters);
  const admin = await body(
    await get(app, "/shell", await signIn(built, ["admin"])),
  );
  expect(JSON.stringify(admin.groups)).toContain("Secret margins");
  const finance = await body(
    await get(app, "/shell", await signIn(built, ["finance_viewer"])),
  );
  expect(
    (finance.groups as { name: string; pages: unknown[] }[]).map(
      (group) => group.name,
    ),
  ).toEqual(["Sales", "Finance"]);
  expect(finance.groups).toMatchObject([
    { name: "Sales" },
    { name: "Finance", teams: ["finance_viewer", "other_lens"] },
  ]);
});

it("names a team by its home's heading, to its members and admins only", async () => {
  const names = async (roles: string[]) => {
    const built = build([]);
    const app = application(built.auth, real);
    return (await body(await get(app, "/shell", await signIn(built, roles))))
      .team_names;
  };
  await migrator.query(
    `insert into team_home (role, heading, updated_by) values
      ('finance_viewer', 'Money team', 'test'), ('other_lens', 'Other lens', 'test'),
      ('viewer', 'Everyone', 'test')`,
  );
  try {
    expect(await names(["admin"])).toEqual({
      finance_viewer: "Money team",
      other_lens: "Other lens",
    });
    expect(await names(["finance_viewer", "viewer"])).toEqual({
      finance_viewer: "Money team",
    });
    expect(await names(["viewer"])).toBeUndefined();
    // Only people have a home, so nobody else learns its heading.
    const service = createPageService({
      pages: catalog,
      pool,
      authorizer: real,
      catalog: datasets,
      catalogService: createCatalogService({
        commit: "0000000000000000000000000000000000000000",
        catalog: datasets,
        pool,
        authorizer: real,
        audit,
      }),
      audit,
    });
    for (const kind of ["service_account", "anonymous"] as const)
      expect(
        await service.getShell({
          kind,
          id: kind,
          roles: ["admin", "finance_viewer"],
          attributes: {},
          via: "api",
          client_id: null,
        }),
      ).not.toHaveProperty("team_names");
  } finally {
    await migrator.query(
      "delete from team_home where role in ('finance_viewer','other_lens','viewer')",
    );
  }
});

it("lists only the key numbers whose dataset the reader may describe, the demo's visitor included", async () => {
  const built = build([]);
  // One sales metric (orders) and one finance metric (margins, restricted).
  const keyed: PageCatalog = {
    ...catalog,
    shell: { ...catalog.shell, home: { metrics: [metric, hiddenMetric] } },
  };
  const app = application(built.auth, real, keyed);
  const keyNumbers = async (roles: string[]) =>
    (await body(await get(app, "/shell", await signIn(built, roles)))).home;
  expect(await keyNumbers(["viewer"])).toEqual({ metrics: [metric] });
  // finance_viewer alone opens its own domain, not the open one.
  expect(await keyNumbers(["finance_viewer"])).toEqual({
    metrics: [hiddenMetric],
  });
  for (const roles of [["viewer", "finance_viewer"], ["admin"]])
    expect(await keyNumbers(roles), roles.join(",")).toEqual({
      metrics: [metric, hiddenMetric],
    });
  // The demo's visitor holds the roles access/anonymous.yml grants, and its
  // schema allows viewer alone, so it sees exactly what viewer sees.
  const anonymousRoles = z
    .object({
      properties: z.object({
        roles: z.object({ items: z.object({ const: z.string() }) }),
      }),
    })
    .parse(
      JSON.parse(
        readFileSync(
          new URL("../access/schemas/anonymous.schema.json", import.meta.url),
          "utf8",
        ),
      ),
    ).properties.roles.items;
  expect(anonymousRoles).toEqual({ const: "viewer" });
  const visitor = await createPageService({
    pages: keyed,
    pool,
    authorizer: real,
    catalog: datasets,
    catalogService: createCatalogService({
      commit: "0000000000000000000000000000000000000000",
      catalog: datasets,
      pool,
      authorizer: real,
      audit,
    }),
    audit,
  }).getShell(anonymousPrincipal({ version: 1, roles: ["viewer"] }, "browser"));
  expect(visitor.home).toEqual({ metrics: [metric] });
  expect(JSON.stringify(visitor)).not.toContain('"dataset":"margins"');
});

it("lists a team's own key numbers only for a team of a group the reader sees, and only numbers they may see", async () => {
  const built = build([]);
  const keyed: PageCatalog = {
    ...catalog,
    shell: {
      ...catalog.shell,
      home: {
        teams: [
          { team: "finance_viewer", metrics: [metric, hiddenMetric] },
          { team: "other_lens", metrics: [metric] },
        ],
      },
    },
  };
  const app = application(built.auth, real, keyed);
  const shellOf = async (roles: string[]) =>
    body(await get(app, "/shell", await signIn(built, roles)));
  const teamNumbers = async (roles: string[]) => {
    const shell = await shellOf(roles);
    expect(shell).not.toHaveProperty("home");
    return shell.home_teams;
  };
  // The Finance group, the one naming these teams, is hidden from a viewer:
  // no list of its teams arrives, not even other_lens's, whose number the
  // viewer may read, and no name of a team or of a metric in those lists.
  const viewer = JSON.stringify(await shellOf(["viewer"]));
  expect(viewer).not.toContain("home_teams");
  for (const name of ["finance_viewer", "other_lens", "margin"])
    expect(viewer).not.toContain(name);
  // finance_viewer alone may not describe orders: other_lens is left empty,
  // and the orders metric is named nowhere in the answer.
  const finance = await shellOf(["finance_viewer"]);
  expect(finance.home_teams).toEqual([
    { team: "finance_viewer", metrics: [hiddenMetric], member: true },
  ]);
  expect(JSON.stringify(finance)).not.toContain('"metric":"net_sales"');
  expect(await teamNumbers(["admin"])).toEqual([
    { team: "finance_viewer", metrics: [metric, hiddenMetric], member: false },
    { team: "other_lens", metrics: [metric], member: false },
  ]);
});

it("answers a hidden page, exact or by value, exactly like a missing one", async () => {
  const built = build([]);
  const app = application(built.auth);
  const viewer = await signIn(built, ["viewer"]);
  const missing = await stable(await get(app, "/pages/no/such", viewer));
  expect(missing.status).toBe(404);
  for (const hidden of [
    "/pages/finance/margins",
    "/pages/customers/C-1042",
    "/pages/customers/C-1042/",
  ]) {
    expect(await stable(await get(app, hidden, viewer)), hidden).toEqual(
      missing,
    );
  }
  expect(missing.body).not.toContain("margins");
  const denied = await migrator.query(
    "select decision from audit_event where resource_kind = 'page' and resource_id = 'page:finance/margins'",
  );
  expect(denied.rows).toEqual([{ decision: "deny" }]);
});

it("serves a page by its path and an entity page by value", async () => {
  const built = build([]);
  const app = application(built.auth);
  const finance = await signIn(built, ["finance_viewer"]);
  const exact = await body(await get(app, "/pages/finance/margins", finance));
  expect(exact).toMatchObject({
    path: "finance/margins",
    title: "Secret margins",
    parameter: null,
    exports: ["present", "pdf"],
    csv: true,
  });
  expect(exact).not.toHaveProperty("audience");
  const entity = await body(await get(app, "/pages/customers/C-1042", finance));
  expect(entity).toMatchObject({
    path: "customers/[customer]",
    parameter: {
      name: "customer",
      dimension: "customers.customer",
      value: "C-1042",
    },
  });
  const viewer = await signIn(built, ["viewer"]);
  const vip = await body(await get(app, "/pages/customers/vip", viewer));
  expect(vip).toMatchObject({ path: "customers/vip", parameter: null });
  for (const path of ["/pages/customers", "/pages/customers/a/b", "/pages/.."])
    expect((await get(app, path, finance)).status, path).toBe(404);
});

it("fails closed with the unavailable answer when the authorizer is down", async () => {
  const built = build([]);
  const cookie = await signIn(built, ["admin"]);
  const app = application(built.auth, down);
  for (const path of [
    "/shell",
    "/pages/overview",
    "/pages/customers/C-1",
    "/pages/no/such",
  ]) {
    const response = await get(app, path, cookie);
    expect(response.status, path).toBe(503);
    const answer = await body(response);
    expect(answer.error).toBe("unavailable");
    expect(JSON.stringify(answer)).not.toContain("Overview");
  }
});

it("shows no badge or section that names a dataset the person may not describe", async () => {
  const built = build([]);
  const app = application(built.auth, real, sibling);
  const viewer = await signIn(built, ["viewer"]);
  const shell = await body(await get(app, "/shell", viewer));
  expect(JSON.stringify(shell)).not.toContain("margins");
  expect(JSON.stringify(shell)).toContain('"dataset":"orders"');
  const answer = await body(await get(app, "/pages/mixed", viewer));
  expect(JSON.stringify(answer)).not.toContain("margin");
  // A table that lists metrics for their words keeps the ones this reader may
  // open and loses the rest, as one with a hidden metric column keeps its
  // others: the block names only the orders metric, never margins.
  expect(answer.sections).toEqual([
    {
      blocks: [
        { prose: { text: "Intro" } },
        { chart: { metric } },
        { table: { metrics: [metric] } },
      ],
    },
  ]);
  const listed = JSON.stringify(
    (answer.sections as { blocks: object[] }[])[0]?.blocks[2],
  );
  expect(listed).toContain('"dataset":"orders"');
  expect(listed).not.toContain("margin");
  const admin = await signIn(built, ["admin"]);
  expect(
    JSON.stringify(await body(await get(app, "/pages/mixed", admin))),
  ).toContain('"dataset":"margins"');
});

it("drops a pivot whose dataset only its dataset key names, for a person who may not describe it", async () => {
  const built = build([]);
  // The pivot's metric is a visible one; only `dataset` names the hidden one.
  const pivoted = page("pivoted", "Pivoted", "everyone");
  const pivot = {
    rows: "orders.market",
    columns: "orders.channel",
    metrics: [metric],
    totals: true,
  };
  pivoted.sections = [
    {
      blocks: [
        { prose: { text: "Intro" } },
        { pivot: { ...pivot, dataset: "orders" } },
        { pivot: { ...pivot, dataset: "margins" } },
      ],
    },
    {
      title: "Only the hidden pivot",
      blocks: [{ pivot: { ...pivot, dataset: "margins" } }],
    },
  ];
  const app = application(built.auth, real, {
    ...sibling,
    shell: {
      ...sibling.shell,
      groups: [{ name: "Sales", pages: ["pivoted"] }],
    },
    pages: [pivoted],
  });
  const viewer = await signIn(built, ["viewer"]);
  const answer = await body(await get(app, "/pages/pivoted", viewer));
  expect(JSON.stringify(answer)).not.toContain("margins");
  expect(answer.sections).toEqual([
    {
      blocks: [
        { prose: { text: "Intro" } },
        { pivot: { ...pivot, dataset: "orders" } },
      ],
    },
  ]);
  const admin = await signIn(built, ["admin"]);
  expect(
    JSON.stringify(await body(await get(app, "/pages/pivoted", admin))),
  ).toContain('"dataset":"margins"');
});

it("drops a profit and loss statement whose nested line names a dataset the person may not describe", async () => {
  const built = build([]);
  const base = { metric, base: true };
  const statement = (cost: typeof metric, label: string) => {
    const costs = {
      label: "Costs",
      sign: -1,
      lines: [{ metric: cost, label }],
    };
    return { profit_and_loss: { lines: [base, costs] } };
  };
  const statements = page("statements", "Statements", "everyone");
  statements.sections = [
    {
      blocks: [
        { prose: { text: "Intro" } },
        statement(metric, "Refunds"),
        statement(hiddenMetric, "Executive pay"),
      ],
    },
  ];
  const app = application(built.auth, real, {
    ...sibling,
    shell: {
      ...sibling.shell,
      groups: [{ name: "Sales", pages: ["statements"] }],
    },
    pages: [statements],
  });
  const viewer = await signIn(built, ["viewer"]);
  const answer = await body(await get(app, "/pages/statements", viewer));
  expect(JSON.stringify(answer)).not.toContain("margin");
  expect(JSON.stringify(answer)).not.toContain("Executive pay");
  expect(answer.sections).toEqual([
    {
      blocks: [{ prose: { text: "Intro" } }, statement(metric, "Refunds")],
    },
  ]);
  const admin = await signIn(built, ["admin"]);
  expect(
    JSON.stringify(await body(await get(app, "/pages/statements", admin))),
  ).toContain("Executive pay");
});

it("answers a hidden exact page like any other value of its entity page", async () => {
  const built = build([]);
  const app = application(built.auth, real, sibling);
  const viewer = await signIn(built, ["viewer"]);
  const hidden = await body(await get(app, "/pages/customers/vip", viewer));
  const other = await body(await get(app, "/pages/customers/other", viewer));
  expect(hidden).toMatchObject({
    path: "customers/[customer]",
    parameter: { value: "vip" },
  });
  expect({ ...hidden, parameter: null }).toEqual({ ...other, parameter: null });
  expect(JSON.stringify(hidden)).not.toContain("Hidden VIP");
  const admin = await signIn(built, ["admin"]);
  expect(
    await body(await get(app, "/pages/customers/vip", admin)),
  ).toMatchObject({ path: "customers/vip" });
});

it("audits the page a colliding path served, not its first candidate", async () => {
  const built = build([]);
  const app = application(built.auth, real, sibling);
  const viewer = await signIn(built, ["viewer"]);
  const response = await get(app, "/pages/customers/vip", viewer);
  expect(response.status).toBe(200);
  const requestId = response.headers.get("x-request-id");
  expect(requestId).toBeTruthy();
  const served = await body(response);
  expect(served).toMatchObject({ path: "customers/[customer]" });
  // The exact page customers/vip is the first candidate and the admin's; the
  // entity page answered, so the allow names the entity page.
  const audited = await migrator.query(
    "select resource_id, decision from audit_event where resource_kind = 'page' and action = 'view' and request_id = $1",
    [requestId],
  );
  expect(audited.rows).toEqual([
    { resource_id: "page:customers/[customer]", decision: "allow" },
  ]);
});

it("never returns a hidden page's script, and drops scripts with denied datasets", async () => {
  const built = build([]);
  const code = {
    text: "document.body.textContent = 'Private drawing';",
    sha256: "a".repeat(64),
  };
  const customPage = page("drawing", "Drawing", "everyone");
  customPage.sections = [
    {
      blocks: [
        { prose: { text: "Visible" } },
        { custom: { script: "private_chart", datasets: ["margins"], code } },
        { trend: { metrics: [hiddenMetric], draw: "private_chart", code } },
      ],
    },
  ];
  const hidden = page("hidden_drawing", "Hidden drawing", ["finance_viewer"]);
  hidden.sections = [
    {
      blocks: [
        { custom: { script: "private_chart", datasets: ["orders"], code } },
      ],
    },
  ];
  const app = application(built.auth, real, {
    ...catalog,
    pages: [...catalog.pages, customPage, hidden],
  });
  const viewer = await signIn(built, ["viewer"]);
  const answer = await body(await get(app, "/pages/drawing", viewer));
  expect(answer.sections).toEqual([
    { blocks: [{ prose: { text: "Visible" } }] },
  ]);
  const missing = await stable(
    await get(app, "/pages/missing_drawing", viewer),
  );
  expect(await stable(await get(app, "/pages/hidden_drawing", viewer))).toEqual(
    missing,
  );
  for (const path of ["/shell", "/pages/drawing", "/pages/hidden_drawing"])
    expect(await (await get(app, path, viewer)).text()).not.toContain(
      code.text,
    );
  const admin = await signIn(built, ["admin"]);
  expect(
    JSON.stringify(await body(await get(app, "/pages/drawing", admin))),
  ).toContain("Private drawing");
});

it("drops code, closed splits and tables with only describe-only measures", async () => {
  const policy = startCerbosPolicy({
    "dataset.yaml": `
    - actions: [query]
      effect: EFFECT_DENY
      roles: [viewer]
      condition:
        match:
          expr: R.id == "orders"
`,
  });
  try {
    const built = build([]);
    const code = { text: "Private drawing", sha256: "a".repeat(64) };
    const drawing = page("drawing", "Drawing", "everyone");
    drawing.sections = [
      {
        blocks: [
          { table: { rows: "orders.id", dataset: "orders" } },
          {
            table: {
              rows: "margins.id",
              dataset: "margins",
              columns: [metric],
              sort: "net_sales",
            },
          },
          {
            table: {
              rows: "orders.id",
              dataset: "orders",
              splits: [
                { rows: "orders.id", dataset: "orders" },
                { rows: "orders.day", dataset: "orders" },
              ],
            },
          },
          { table: { rows: "margins.id", dataset: "margins" } },
          { custom: { script: "drawing", datasets: ["orders"], code } },
          { trend: { metrics: [metric], draw: "drawing", code } },
        ],
      },
    ];
    const app = application(built.auth, createAuthorizer(new URL(policy.url)), {
      ...catalog,
      pages: [drawing],
    });
    const viewer = await signIn(built, ["viewer", "finance_viewer"]);
    const answer = await body(await get(app, "/pages/drawing", viewer));
    expect(answer.sections).toEqual([
      { blocks: [{ table: { rows: "margins.id", dataset: "margins" } }] },
    ]);
    expect(JSON.stringify(answer.sections)).not.toContain("orders");
    expect(JSON.stringify(answer)).not.toContain(code.text);
  } finally {
    policy.close();
  }
});

it("hides a built-in dimension-only table whose inferred dataset cannot be described", async () => {
  const built = build([]);
  const drawing = page("tables", "Tables", "everyone");
  drawing.sections = [
    {
      blocks: [
        { table: { rows: "orders.id", dataset: "orders" } },
        { table: { rows: "margins.id", dataset: "margins" } },
      ],
    },
  ];
  const app = application(built.auth, real, { ...catalog, pages: [drawing] });
  const viewer = await signIn(built, ["viewer"]);
  expect(
    (await body(await get(app, "/pages/tables", viewer))).sections,
  ).toEqual([
    { blocks: [{ table: { rows: "orders.id", dataset: "orders" } }] },
  ]);
});

it("drops a hint that links a metric the reader may not describe, and keeps what it explains", async () => {
  const built = build([]);
  const secret = (where: string) => ({
    hint: `${where} leaves out [[margins.margin]].`,
    hint_metrics: [hiddenMetric],
  });
  const plain = { hint: "Counts [[orders]].", hint_metrics: [metric] };
  const hinted = {
    ...page("hinted", "Hinted", "everyone"),
    ...secret("The page"),
  };
  hinted.sections = [
    {
      title: "Orders",
      ...secret("The section"),
      blocks: [
        { kpi_tiles: { metrics: [metric], ...secret("The block") } },
        { trend: { metrics: [metric], ...plain } },
      ],
    },
  ];
  const app = application(built.auth, real, { ...catalog, pages: [hinted] });
  const viewer = await signIn(built, ["viewer"]);
  const answer = await body(await get(app, "/pages/hinted", viewer));
  expect(answer.hint).toBeUndefined();
  expect(answer.sections).toEqual([
    {
      title: "Orders",
      blocks: [
        { kpi_tiles: { metrics: [metric] } },
        { trend: { metrics: [metric], hint: plain.hint } },
      ],
    },
  ]);
  expect(JSON.stringify(answer)).not.toContain("margin");
  const admin = await body(
    await get(app, "/pages/hinted", await signIn(built, ["admin"])),
  );
  expect(admin.hint).toBe(secret("The page").hint);
  expect(JSON.stringify(admin)).toContain(secret("The section").hint);
  expect(JSON.stringify(admin)).toContain(secret("The block").hint);
  // The list of linked metrics is the API's own working, never an answer.
  expect(JSON.stringify(admin)).not.toContain("hint_metrics");
});

it("keeps the readable columns of a table and names none of its hidden metrics", async () => {
  const built = build([]);
  const joined = page("joined", "Joined", "everyone");
  joined.sections = [
    {
      blocks: [
        { prose: { text: "Intro" } },
        {
          table: {
            rows: "stores.location_id",
            dataset: "orders",
            columns: [metric, { metric: "gross_margin", dataset: "margins" }],
            totals: true,
          },
        },
      ],
    },
  ];
  const app = application(built.auth, real, { ...catalog, pages: [joined] });
  const viewer = await signIn(built, ["viewer"]);
  const answer = await body(await get(app, "/pages/joined", viewer));
  expect(answer.sections).toEqual([
    {
      blocks: [
        { prose: { text: "Intro" } },
        {
          table: {
            rows: "stores.location_id",
            dataset: "orders",
            columns: [metric],
            totals: true,
          },
        },
      ],
    },
  ]);
  expect(JSON.stringify(answer)).not.toContain("margin");
  const admin = await signIn(built, ["admin"]);
  expect(
    JSON.stringify(await body(await get(app, "/pages/joined", admin))),
  ).toContain("gross_margin");
});

it("drops a map whose explicit dataset the reader may not describe, though its metric is described", async () => {
  const built = build([]);
  const places = {
    points: "stores.location_id",
    latitude: "stores.latitude",
    longitude: "stores.longitude",
    metrics: [metric],
  };
  const drawing = page("places", "Places", "everyone");
  drawing.sections = [
    {
      blocks: [
        { map: { ...places, dataset: "orders" } },
        { map: { ...places, dataset: "margins" } },
      ],
    },
  ];
  const app = application(built.auth, real, { ...catalog, pages: [drawing] });
  const viewer = await signIn(built, ["viewer"]);
  expect(
    (await body(await get(app, "/pages/places", viewer))).sections,
  ).toEqual([{ blocks: [{ map: { ...places, dataset: "orders" } }] }]);
  expect(
    JSON.stringify(await body(await get(app, "/pages/places", viewer))),
  ).not.toContain('"dataset":"margins"');
});

it.each([false, true])(
  "checks dataset query permission once for custom code and skips it for a plain page (%s)",
  async (hasCustom) => {
    const checked: string[] = [];
    const authorizer: Authorizer = {
      ...real,
      async authorize(principal, action, resources, options) {
        if (
          resources.some((resource) => resource.kind === "dataset") &&
          typeof action === "string"
        )
          checked.push(action);
        return real.authorize(principal, action, resources, options);
      },
    };
    const built = build([]);
    const viewer = await signIn(built, ["viewer"]);
    const overview = page("overview", "Overview", "everyone");
    if (hasCustom)
      overview.sections = [
        {
          blocks: [
            {
              custom: {
                script: "drawing",
                datasets: ["orders"],
                code: { text: "Private drawing", sha256: "a".repeat(64) },
              },
            },
          ],
        },
      ];
    const app = application(built.auth, authorizer, {
      ...catalog,
      pages: [overview],
    });
    expect((await get(app, "/pages/overview", viewer)).status).toBe(200);
    expect(checked).toEqual(hasCustom ? ["describe", "query"] : ["describe"]);
  },
);

it("offers action forms only for permitted actions on queryable datasets and record definitions only for readable types", async () => {
  const inserted = await migrator.query<{ id: string }>(
    "insert into catalog_node(id,kind,layer,name,datasets) values ($1,'dataset','semantic',$2,'{}'), ($3,'dimension','semantic',$4,'{}') on conflict do nothing returning id",
    ["dataset:orders", "orders", "dimension:orders.id", "id"],
  );
  try {
    const action = {
      name: "add_note",
      label: "Add note",
      entity: "orders.id",
      fields: [{ name: "text", type: "text", max: 200 }],
      target: { records: "order_note" },
      roles: ["viewer"],
      confirm: true,
    } satisfies PageCatalog["actions"][number];
    const type = {
      name: "order_note",
      entity: "orders.id",
      key: "orders.id",
      fields: action.fields,
      edit: "own",
    } satisfies PageCatalog["record_types"][number];
    const pages = {
      ...catalog,
      actions: [
        action,
        {
          ...action,
          name: "finance_note",
          entity: "margins.id",
          roles: ["finance_viewer"],
        },
      ],
      record_types: [type],
    };
    const built = build([]);
    const app = application(built.auth, real, pages);
    const allowed = await body(
      await get(app, "/pages/overview", await signIn(built, ["viewer"])),
    );
    expect(allowed.actions).toEqual([action]);
    expect(allowed.record_types).toEqual([
      {
        name: type.name,
        entity: type.entity,
        key: type.key,
        fields: type.fields,
        labels: [],
      },
    ]);
    const denied = await body(
      await get(
        app,
        "/pages/overview",
        await signIn(built, ["agent_readonly"]),
      ),
    );
    expect(denied.actions).toEqual([]);
  } finally {
    await migrator.query("delete from catalog_node where id=any($1::text[])", [
      inserted.rows.map((row) => row.id),
    ]);
  }
});

it("lists only attach metrics in datasets the person may describe", async () => {
  const annotation = {
    name: "annotation",
    attach: { metrics: [metric, hiddenMetric], date: "range", narrow_by: [] },
    fields: [{ name: "text", type: "text" }],
    edit: "own",
  } satisfies PageCatalog["record_types"][number];
  const pages = { ...catalog, record_types: [annotation] };
  const built = build([]);
  const app = application(built.auth, real, pages);
  const viewer = await body(
    await get(app, "/pages/overview", await signIn(built, ["viewer"])),
  );
  expect(viewer.record_types).toEqual([
    {
      name: annotation.name,
      fields: annotation.fields,
      attach: { ...annotation.attach, metrics: [metric] },
      labels: [],
    },
  ]);
  expect(JSON.stringify(viewer)).not.toContain("margins");
  const admin = await body(
    await get(app, "/pages/overview", await signIn(built, ["admin"])),
  );
  expect(admin.record_types).toEqual([
    {
      name: annotation.name,
      fields: annotation.fields,
      attach: annotation.attach,
      labels: [],
    },
  ]);
});

it("offers the example order note action and reads its records through the model membership", async () => {
  const example = new URL("../../../../examples/ecommerce/", import.meta.url);
  const action = actionSchema.parse({
    ...parse(
      readFileSync(new URL("actions/add_order_note.yml", example), "utf8"),
    ),
    name: "add_order_note",
  });
  const type = recordType.parse({
    ...parse(readFileSync(new URL("records/order_note.yml", example), "utf8")),
    name: "order_note",
  });
  const pages = { ...catalog, actions: [action], record_types: [type] };
  await deployRecordTypes(roleUrl("migrator"), [type]);
  await migrator.query(
    "insert into catalog_node(id,kind,layer,name,datasets) values ($1,'dimension','semantic','order_number',$2)",
    [`dimension:${String(type.entity)}`, ["orders"]],
  );
  const built = build([]);
  const target = application(built.auth, real, pages);
  const cookie = await signIn(built, ["admin"]);
  expect(
    await body(await get(target, "/pages/overview", cookie)),
  ).toMatchObject({
    actions: [action],
    record_types: [{ name: "order_note", key: type.key }],
  });
  const id = "3289b91a-9d7e-48f4-8ffc-5bd0689b7c94";
  await migrator.query(
    "insert into record(id,type,entity_key,created_by,created_by_kind) values ($1,'order_note','42','check:ui','person')",
    [id],
  );
  await migrator.query(
    "insert into record_version(record_id,version,fields,author) values ($1,1,$2,'check:ui')",
    [id, { note: "Delivery checked." }],
  );
  expect(
    await body(await get(target, "/records/order_note?keys=42", cookie)),
  ).toMatchObject({
    records: [{ id, key: "42", fields: { note: "Delivery checked." } }],
  });
});

it("includes attach definitions and resolves a shared entity once per page load", async () => {
  const inserted = await migrator.query<{ id: string }>(
    "insert into catalog_node(id,kind,layer,name,datasets) values ($1,'dimension','semantic','number',$2) on conflict do nothing returning id",
    ["dimension:orders.number", ["orders"]],
  );
  const type = {
    name: "order_note",
    entity: "orders.number",
    key: "orders.id",
    fields: [{ name: "text", type: "text" }],
    edit: "own",
  } satisfies PageCatalog["record_types"][number];
  const annotation = {
    name: "annotation",
    attach: { metrics: "any", date: "range", narrow_by: [] },
    fields: type.fields,
    edit: "own",
  } satisfies PageCatalog["record_types"][number];
  const action = {
    name: "add_note",
    label: "Add note",
    entity: type.entity,
    fields: type.fields,
    roles: ["viewer"],
    target: { records: type.name },
  } satisfies PageCatalog["actions"][number];
  const built = build([]);
  const cookie = await signIn(built, ["viewer"]);
  const query = vi.spyOn(pool, "query");
  try {
    for (const reverse of [false, true]) {
      const record_types: PageCatalog["record_types"] = [
        type,
        { ...type, name: "order_call" },
        annotation,
      ];
      if (reverse) record_types.reverse();
      const pages = {
        ...catalog,
        pages: [
          page("orders/[number]", "Order", "everyone", {
            parameter: "number",
            dimension: type.entity,
          }),
        ],
        actions: [
          action,
          { ...action, name: "call", target: { records: "order_call" } },
        ],
        record_types,
      };
      query.mockClear();
      const response = await get(
        application(built.auth, real, pages),
        "/pages/orders/42",
        cookie,
      );
      expect(response.status).toBe(200);
      const answer = await body(response);
      expect(answer).toMatchObject({
        parameter: { dimension: "orders.id", value: "42" },
      });
      expect(answer.record_types).toEqual(
        record_types.map(({ name, entity, key, fields, attach }) =>
          attach === undefined
            ? { name, entity, key, fields, labels: [] }
            : { name, fields, attach, labels: [] },
        ),
      );
      expect(
        query.mock.calls.filter(
          ([sql]) => typeof sql === "string" && sql.includes("with entity as"),
        ),
      ).toHaveLength(1);
    }
  } finally {
    query.mockRestore();
    await migrator.query("delete from catalog_node where id=any($1::text[])", [
      inserted.rows.map((row) => row.id),
    ]);
  }
});
it("projects plain tile and trend metrics with all contributing sources visible to the viewer", async () => {
  const fixture = await seedCatalog(migrator);
  try {
    const ref = {
      metric: `${fixture.prefix}_net_sales`,
      dataset: fixture.sales,
    };
    await fixture.db.query(
      "update catalog_node set label=$2,attrs=attrs || $3::jsonb where id=$1",
      [
        fixture.id.netSales,
        "Net sales",
        JSON.stringify({
          format: "#,##0",
          tags: ["direction:higher_is_better", "classification:test"],
          values: {
            date: "dates.calendar_date",
            periods: ["30d"],
            period: "30d",
            compare: "none",
            grain: "auto",
            breakdowns: {},
            breakdown: "none",
          },
        }),
      ],
    );
    const metricName = `${ref.dataset}.${ref.metric}`;
    const tiles = page("native-tiles", "Metric tiles", "everyone");
    tiles.sections = [
      {
        blocks: [
          { kpi_tiles: { metrics: [ref] } },
          { trend: { metrics: [ref] } },
          { kpi_tiles: { metrics: [{ ...ref, metric: "missing_metric" }] } },
        ],
      },
    ];
    const built = build([]);
    const app = application(
      built.auth,
      real,
      { ...catalog, pages: [...catalog.pages, tiles] },
      { catalog: fixture.datasetCatalog, pool: fixture.pool },
    );
    const viewer = await signIn(built, ["sales_viewer"]);
    const read = () => get(app, "/pages/native-tiles", viewer);
    const initial = await read();
    expect(initial.status).toBe(200);
    expect(initial.headers.get("cache-control")).toBe("no-store");
    const answer = await body(initial);
    const projected = answer.metric_descriptors as {
      viewer: string;
      items: Record<string, unknown>;
    };
    expect(projected.viewer).toMatch(/^person:/);
    expect(projected.items).toEqual({
      [metricName]: {
        label: "Net sales",
        format: "#,##0",
        tags: ["direction:higher_is_better"],
        values: { date: "dates.calendar_date" },
      },
    });

    await fixture.db.query("update catalog_node set datasets=$2 where id=$1", [
      fixture.id.netSales,
      [fixture.sales, fixture.finance],
    ]);
    expect((await body(await read())).metric_descriptors).toMatchObject({
      items: {},
    });
    await fixture.db.query("update catalog_node set datasets=$2 where id=$1", [
      fixture.id.netSales,
      [fixture.sales],
    ]);
    await fixture.db.query(
      "update catalog_node set attrs=attrs || jsonb_build_object('row_scoped',true) where id=$1",
      [`dataset:${fixture.sales}`],
    );
    expect((await body(await read())).metric_descriptors).toMatchObject({
      items: {},
    });
  } finally {
    await fixture.remove();
  }
});

/*
 * Drawn tiles, drawn trends, notices and table metric columns read their
 * metric's descriptor from the page. Four metrics sit on each kind of block:
 *   net      sales, open                                  described
 *   revenue  sales, but its datasets also name finance    withheld
 *   eu       a row-scoped dataset                         withheld
 *   margin   finance, hidden from the viewer              dropped with its block
 * Fail-first: make descriptorMetricNames read page.sections instead of the
 * visible sections and margin reaches pageMetricDescriptors; drop the
 * `datasets.some(...)` or `row_scoped` check there and revenue or eu appears.
 */
it.each(
  (["kpi_tiles", "trend", "notice", "table"] as const).flatMap((kind) =>
    (["person", "anonymous"] as const).map((viewer) => [kind, viewer] as const),
  ),
)(
  "describes a %s block's metric for the %s viewer only from visible, queryable, ordinary datasets, and no wider than the metric read",
  async (kind, viewer) => {
    const fixture = await seedCatalog(migrator);
    try {
      const refs = {
        net: { dataset: fixture.sales, metric: `${fixture.prefix}_net_sales` },
        revenue: {
          dataset: fixture.sales,
          metric: `${fixture.prefix}_revenue`,
        },
        eu: { dataset: fixture.eu, metric: `${fixture.prefix}_eu_sales` },
        margin: {
          dataset: fixture.finance,
          metric: `${fixture.prefix}_margin`,
        },
      };
      const name = (ref: { dataset: string; metric: string }) =>
        `${ref.dataset}.${ref.metric}`;
      const values = {
        date: "dates.calendar_date",
        periods: ["30d"],
        period: "30d",
        compare: "none",
        grain: "auto",
        breakdowns: {},
        breakdown: "none",
      };
      for (const [id, label] of [
        [fixture.id.netSales, "Net sales"],
        [fixture.id.projectRevenue, "Revenue"],
        [fixture.id.euSales, "EU sales"],
        [fixture.id.margin, "Margin"],
      ] as const)
        await fixture.db.query(
          "update catalog_node set label=$2,attrs=attrs || $3::jsonb where id=$1",
          [
            id,
            label,
            JSON.stringify({
              format: "#,##0",
              summary: `What the ${label} figure counts. And more.`,
              tags: [
                "direction:higher_is_better",
                "tier:north_star",
                "unit:money",
                "rollup:sum",
                "owner:finance",
                "classification:test",
              ],
              values,
            }),
          ],
        );
      // revenue draws from finance too; eu's dataset is row scoped.
      await fixture.db.query(
        "update catalog_node set datasets=$2 where id=$1",
        [fixture.id.projectRevenue, [fixture.sales, fixture.finance]],
      );
      await fixture.db.query(
        "update catalog_node set attrs=attrs || jsonb_build_object('row_scoped',true) where id=$1",
        [fixture.id.euDataset],
      );
      const probe = page("descriptor-kinds", "Descriptor kinds", "everyone");
      // The same metric limited to one value, named by its metric.
      const limited = (ref: { dataset: string; metric: string }) => ({
        ...ref,
        label: `north only: ${ref.metric}`,
        where: [{ field: "stores.region", label: "Region", values: ["north"] }],
      });
      probe.sections = Object.values(refs).map((ref) => ({
        blocks: [
          kind === "kpi_tiles"
            ? {
                kpi_tiles: {
                  metrics: [
                    {
                      ...ref,
                      breakdown: {
                        by: "stores.region",
                        order: [`region of ${ref.metric}`],
                      },
                    },
                    limited(ref),
                  ],
                  draw: "big",
                },
              }
            : kind === "trend"
              ? { trend: { metrics: [ref, limited(ref)], draw: "step_chart" } }
              : kind === "notice"
                ? { notice: { metric: ref, text: "{value}" } }
                : { table: { columns: ["day", { ...ref }, limited(ref)] } },
        ],
      })) as unknown as typeof probe.sections;
      const service = createCatalogService({
        commit: "0000000000000000000000000000000000000000",
        catalog: fixture.datasetCatalog,
        pool: fixture.pool,
        authorizer: real,
        audit,
        // No report is configured here; the list is still decided, empty.
        reports: { visibleReportIds: () => Promise.resolve([]) },
      });
      const asked = vi.spyOn(service, "pageMetricDescriptors");
      const pages = createPageService({
        pages: { ...catalog, pages: [...catalog.pages, probe] },
        // The fixture's rows are its transaction's: the page reads them there.
        // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment -- the service calls query, which is given here
        pool: {
          ...fixture.pool,
          query: fixture.db.query.bind(fixture.db),
        } as pg.Pool,
        authorizer: real,
        catalog: fixture.datasetCatalog,
        catalogService: service,
        audit,
      });
      const principal: Principal =
        viewer === "anonymous"
          ? anonymousPrincipal({ version: 1, roles: ["sales_viewer"] }, "api")
          : {
              kind: "person",
              id: `descriptor_${fixture.prefix}`,
              roles: ["sales_viewer"],
              attributes: {},
              via: "browser",
              client_id: null,
            };
      const answer = await pages.getPage(principal, "descriptor-kinds");
      // The hidden metric's block is dropped before any descriptor is asked for.
      expect(asked).toHaveBeenCalledTimes(1);
      expect([...(asked.mock.calls[0]?.[1] ?? [])].sort()).toEqual(
        [name(refs.net), name(refs.revenue), name(refs.eu)].sort(),
      );
      const projected = answer.metric_descriptors;
      expect(projected?.viewer).toBe(
        viewer === "anonymous" ? "anonymous" : `person:${principal.id}`,
      );
      // Only the open, ordinary, fully visible metric has a descriptor.
      expect(Object.keys(projected?.items ?? {})).toEqual([name(refs.net)]);
      // What a name means goes to the same reader, one sentence each, and the
      // hidden metric is neither named nor described.
      const said = answer.descriptions;
      expect(said?.viewer).toBe(projected?.viewer);
      expect(said?.metrics[name(refs.net)]).toEqual({
        label: "Net sales",
        text: "What the Net sales figure counts.",
      });
      expect(JSON.stringify(said)).not.toMatch(/margin|stores\.region/iu);
      const text = JSON.stringify(projected);
      for (const hidden of [refs.revenue, refs.eu, refs.margin])
        expect(text).not.toContain(hidden.metric);
      // A drawing is told of the same metrics and no more: the one in an
      // ordinary dataset. The metric of a row-ruled dataset, and one that also
      // reads a dataset the reader may not query, have no entry.
      if (kind === "kpi_tiles" || kind === "trend") {
        expect(answer.drawn_metrics?.viewer).toBe(projected?.viewer);
        expect(Object.keys(answer.drawn_metrics?.items ?? {})).toEqual([
          name(refs.net),
        ]);
        const told = JSON.stringify(answer.drawn_metrics);
        for (const hidden of [refs.revenue, refs.eu, refs.margin])
          expect(told).not.toContain(hidden.metric);
      }
      // The order names values from git. A row-scoped reader may not be allowed
      // to see one of them, so only the ordinary metric keeps its order.
      if (kind === "kpi_tiles") {
        const served = JSON.stringify(answer.sections);
        expect(served).toContain(`region of ${refs.net.metric}`);
        for (const hidden of [refs.revenue, refs.eu, refs.margin])
          expect(served).not.toContain(`region of ${hidden.metric}`);
      }
      // Nor does a figure limited to one value reach a reader of a row-scoped
      // dataset, shown, planned or listed; the whole metric beside it does.
      if (kind !== "notice") {
        const planned = await pages.getPage(
          principal,
          "descriptor-kinds",
          undefined,
          "plan",
        );
        const listed = (await pages.linkPages(principal)).find(
          ({ path }) => path === "descriptor-kinds",
        );
        for (const read of [answer, planned, listed]) {
          const served = JSON.stringify(read?.sections);
          expect(served).toContain(`north only: ${refs.net.metric}`);
          expect(served).toContain(refs.eu.metric);
          expect(served).not.toContain(`north only: ${refs.eu.metric}`);
        }
      }
      // And it holds nothing GET /metrics/<id> would not return to this viewer.
      const descriptor = projected?.items[name(refs.net)];
      const read = await service.getMetric(principal, { name: name(refs.net) });
      expect(descriptor).toEqual({
        label: read.label,
        format: read.format,
        tags: [
          "direction:higher_is_better",
          "tier:north_star",
          "unit:money",
          "rollup:sum",
        ],
        values: { date: read.values?.date },
      });
      for (const tag of descriptor?.tags ?? [])
        expect(read.tags).toContain(tag);
      for (const key of Object.keys(descriptor ?? {}))
        expect(Object.keys(read)).toContain(key);
    } finally {
      await fixture.remove();
    }
  },
);

it("carries area questions without exposing configured metrics from hidden datasets", async () => {
  const fixture = await seedCatalog(migrator);
  try {
    const metric = {
      metric: `${fixture.prefix}_net_sales`,
      dataset: fixture.sales,
    };
    const hiddenMetric = {
      metric: `${fixture.prefix}_margin`,
      dataset: fixture.finance,
    };
    const built = build([]);
    const areas = [
      {
        name: "sales",
        label: "Sales",
        line: "Orders in",
        question: "What do customers buy?",
        metrics: [metric, hiddenMetric],
      },
    ];
    areas.push({
      ...areas[0],
      name: "profit",
      label: "Profit",
      metrics: [hiddenMetric],
      line: "What remains",
      question: "Is the shop profitable?",
    });
    const reading = page("reading", "Read the metrics", "everyone");
    reading.sections = [{ blocks: [{ areas: {} }] }];
    const app = application(
      built.auth,
      real,
      {
        ...catalog,
        areas,
        pages: [...catalog.pages, reading],
      },
      { catalog: fixture.datasetCatalog, pool: fixture.pool },
    );
    const viewer = await signIn(built, ["sales_viewer"]);
    const ordinary = await body(await get(app, "/pages/overview", viewer));
    expect(ordinary).not.toHaveProperty("areas");
    const answer = await body(await get(app, "/pages/reading", viewer));
    expect(answer.areas).toEqual([{ ...areas[0], metrics: [metric] }]);
    expect(JSON.stringify(answer)).not.toContain("margin");
    expect(JSON.stringify(answer)).not.toContain("profitable");
  } finally {
    await fixture.remove();
  }
});

it.each(["sales", "sales.orders"])(
  "filters areas without metric lists using visible %s domain metrics",
  async (domain) => {
    const fixture = await seedCatalog(migrator);
    try {
      await fixture.db.query(
        "update catalog_node set attrs = attrs || jsonb_build_object('tags', array['domain:' || $2]) where id = $1",
        [fixture.id.netSales, domain],
      );
      await fixture.db.query(
        "update catalog_node set attrs = attrs || jsonb_build_object('tags', array['domain:profit']) where id = $1",
        [fixture.id.margin],
      );
      const built = build([]);
      const reading = page("reading", "Read the metrics", "everyone");
      reading.sections = [{ blocks: [{ areas: {} }] }];
      const areas = [
        {
          name: "sales",
          label: "Sales",
          line: "Orders in",
          question: "What sells?",
        },
        {
          name: "profit",
          label: "Profit",
          line: "What remains",
          question: "Is the shop profitable?",
        },
        { name: "empty", label: "Empty", question: "No metrics?" },
      ];
      const app = application(
        built.auth,
        real,
        { ...catalog, areas, pages: [...catalog.pages, reading] },
        { catalog: fixture.datasetCatalog, pool: fixture.pool },
      );
      const viewer = await signIn(built, ["sales_viewer"]);
      const answer = await body(await get(app, "/pages/reading", viewer));
      expect(answer.areas).toEqual([areas[0]]);
      expect(JSON.stringify(answer)).not.toContain("profitable");
      const ordinary = await body(await get(app, "/pages/overview", viewer));
      expect(ordinary).not.toHaveProperty("areas");
      const admin = await signIn(built, ["admin"]);
      expect(
        (await body(await get(app, "/pages/reading", admin))).areas,
      ).toEqual(areas.slice(0, 2));
    } finally {
      await fixture.remove();
    }
  },
);

const goalPlan = {
  year: 2026,
  team: null,
  title: "Company",
  objective: "Grow",
  root: "ecommerce_sales.total_net_sales_excl_vat",
  file: "goals/2026.yml",
  tree: {
    metric: "ecommerce_sales.total_net_sales_excl_vat",
    direction: "higher_is_better" as const,
    target: { kind: "vs_last_year" as const, value: "0.10" },
    children: [],
  },
  guardrails: [],
  status: {
    at_risk: "0.98",
    off_track: "0.93",
    band: { on_track: "0.03", at_risk: "0.08" },
  },
};

it("serves an app navigation entry only through the credentialed shell and never as a project page", async () => {
  const built = build([]);
  const app = application(built.auth, real, {
    ...catalog,
    goals: [goalPlan],
    shell: {
      ...catalog.shell,
      groups: [{ name: "Overview", pages: ["overview", { app: "goals" }] }],
    },
  });
  expect((await get(app, "/shell")).status).toBe(401);
  const credential = await signIn(built, ["viewer"]);
  const shell = await body(await get(app, "/shell", credential));
  expect(JSON.stringify(shell.groups)).toContain('"app":"goals"');
  expect(JSON.stringify(shell.groups)).toContain('"path":"overview"');
  expect((await get(app, "/pages/goals", credential)).status).toBe(404);
});

it("leaves the app navigation entry out of the shell when no plan is deployed", async () => {
  const built = build([]);
  const app = application(built.auth, real, {
    ...catalog,
    shell: {
      ...catalog.shell,
      groups: [{ name: "Overview", pages: ["overview", { app: "goals" }] }],
    },
  });
  expect((await get(app, "/shell")).status).toBe(401);
  const credential = await signIn(built, ["viewer"]);
  const shell = await body(await get(app, "/shell", credential));
  expect(JSON.stringify(shell.groups)).not.toContain('"app"');
  expect(JSON.stringify(shell.groups)).toContain('"path":"overview"');
});

it("shows a team's group holding only Goals to that team and admins, and to nobody else", async () => {
  const built = build([]);
  const goalsCatalog: PageCatalog = {
    ...catalog,
    goals: [goalPlan],
    shell: {
      ...catalog.shell,
      groups: [
        // As in the ecommerce example: Goals beside a page, in no team.
        { name: "Overview", pages: ["overview", { app: "goals" }] },
        {
          name: "Finance plan",
          teams: ["finance_viewer"],
          pages: [{ app: "goals" }],
        },
        // Goals beside a page only finance may view: Goals-only for others.
        {
          name: "Margins plan",
          teams: ["margins_team"],
          pages: ["finance/margins", { app: "goals" }],
        },
        { name: "Company plan", pages: [{ app: "goals" }] },
      ],
    },
  };
  const app = application(built.auth, real, goalsCatalog);
  const names = async (roles: string[]) =>
    z
      .object({ groups: z.array(z.object({ name: z.string() })) })
      .parse(await body(await get(app, "/shell", await signIn(built, roles))))
      .groups.map((group) => group.name);
  // A person in no team learns neither a group's name nor its teams.
  const outside = JSON.stringify(
    await body(await get(app, "/shell", await signIn(built, ["viewer"]))),
  );
  // Neither does the public demo's anonymous visitor.
  const anonymous = JSON.stringify(
    await createPageService({
      pages: goalsCatalog,
      pool,
      authorizer: real,
      catalog: datasets,
      catalogService: createCatalogService({
        commit: "0000000000000000000000000000000000000000",
        catalog: datasets,
        pool,
        authorizer: real,
        audit,
      }),
      audit,
    }).getShell({
      kind: "anonymous",
      id: "anonymous",
      roles: ["viewer"],
      attributes: {},
      via: "browser",
      client_id: null,
    }),
  );
  for (const shell of [outside, anonymous]) {
    for (const hidden of [
      "Finance plan",
      "finance_viewer",
      "Margins plan",
      "margins_team",
      "Secret margins",
    ])
      expect(shell).not.toContain(hidden);
    expect(shell).toContain('"app":"goals"');
  }
  expect(await names(["viewer"])).toEqual(["Overview", "Company plan"]);
  // A finance viewer holds the first team and may view the second's page.
  expect(await names(["viewer", "finance_viewer"])).toEqual([
    "Overview",
    "Finance plan",
    "Margins plan",
    "Company plan",
  ]);
  expect(await names(["admin"])).toEqual([
    "Overview",
    "Finance plan",
    "Margins plan",
    "Company plan",
  ]);
});

const profit = "management/profit";
const byMarket = `${profit}/by-market`;
const bridge = `${profit}/margin-bridge`;
/** Profit is finance's, By market everyone's and Margin bridge admin's. */
const families: PageCatalog = {
  ...catalog,
  shell: {
    ...catalog.shell,
    groups: [
      { name: "Sales", pages: ["overview"] },
      { name: "Management", pages: [profit] },
    ],
  },
  pages: [
    page("overview", "Overview", "everyone"),
    {
      ...page(profit, "Profit", ["finance_viewer"]),
      subpages: [byMarket, bridge],
      tab: "Overview",
      labels: ["finance"],
    },
    {
      ...page(byMarket, "Profit by market", "everyone"),
      parent: profit,
      tab: "By market",
      labels: ["finance"],
    },
    {
      ...page(bridge, "Margin bridge", ["admin"]),
      parent: profit,
      tab: "Margin bridge",
      labels: ["finance"],
    },
  ],
};

it("answers a sub page whose parent is hidden exactly like a missing page", async () => {
  const built = build([]);
  const app = application(built.auth, real, families);
  const viewer = await signIn(built, ["viewer"]);
  const missing = await stable(await get(app, "/pages/no/such", viewer));
  expect(missing.status).toBe(404);
  // By market's own audience is everyone; its parent Profit is finance's.
  expect(await stable(await get(app, `/pages/${byMarket}`, viewer))).toEqual(
    missing,
  );
  expect(missing.body).not.toContain("market");
  const denied = await migrator.query(
    "select decision, status from audit_event where resource_kind = 'page' and resource_id = $1",
    [`page:${byMarket}`],
  );
  expect(denied.rows).toEqual([{ decision: "deny", status: "page_not_found" }]);
});

it("gives every page of a family the same tabs, leaving out sub pages the person may not view", async () => {
  const built = build([]);
  const app = application(built.auth, real, families);
  const finance = await signIn(built, ["finance_viewer"]);
  const family = {
    title: "Profit",
    tabs: [
      { path: profit, tab: "Overview" },
      { path: byMarket, tab: "By market" },
    ],
  };
  for (const path of [profit, byMarket]) {
    const answer = await body(await get(app, `/pages/${path}`, finance));
    expect(answer.family, path).toEqual(family);
    expect(JSON.stringify(answer), path).not.toContain("Margin bridge");
    expect(answer).not.toHaveProperty("subpages");
    expect(answer).not.toHaveProperty("parent");
  }
  const missing = await stable(await get(app, "/pages/no/such", finance));
  expect(await stable(await get(app, `/pages/${bridge}`, finance))).toEqual(
    missing,
  );
  const admin = await signIn(built, ["admin"]);
  for (const path of [profit, byMarket, bridge])
    expect(
      (await body(await get(app, `/pages/${path}`, admin))).family,
    ).toEqual({
      title: "Profit",
      tabs: [...family.tabs, { path: bridge, tab: "Margin bridge" }],
    });
  expect(
    (await body(await get(app, "/pages/overview", finance))).family,
  ).toBeNull();
});

const customer = "customers/[customer]";
const customerNotes = `${customer}/notes`;
const byCustomer = { parameter: "customer", dimension: "customers.customer" };
/** Customer is finance's; its Notes tab is everyone's and read for the same customer. */
const entityFamily: PageCatalog = {
  ...catalog,
  pages: [
    ...catalog.pages.filter((entry) => entry.path !== customer),
    {
      ...page(customer, "Customer", ["finance_viewer"], byCustomer),
      subpages: [customerNotes],
      tab: "Overview",
    },
    {
      ...page(customerNotes, "Customer notes", "everyone", byCustomer),
      parent: customer,
      tab: "Notes",
    },
  ],
};

it("reads an entity page's tab for the same entity, with tabs that keep the key, decided with its parent", async () => {
  const built = build([]);
  const app = application(built.auth, real, entityFamily);
  const finance = await signIn(built, ["finance_viewer"]);
  const family = {
    title: "Customer",
    tabs: [
      { path: "customers/C-1", tab: "Overview" },
      { path: "customers/C-1/notes", tab: "Notes" },
    ],
  };
  for (const [path, own] of [
    ["customers/C-1", customer],
    ["customers/C-1/notes", customerNotes],
  ] as const) {
    const answer = await body(await get(app, `/pages/${path}`, finance));
    expect(answer.path, path).toBe(own);
    expect(answer.family, path).toEqual(family);
    expect(answer.parameter, path).toEqual({
      name: "customer",
      dimension: "customers.customer",
      value: "C-1",
    });
  }
  // The tab's own audience is everyone, but its parent is finance's: a
  // viewer gets the answer a missing page gets, and the refusal is audited.
  const viewer = await signIn(built, ["viewer"]);
  const missing = await stable(await get(app, "/pages/no/such", viewer));
  expect(
    await stable(await get(app, "/pages/customers/C-1/notes", viewer)),
  ).toEqual(missing);
  const denied = await migrator.query(
    "select decision, status from audit_event where resource_kind = 'page' and resource_id = $1 and decision = 'deny'",
    [`page:${customerNotes}`],
  );
  expect(denied.rows).toEqual([{ decision: "deny", status: "page_not_found" }]);
  // Like its parent, the tab is no exact page another person's view may name.
  const service = createPageService({
    pages: entityFamily,
    pool,
    authorizer: real,
    catalog: datasets,
    catalogService: createCatalogService({
      commit: "0000000000000000000000000000000000000000",
      catalog: datasets,
      pool,
      authorizer: real,
      audit,
    }),
    audit,
  });
  const reader: Principal = {
    kind: "service_account",
    id: `entity_tab_${randomUUID().replaceAll("-", "").slice(0, 8)}`,
    roles: ["finance_viewer"],
    attributes: {},
    via: "api",
    client_id: null,
  };
  expect(await service.mayViewPage(reader, customerNotes)).toBe(false);
  expect(await service.mayViewPage(reader, "customers/C-1/notes")).toBe(false);
});

it("lists in the shell only the sub pages the person may view", async () => {
  const built = build([]);
  const app = application(built.auth, real, families);
  const finance = await body(
    await get(app, "/shell", await signIn(built, ["finance_viewer"])),
  );
  expect(finance.groups).toEqual([
    {
      name: "Sales",
      pages: [
        {
          path: "overview",
          title: "Overview",
          kind: "dashboard",
          subpages: [],
          badge: null,
          icon: null,
        },
      ],
    },
    {
      name: "Management",
      pages: [
        {
          path: profit,
          title: "Profit",
          kind: "dashboard",
          subpages: [
            { path: byMarket, title: "Profit by market", tab: "By market" },
          ],
          badge: null,
          icon: null,
        },
      ],
    },
  ]);
  expect(shellTitles(finance)).not.toContain("Margin bridge");
  const viewer = await body(
    await get(app, "/shell", await signIn(built, ["viewer"])),
  );
  for (const hidden of ["Management", "Profit", "market", "bridge"])
    expect(shellTitles(viewer)).not.toContain(hidden);
  const admin = await body(
    await get(app, "/shell", await signIn(built, ["admin"])),
  );
  expect(shellTitles(admin)).toContain(bridge);
});

it("lists a sub page as a page only when its parent is visible too", async () => {
  const pages = createPageService({
    pages: families,
    pool,
    authorizer: real,
    catalog: datasets,
    catalogService: createCatalogService({
      commit: "0000000000000000000000000000000000000000",
      catalog: datasets,
      pool,
      authorizer: real,
      audit,
    }),
    audit,
  });
  const as = (roles: string[]): Principal => ({
    kind: "service_account",
    id: `sub_pages_${roles.join("_")}`,
    roles,
    attributes: {},
    via: "api",
    client_id: null,
  });
  const listed = async (roles: string[]) =>
    (await pages.linkPages(as(roles))).map(({ path }) => path);
  expect(await listed(["viewer"])).toEqual(["overview"]);
  expect(await listed(["finance_viewer"])).toEqual([
    "overview",
    profit,
    byMarket,
  ]);
  const labelled = async (roles: string[]) =>
    (
      await visibleLabelled(
        pool,
        [[], []],
        { authorizer: real, datasets, pages: families },
        as(roles),
        "finance",
      )
    ).map(({ name }) => name);
  expect(await labelled(["viewer"])).toEqual([]);
  expect(await labelled(["finance_viewer"])).toEqual([profit, byMarket]);
});

it("decides a sub page on its parent's shell group", async () => {
  // Only the group lets this role in: neither page's audience names it.
  const policy = startCerbosPolicy({
    "page.yaml": `
    - actions: [view]
      effect: EFFECT_ALLOW
      roles: [management_lens]
      condition:
        match:
          expr: R.attr.group == "Management"
`,
  });
  try {
    const built = build([]);
    // Overview's audience names another role, so only its group could admit
    // the lens, and its group is Sales.
    const restricted: PageCatalog = {
      ...families,
      pages: families.pages.map((entry) =>
        entry.path === "overview"
          ? { ...entry, audience: ["sales_viewer"] }
          : entry,
      ),
    };
    const app = application(
      built.auth,
      createAuthorizer(policy.url),
      restricted,
    );
    const lens = await signIn(built, ["management_lens"]);
    for (const path of [profit, byMarket, bridge])
      expect((await get(app, `/pages/${path}`, lens)).status, path).toBe(200);
    expect(
      (await get(app, "/pages/overview", lens)).status,
      "a page in another group",
    ).toBe(404);
  } finally {
    policy.close();
  }
});

it.each([
  {
    case: "a sub page its parent does not list",
    pages: [
      { ...families.pages[1], subpages: [byMarket] },
      families.pages[2],
      families.pages[3],
    ],
  },
  {
    case: "a listed sub page that names no parent",
    pages: [
      families.pages[1],
      { ...families.pages[2], parent: null },
      families.pages[3],
    ],
  },
])("refuses to load a catalog with $case", ({ pages }) => {
  const root = mkdtempSync(join(tmpdir(), "mb_pages_"));
  try {
    mkdirSync(join(root, "catalog"));
    writeFileSync(
      join(root, "catalog/pages.json"),
      JSON.stringify({ ...families, pages }),
    );
    expect(() => loadPageCatalog(root)).toThrow("rebuild the api image");
    writeFileSync(
      join(root, "catalog/pages.json"),
      JSON.stringify({ ...families, pages: families.pages.slice(1) }),
    );
    expect(loadPageCatalog(root).pages).toHaveLength(3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("decides a page for another person with mayViewPage: exact pages only, a sub page with its parent, and no audit row", async () => {
  const service = (pages: PageCatalog) =>
    createPageService({
      pages,
      pool,
      authorizer: real,
      catalog: datasets,
      catalogService: createCatalogService({
        commit: "0000000000000000000000000000000000000000",
        catalog: datasets,
        pool,
        authorizer: real,
        audit,
      }),
      audit,
    });
  const tag = randomUUID().replaceAll("-", "").slice(0, 8);
  const as = (roles: string[]): Principal => ({
    kind: "service_account",
    id: `may_view_${tag}_${roles.join("_")}`,
    roles,
    attributes: {},
    via: "api",
    client_id: null,
  });
  const viewer = as(["viewer"]);
  const finance = as(["finance_viewer"]);
  const flat = service(catalog);
  const family = service(families);
  // An exact page: allowed for the role in its audience, refused for another.
  expect(await flat.mayViewPage(viewer, "sales/orders")).toBe(true);
  expect(await flat.mayViewPage(finance, "sales/orders")).toBe(false);
  expect(await flat.mayViewPage(finance, "finance/margins")).toBe(true);
  expect(await flat.mayViewPage(viewer, "finance/margins")).toBe(false);
  // A parameter page, by its pattern or a value, and an unknown path are never viewable.
  expect(await flat.mayViewPage(finance, "customers/[customer]")).toBe(false);
  expect(await flat.mayViewPage(finance, "customers/42")).toBe(false);
  expect(await flat.mayViewPage(viewer, "no/such")).toBe(false);
  // By market is everyone's, but its parent Profit is finance's.
  expect(await family.mayViewPage(viewer, byMarket)).toBe(false);
  expect(await family.mayViewPage(viewer, profit)).toBe(false);
  expect(await family.mayViewPage(finance, byMarket)).toBe(true);
  expect(await family.mayViewPage(finance, bridge)).toBe(false);
  const { rows } = await migrator.query(
    "select 1 from audit_event where principal_id like $1",
    [`may\\_view\\_${tag}%`],
  );
  expect(rows).toEqual([]);
});

/** A project guide for finance only, and the core's guide for everyone, in the Guides tree. */
const guidesCatalog: PageCatalog = {
  ...catalog,
  pages: [
    ...catalog.pages,
    {
      ...page("guides/month-end", "Month end", ["finance_viewer"]),
      kind: "guide",
    },
    {
      ...page("help/dashboards", "Read a dashboard", "everyone"),
      kind: "guide",
      screens: ["/"],
    },
  ],
  shell: {
    ...catalog.shell,
    guides: [
      {
        key: "start",
        title: "Get started",
        pages: [
          { path: "guides/month-end", core: false, feature: null },
          { path: "help/dashboards", core: true, feature: null },
        ],
      },
    ],
  },
};

it("lists a project guide in the Guides tree and in get_page(guides) only to the audience it names, and refuses its page like a missing one", async () => {
  const built = build([]);
  const app = application(built.auth, real, guidesCatalog);
  const viewer = await signIn(built, ["viewer"]);
  const finance = await signIn(built, ["finance_viewer"]);
  const guidesOf = async (cookie: string) =>
    JSON.stringify((await body(await get(app, "/shell", cookie))).guides);
  expect(await guidesOf(viewer)).not.toContain("month-end");
  expect(await guidesOf(viewer)).not.toContain("Month end");
  expect(await guidesOf(viewer)).toContain("help/dashboards");
  expect(await guidesOf(finance)).toContain("guides/month-end");
  // The hidden guide answers exactly like a page that does not exist.
  const missing = await stable(await get(app, "/pages/no/such", viewer));
  expect(
    await stable(await get(app, "/pages/guides/month-end", viewer)),
  ).toEqual(missing);
  expect((await get(app, "/pages/guides/month-end", finance)).status).toBe(200);
  // get_page("guides") reads the same tree through the same decisions, audited.
  const service = createPageService({
    pages: guidesCatalog,
    pool,
    authorizer: real,
    catalog: datasets,
    catalogService: createCatalogService({
      commit: "0000000000000000000000000000000000000000",
      catalog: datasets,
      pool,
      authorizer: real,
      audit,
    }),
    audit,
  });
  const tag = randomUUID().replaceAll("-", "").slice(0, 8);
  const as = (roles: string[]): Principal => ({
    kind: "service_account",
    id: `guides_${tag}_${roles.join("_")}`,
    roles,
    attributes: {},
    via: "api",
    client_id: null,
  });
  const book = createBookService({
    pages: guidesCatalog,
    pageService: service,
    catalog: {} as never,
    queries: {} as never,
    audit,
  });
  expect(book.isBookPath("guides")).toBe(true);
  const forViewer = await book.markdown(as(["viewer"]), "guides");
  expect(forViewer.markdown).toContain('get_page("help/dashboards")');
  expect(forViewer.markdown).not.toContain("month-end");
  expect(forViewer.markdown).not.toContain("Month end");
  const forFinance = await book.markdown(as(["finance_viewer"]), "guides");
  expect(forFinance.markdown).toContain('get_page("guides/month-end")');
  const audited = await migrator.query(
    "select decision from audit_event where principal_id like $1 and resource_id = 'guides'",
    [`guides\\_${tag}%`],
  );
  expect(audited.rows).toEqual([{ decision: "allow" }, { decision: "allow" }]);
});

it("says what a report is for only to a reader who may open it", async () => {
  const built = build([]);
  const secret = "Which partner do we drop?";
  const about = [
    [
      {
        section: "question",
        name: "Question",
        origin: "core" as const,
        text: secret,
      },
    ],
  ];
  const app = application(built.auth, real, {
    ...catalog,
    pages: catalog.pages.map((each) =>
      each.path === "finance/margins" ? { ...each, about } : each,
    ),
  });
  const viewer = await signIn(built, ["viewer"]);
  for (const path of ["/pages/finance/margins", "/shell", "/pages/overview"])
    expect(await (await get(app, path, viewer)).text(), path).not.toContain(
      secret,
    );
  const finance = await signIn(built, ["finance_viewer"]);
  expect(
    (await body(await get(app, "/pages/finance/margins", finance))).about,
  ).toEqual(about);
});
