import { tableQuery } from "@metrics-book/charts/page-queries";
import { expect, it } from "vitest";
import type { Authorizer } from "../access/authorize.js";
import type { PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import { STANDARD_LAYOUT } from "../../test/page-layouts.js";
import { createPageService } from "./pages.js";

// A page open to everyone may hold a link to one that is not. Its path says that
// the closed page exists, so a reader outside its audience gets the block without
// the link, whatever kind of block it stands in.

const reader = (...roles: string[]) =>
  ({
    kind: "person",
    id: "u1",
    roles,
    attributes: {},
    via: "browser",
    client_id: null,
  }) satisfies Principal;

const page = (path: string, extra: object = {}) => ({
  path,
  title: path,
  kind: "dashboard",
  layout_definition: STANDARD_LAYOUT,
  filters: [],
  parameter: null,
  parent: null,
  subpages: [],
  audience: "everyone",
  sections: [],
  about: [],
  ...extra,
});
const entity = {
  parameter: "store",
  dimension: "stores.store",
  entity_datasets: ["sales"],
};
const CLOSED = "closed/[store]";
const OPEN = "stores/[store]";
const sales = { metric: "net_sales", dataset: "sales" };
const limited = {
  ...sales,
  label: "Web",
  where: [{ field: "orders.channel", label: "Channel", values: ["web"] }],
};

function service(blocks: object[]) {
  // Cerbos' page policy: an audience names the roles that open the page.
  const authorizer = {
    authorize: (
      who: Principal,
      _action: string,
      resources: { kind: string; attr: { audience?: string | string[] } }[],
    ) =>
      Promise.resolve(
        resources.map(
          ({ kind, attr }) =>
            kind !== "page" ||
            attr.audience === "everyone" ||
            (Array.isArray(attr.audience) &&
              attr.audience.some((role) => who.roles.includes(role))),
        ),
      ),
  } as unknown as Authorizer;
  const audit: AuditLog = { record: () => Promise.resolve() };
  const audience = ["finance"];
  return createPageService({
    pages: {
      shell: { groups: [], filters: [], exports: [], csv: true },
      pages: [
        page("overview", { sections: [{ blocks }] }),
        page(OPEN, entity),
        page("closed/list", { audience }),
        page("open/list"),
        page(CLOSED, {
          ...entity,
          audience,
          subpages: ["closed/[store]/usage"],
        }),
        // Open to everyone on its own, and only with its parent.
        page("closed/[store]/usage", { ...entity, parent: CLOSED }),
      ],
      actions: [],
      record_types: [],
      goals: [],
    } as unknown as PageCatalog,
    // It gives no snapshot, so a limited figure cannot be decided.
    pool: { query: () => Promise.resolve({ rows: [{ dataset: "sales" }] }) },
    authorizer,
    catalog: {
      names: () => ["sales"],
      attributes: () => Promise.resolve({}),
      rowRules: () => [],
    },
    catalogService: {
      catalogTree: () => Promise.resolve({ domains: [] }),
      pageMetricDescriptors: () => Promise.resolve({}),
      drawnMetrics: () => Promise.resolve({}),
      pageDescriptions: () => Promise.resolve({ metrics: {}, dimensions: {} }),
      pageDataFreshness: () => Promise.resolve({}),
    },
    audit,
    logger: { warn: () => undefined },
  } as unknown as Parameters<typeof createPageService>[0]);
}

const rows = "stores.store";
const custom = { script: "/custom/list.js", datasets: ["sales"] };
/** A block with the link, and the same block as its page file has it without. */
const KINDS: [string, object, object][] = [
  [
    "a tile's number",
    {
      kpi_tiles: {
        metrics: [
          {
            ...sales,
            link: { page: "closed/list", title: "closed", filters: {} },
          },
        ],
      },
    },
    { kpi_tiles: { metrics: [sales] } },
  ],
  [
    "a table's rows",
    { table: { rows, columns: [sales], link: CLOSED } },
    { table: { rows, columns: [sales], keyed: "model" } },
  ],
  [
    "one of a table's splits",
    {
      table: {
        rows,
        columns: [sales],
        splits: [
          { rows, link: CLOSED },
          { rows: "stores.id", link: OPEN },
        ],
      },
    },
    {
      table: {
        rows,
        columns: [sales],
        splits: [{ rows }, { rows: "stores.id", link: OPEN }],
      },
    },
  ],
  [
    "a table's column, with the key it is opened by",
    {
      table: {
        rows: "orders.id",
        columns: [{ dimension: "stores.name", link: CLOSED, key: rows }, sales],
      },
    },
    {
      table: {
        rows: "orders.id",
        columns: [{ dimension: "stores.name", key: rows }, sales],
      },
    },
  ],
  [
    "a map's points",
    { map: { points: rows, metric: sales, link: CLOSED } },
    { map: { points: rows, metric: sales } },
  ],
  ["a script's page", { custom: { ...custom, link: CLOSED } }, { custom }],
  [
    "one of a script's pages",
    { custom: { ...custom, links: [CLOSED, OPEN] } },
    { custom: { ...custom, links: [OPEN] } },
  ],
  [
    "all of a script's pages",
    { custom: { ...custom, link: OPEN, links: [CLOSED] } },
    { custom: { ...custom, link: OPEN } },
  ],
  [
    "a text, whose words stay",
    {
      prose: {
        text: "- [What is\n  closed?](/pages/closed/list)\n- [Which stores?](/pages/open/list)",
      },
    },
    {
      prose: {
        text: "- What is\n  closed?\n- [Which stores?](/pages/open/list)",
      },
    },
  ],
  [
    "a sub page whose parent is closed",
    { table: { rows, columns: [sales], link: "closed/[store]/usage" } },
    { table: { rows, columns: [sales], keyed: "model" } },
  ],
];

/** What was read, without the name the api gives a table with splits. */
const unnamed = (read: unknown) =>
  JSON.parse(JSON.stringify(read), (key, value: unknown) =>
    key === "split_key" ? undefined : value,
  ) as unknown;

it.each(KINDS)(
  "leaves out the link of %s to a page the reader may not open, and keeps the block",
  async (_kind, linked, plain) => {
    const pages = service([linked]);
    const read = async (who: Principal) =>
      unnamed([
        (await pages.getPage(who, "overview")).sections,
        (await pages.linkPages(who)).find(({ path }) => path === "overview")
          ?.sections,
      ]);
    const without = [{ blocks: [plain] }];
    expect(await read(reader("viewer"))).toEqual([without, without]);
    const whole = [{ blocks: [linked] }];
    expect(await read(reader("finance"))).toEqual([whole, whole]);
  },
);

it("names no linked page at all when what the reader may have cannot be decided", async () => {
  const pages = service([
    { trend: { metrics: [limited] } },
    ...KINDS.map(([, linked]) => linked),
  ]);
  const links = await pages.linkPages(reader("viewer"));
  const shown = links.find(({ path }) => path === "overview")?.sections;
  expect(unnamed(shown)).toEqual([
    {
      blocks: KINDS.map(
        ([, , plain]): unknown =>
          JSON.parse(JSON.stringify(plain), (key, value: unknown) =>
            key === "link" || key === "links"
              ? undefined
              : key === "text" && typeof value === "string"
                ? value.replace(/\[([^\]]*)\]\(\/pages\/[^)]*\)/gu, "$1")
                : value,
          ) as unknown,
      ),
    },
  ]);
});

it("leaves out a text that links a metric of a dataset the reader may not see, whatever the build lists", async () => {
  const text = (href: string) => ({
    prose: { text: `See [SECRET](${href}).` },
  });
  const open = {
    prose: { text: "See [net](/catalog/metrics/sales/net_sales)." },
  };
  const pages = service([
    text("/catalog/metrics/finance/margin"),
    text("/catalog/metrics/finance/margin/values"),
    text("https://example.com/catalog/metrics/finance/margin"),
    open,
  ]);
  const read = await pages.getPage(reader("viewer"), "overview");
  expect(unnamed(read.sections)).toEqual([{ blocks: [open] }]);
  expect(JSON.stringify(read)).not.toMatch(/SECRET|margin/u);
});

// Two readers of one page see the same numbers: a link also says what the rows of
// its table are, so a table that loses one is still grouped as with it.
const TABLES: [string, object][] = [
  ["rows that are the linked page's key", { rows, link: CLOSED }],
  [
    "rows that are its key by another name",
    { rows: "orders.store_id", link: CLOSED },
  ],
  [
    "rows that open by their model's key",
    { rows: "stores.name", link: CLOSED },
  ],
  [
    "a column that opens by the rows, by another name",
    {
      rows: "orders.store_id",
      columns: [
        { dimension: "orders.city", link: CLOSED, key: "orders.store_id" },
        sales,
      ],
      actions: ["note"],
    },
  ],
  [
    "a column that opens by a key of its own",
    {
      rows: "orders.city",
      columns: [{ dimension: "orders.name", link: CLOSED, key: rows }, sales],
    },
  ],
];
it.each(TABLES)(
  "reads the same rows for %s, whoever may open the page",
  async (_kind, table) => {
    const pages = service([{ table: { columns: [sales], ...table } }]);
    const aql = async (who: Principal, entity: boolean) => {
      const { sections } = await pages.getPage(who, "overview");
      const inputs = sections[0]?.blocks[0]?.table;
      if (inputs === undefined) throw new Error("no table");
      expect(JSON.stringify(inputs).includes("closed")).toBe(
        who.roles.includes("finance"),
      );
      const field = (name: string, primary_key = false) => ({
        name,
        primary_key,
      });
      return tableQuery(
        inputs,
        {
          models: [
            { name: "stores", fields: [field("store", true), field("name")] },
            {
              name: "orders",
              fields: [
                field("id", true),
                field("store_id"),
                field("city"),
                field("name"),
              ],
            },
          ],
          dimensions: [],
        },
        {
          entity,
          anonymous: false,
          date: null,
          range: { start: "2026-12-01", end: "2026-12-31" },
        },
      )?.aql;
    };
    for (const entity of [false, true]) {
      const whole = await aql(reader("finance"), entity);
      expect(whole).toBeDefined();
      expect(await aql(reader("viewer"), entity)).toBe(whole);
    }
  },
);
