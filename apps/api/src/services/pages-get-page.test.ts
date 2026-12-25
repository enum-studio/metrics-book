import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { pageFilters } from "@metrics-book/charts/page-filters";
import { afterEach, expect, it } from "vitest";
import type { Authorizer } from "../access/authorize.js";
import type { PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import type { EntityKey, EntityLookup } from "./entity-lookup.js";
import { createPageExports } from "./page-exports.js";
import { createPageMarkdown } from "./page-markdown.js";
import { createPageService } from "./pages.js";
import { DEFAULT_UI } from "./ui.js";
import { FILL_LAYOUT, STANDARD_LAYOUT } from "../../test/page-layouts.js";

// The authorizer sends every question a request asks in one turn of the event
// loop as one Cerbos check (access/authorize.ts). These tests record the turn
// each question is asked in, so "the same turn" is "the same check".

// Every number is the same, so only the blocks and their words can differ.
const markdownDeps = {
  ui: DEFAULT_UI,
  brand: DEFAULT_NUMBER_BRAND,
  queries: {
    weekStarts: "monday",
    queryDataset: () =>
      Promise.resolve({
        result_id: "result",
        total_rows: 1,
        next_cursor: null,
        columns: [],
        result: { fields: ["value"], records: [["1"]] },
        has_more: false,
        warnings: [],
      }),
  },
  catalog: {
    getMetric: (_who: Principal, { name }: { name: string }) =>
      Promise.resolve({
        id: `metric:${name}`,
        name,
        label: name,
        dataset: name.split(".")[0],
        definition: "Sales.",
        format: "0",
        values: { date: null, periods: [], breakdowns: {} },
        where_it_sits: { parent: null, siblings: [], children: [] },
      }),
    metricEdges: () => Promise.resolve([]),
    getDataset: () => Promise.resolve({ dimensions: [], metrics: [] }),
  },
  records: {},
  alerts: {},
} as unknown as Parameters<typeof createPageMarkdown>[0];

const person = {
  kind: "person",
  id: "u1",
  roles: ["viewer"],
  attributes: {},
  via: "browser",
  client_id: null,
} satisfies Principal;

// Only the fields getPage reads; the schema is proved in page-catalog.test.ts.
const overview = {
  filters: [] as string[],
  path: "overview",
  title: "Overview",
  kind: "dashboard",
  layout_definition: STANDARD_LAYOUT,
  parameter: null,
  parent: null,
  subpages: [],
  audience: "everyone",
  exports: ["markdown"],
  sections: [],
  about: [
    [
      {
        section: "question",
        name: "Question",
        origin: "core",
        text: "Who buys again?",
      },
    ],
    // A section the project added stands in a row of its own.
    [
      {
        section: "agenda_item",
        name: "Agenda item",
        origin: "project",
        text: "Monday meeting",
      },
    ],
  ],
};

const product = {
  ...overview,
  path: "products/[product]",
  title: "Product",
  header: {
    dataset: "sales",
    status: "products.stage",
    facts: [
      { dimension: "products.brand", label: "Brand" },
      { dataset: "profit", metric: "margin" },
    ],
  },
  parameter: "product",
  dimension: "products.product",
  entity_datasets: ["profit", "sales"],
  entity_label: {
    dimension: "products.title",
    dataset: "sales",
    datasets: ["sales"],
  },
};

const store = {
  ...overview,
  path: "stores/[store]",
  parameter: "store",
  dimension: "stores.store",
  entity_datasets: ["sales"],
  subpages: ["stores/[store]/usage"],
};
const usage = {
  ...overview,
  path: "stores/[store]/usage",
  parameter: "store",
  dimension: "stores.store",
  entity_datasets: ["sales"],
  parent: "stores/[store]",
};

// Three filters: one shown, one needed, one plain.
const customers = {
  ...overview,
  path: "customers",
  layout: "fill",
  layout_definition: FILL_LAYOUT,
  filters: ["market", "customer", "channel"],
  filter_options: {
    market: { show: "always" },
    customer: { needed: "one", datasets: ["profit", "sales"] },
  },
};
const FILTERS = ["market", "customer", "channel", "tier"].map((name) => ({
  name,
  kind: "dimension",
  dimension: `orders.${name}`,
}));

const CALENDAR = [
  { name: "dates", kind: "period", default: "year_to_date" },
  { name: "against", kind: "compare", default: "prior_year" },
  { name: "other_dates", kind: "period" },
  { name: "other_against", kind: "compare" },
];

/** One action of the project, as the build writes it. */
const CLOSE = {
  name: "close",
  label: "Close",
  entity: "order",
  fields: [],
  roles: ["viewer"],
  target: { records: "note" },
};

let ticking = false;
/** What the page read asked `drawnMetrics` for, and whether it fails. */
const drawnAsked: string[][] = [];
let drawnFails = false;
afterEach(() => {
  ticking = false;
  drawnAsked.length = 0;
  drawnFails = false;
});

function service(
  refused: ReadonlySet<string> = new Set(),
  failing: ReadonlySet<string> = new Set(),
  actions: unknown[] = [CLOSE],
  sections: unknown[] = [],
  customerSections: unknown[] = [],
  customerDefault?: string,
  /** The datasets a row rule protects; given, the pool takes snapshots too. */
  ruled?: ReadonlySet<string>,
  figureNameMetrics?: Record<string, string[]>,
  {
    filters = [],
    header,
    valueNames,
    entities,
    pageActions,
    pickOne,
  }: {
    /** The shell filter that says `pick: one`. */
    pickOne?: string;
    filters?: string[];
    header?: object;
    valueNames?: PageCatalog["value_names"];
    /** Whether the reader sees an entity page's key; without it any key opens. */
    entities?: EntityLookup;
    /** What the overview's file lists under its own `actions`. */
    pageActions?: string[];
  } = {},
) {
  const warned: string[] = [];
  let turn = 0;
  ticking = true;
  const tick = () => {
    turn++;
    if (ticking) setImmediate(tick);
  };
  setImmediate(tick);
  const asked: { kind: string; action: string; turn: number }[] = [];
  const authorizer = {
    authorize: (
      _who: Principal,
      action: string | Record<string, readonly string[]>,
      resources: { kind: string; id: string }[],
    ) => {
      // One word for all, or the words for each kind of resource.
      const wordsOf = (kind: string) =>
        typeof action === "string" ? [action] : (action[kind] ?? []);
      for (const { kind } of resources)
        for (const word of wordsOf(kind))
          asked.push({ kind, action: word, turn });
      // An answer arrives in a later turn, as Cerbos's does.
      return new Promise<boolean[]>((resolve, reject) =>
        setImmediate(() => {
          if (resources.some(({ kind }) => failing.has(kind)))
            reject(new Error("Cerbos could not answer"));
          else
            resolve(
              resources.map(
                ({ kind, id }) =>
                  !refused.has(id) &&
                  !wordsOf(kind).some((word) => refused.has(`${word} ${id}`)),
              ),
            );
        }),
      );
    },
  } as unknown as Authorizer;
  const audit: AuditLog = { record: () => Promise.resolve() };
  const pages = {
    shell: {
      groups: [],
      filters: [...FILTERS, ...CALENDAR]
        .map((filter) =>
          customerDefault !== undefined && filter.name === "customer"
            ? { ...filter, default: customerDefault }
            : filter,
        )
        .map((filter) =>
          filter.name === pickOne ? { ...filter, pick: "one" } : filter,
        ),
      exports: [],
      csv: true,
    },
    pages: [
      {
        ...overview,
        sections,
        filters,
        ...(pageActions && { actions: pageActions }),
      },
      header === undefined
        ? product
        : { ...product, sections, filters, header },
      store,
      usage,
      { ...customers, sections: customerSections },
    ],
    actions,
    record_types: [],
    figure_name_metrics: figureNameMetrics,
    value_names: valueNames,
    goals: [],
  } as unknown as PageCatalog;
  const pageService = createPageService({
    pages,
    pool: {
      query: () => Promise.resolve({ rows: [{ dataset: "sales" }] }),
      ...(ruled && {
        connect: () =>
          Promise.resolve({
            query: () => Promise.resolve({ rows: [] }),
            release: () => undefined,
          }),
      }),
    },
    authorizer,
    catalog: {
      names: () => ["profit", "sales"],
      attributes: () => Promise.resolve({}),
      rowRules: (name: string) => (ruled?.has(name) ? [{}] : []),
    },
    catalogService: {
      catalogTree: () => Promise.resolve({ domains: [] }),
      pageMetricDescriptors: () => Promise.resolve({}),
      drawnMetrics: (_principal: Principal, names: string[]) => {
        drawnAsked.push([...names]);
        return drawnFails
          ? Promise.reject(new Error("Cerbos could not answer"))
          : Promise.resolve(
              Object.fromEntries(
                names.map((name) => [
                  name,
                  { label: name, text: "", format: null, tags: [] },
                ]),
              ),
            );
      },
      pageDescriptions: () => Promise.resolve({ metrics: {}, dimensions: {} }),
      pageDataFreshness: () => Promise.resolve({}),
    },
    audit,
    logger: { warn: (message: string) => warned.push(message) },
    ...(entities && { entities }),
  } as unknown as Parameters<typeof createPageService>[0]);
  return { pageService, asked, warned };
}

it("leaves limited figures out of the page links when they cannot be decided, and refuses a caller that takes a block by its place", async () => {
  // This pool gives no snapshot, so the figure's field has no tags to read.
  const whole = { dataset: "sales", metric: "net_sales" };
  const trend = { trend: { metrics: [whole] } };
  const where = [
    { field: "orders.channel", label: "Channel", values: ["web"] },
  ];
  const limited = { ...whole, label: "Web", where };
  const { pageService, warned } = service(
    new Set(),
    new Set(),
    [],
    [{ blocks: [{ kpi_tiles: { metrics: [limited] } }, trend] }],
  );
  const links = await pageService.linkPages(person);
  expect(links.find(({ path }) => path === "overview")?.sections).toEqual([
    { blocks: [trend] },
  ]);
  expect(warned).toEqual(["limited figures left out of the page links"]);
  // Place 0.0 would now be the trend.
  await expect(
    pageService.linkPages(person, undefined, true),
  ).rejects.toMatchObject({ status: 503 });
});

it("keeps authored labels on page links, individual pages and exports when inferred labels are unavailable", async () => {
  const refs = [
    { dataset: "sales", metric: "orders" },
    { dataset: "sales", metric: "sales", label: "Own" },
  ];
  const sections = [{ blocks: [{ kpi_tiles: { metrics: refs } }] }];
  const { pageService, warned } = service(
    undefined,
    undefined,
    [],
    sections,
    [],
    undefined,
    undefined,
    { overview: ["sales.orders"] },
  );
  const pages = await pageService.linkPages(person);
  expect(pages.find(({ path }) => path === "overview")?.sections).toEqual(
    sections,
  );
  expect((await pageService.getPage(person, "overview")).sections).toEqual(
    sections,
  );
  const printed = await pageService.getPage(
    {
      ...person,
      page_export: {
        id: "print",
        catalog_datasets: ["sales"],
        query_datasets: ["sales"],
        row_scopes: {},
        alert_sources: {},
        record_sources: {},
        alert_rules: [],
        conditions: [],
        filters: [],
        reference_date: "2026-12-01",
        format: "pdf",
      },
    },
    "overview",
  );
  expect(printed.sections).toEqual(sections);
  expect(warned).toEqual(
    Array<string>(3).fill("inferred figure labels unavailable"),
  );
});

it("says what a page's names mean to the person reading it, and to nobody in their place", async () => {
  const metrics = [{ dataset: "sales", metric: "net_sales" }];
  const { pageService } = service(
    undefined,
    undefined,
    [],
    [
      {
        blocks: [
          { kpi_tiles: { metrics } },
          { table: { rows: "products.product", metrics } },
        ],
      },
    ],
  );
  const said = async (principal: Principal) =>
    (await pageService.getPage(principal, "overview")).descriptions;
  expect(await said(person)).toEqual({
    viewer: "person:u1",
    metrics: {},
    dimensions: {},
  });
  expect(
    await said({ ...person, kind: "service_account", via: "api" }),
  ).toBeUndefined();
  expect(
    await said({
      ...person,
      impersonation: {
        id: "i1",
        actor_person_id: "admin",
        actor_session_id: "s1",
        expires_at: "2099-01-01T00:00:00.000Z",
      },
    }),
  ).toBeUndefined();
});

it.each(["display", "plan"] as const)(
  "omits unusable tables and their split metadata in the %s answer",
  async (mode) => {
    const rows = { rows: "orders.id", dataset: "sales" };
    const closed = {
      rows: "invoices.id",
      dataset: "profit",
      link: "invoices/[id]",
    };
    const { pageService } = service(
      new Set(["query profit"]),
      new Set(),
      [],
      [
        {
          blocks: [
            {
              table: {
                ...rows,
                columns: [{ metric: "margin", dataset: "profit" }],
                sort: "margin",
              },
            },
            {
              table: {
                ...closed,
                splits: [closed, { ...closed, rows: "invoices.day" }],
              },
            },
            { table: { ...rows, splits: [rows, closed] } },
          ],
        },
      ],
    );
    const answer = await pageService.getPage(
      person,
      "overview",
      undefined,
      mode,
    );
    expect(answer.sections).toEqual([
      {
        blocks: [
          {
            table: { ...rows, splits: [rows], split_key: "table.orders.id.by" },
          },
        ],
      },
    ]);
    expect(JSON.stringify(answer)).not.toMatch(/invoices|margin/);
  },
);

it.each(["display", "plan"] as const)(
  "offers periods only for visible dated queries in the %s answer",
  async (mode) => {
    const rows = { rows: "orders.country", dataset: "sales", dates: "rows" };
    const splits = [rows, { ...rows, rows: "orders.channel" }];
    const columns = [
      { metric: "sold", dataset: "sales" },
      { metric: "margin", dataset: "profit", follows_period: true },
    ];
    const table = { ...rows, columns, splits };
    const filters = ["market", "dates", "against"];
    const read = (deny: boolean, other: object[] = [], shown = table) =>
      service(
        new Set(deny ? ["query profit"] : []),
        new Set(),
        [],
        [{ blocks: [{ table: shown }, ...other] }],
        [],
        undefined,
        undefined,
        undefined,
        { filters },
      ).pageService.getPage(person, "overview", undefined, mode);
    const limited = await read(true);
    expect(limited.filters).toEqual(["market"]);
    expect(limited.sections[0]?.blocks[0]?.table).toMatchObject({
      dates: "all",
      splits: splits.map((split) => ({ ...split, dates: "all" })),
      columns: [columns[0]],
    });
    expect(limited.filter_definitions).toEqual([FILTERS[0], ...CALENDAR]);
    expect((await read(false)).filters).toEqual(filters);
    const drawing = await read(true, [{ custom: { period: false } }], {
      ...table,
      columns: columns.slice(1),
    });
    expect(drawing.filters).toEqual(["market"]);
    expect(drawing.sections[0]?.blocks).toEqual([
      { custom: { period: false, dates: "own" } },
    ]);
    const whole = { ...rows, columns: [columns[0]], draw: "own" };
    const drawn = (inputs: object) =>
      read(true, [{ table: { ...whole, ...inputs } }], {
        ...table,
        columns: columns.slice(1),
      });
    expect((await drawn({ period: false })).filters).toEqual(["market"]);
    expect((await drawn({})).filters).toEqual(filters);
    for (const other of [
      { trend: { metrics: [columns[0]] } },
      { areas: {} },
      { prose: { draw: "note" } },
    ])
      expect((await read(true, [other])).filters).toEqual(filters);
    expect((await read(true, [{ prose: {} }])).filters).toEqual(["market"]);
  },
);

it("keeps declared controls when a dated metric becomes the first visible one", async () => {
  const undated = { dataset: "sales", metric: "stock" };
  const dated = { dataset: "sales", metric: "sold", follows_period: true };
  const read = (limited: boolean, filters: string[]) => {
    const where = [
      { field: "orders.channel", label: "Channel", values: ["web"] },
    ];
    const table = {
      rows: "orders.country",
      dataset: "sales",
      dates: "all",
      columns: [limited ? { ...undated, where } : undated, dated],
    };
    return service(
      new Set(),
      new Set(),
      [],
      [{ blocks: [{ table }] }],
      [],
      undefined,
      new Set(["sales"]),
      undefined,
      { filters },
    ).pageService.getPage(person, "overview");
  };
  const filters = ["dates", "against"];
  expect((await read(false, filters)).filters).toEqual([]);
  const limited = await read(true, filters);
  expect(limited.filters).toEqual(filters);
  expect(limited.sections[0]?.blocks[0]?.table).toEqual({
    rows: "orders.country",
    dataset: "sales",
    columns: [dated],
  });
  expect((await read(true, [])).filters).toEqual([]);
});

it("asks the page and the reader's datasets and actions in one check", async () => {
  const { pageService, asked } = service();
  await pageService.getPage(person, "overview");
  const page = asked.filter(({ kind }) => kind === "page");
  const rest = asked.filter(({ kind }) => kind !== "page");
  expect(page).toHaveLength(1);
  expect(rest.map(({ kind, action }) => `${kind}:${action}`).sort()).toEqual([
    "action:run",
    "dataset:describe",
    "dataset:describe",
    "dataset:query",
    "dataset:query",
  ]);
  expect(new Set(asked.map(({ turn }) => turn))).toEqual(
    new Set([page[0]?.turn]),
  );
});

it("answers a refused page as missing though the questions asked with it failed", async () => {
  const { pageService } = service(
    new Set(["page:overview"]),
    new Set(["dataset", "action"]),
  );
  await expect(pageService.getPage(person, "overview")).rejects.toMatchObject({
    status: 404,
    code: "page_not_found",
  });
});

it("decides a report preview's page before it asks about any dataset", async () => {
  const { pageService, asked } = service(new Set(["page:overview"]));
  const observed: string[][] = [];
  const preview = {
    ...person,
    observePreviewCatalog: (datasets: string[]) => {
      observed.push(datasets);
      return Promise.resolve();
    },
  } satisfies Principal;
  await expect(pageService.getPage(preview, "overview")).rejects.toMatchObject({
    status: 404,
  });
  expect(asked.map(({ kind }) => kind)).toEqual(["page"]);
  expect(observed).toEqual([]);
});

it("answers a refused page as missing when an action cannot be asked about, with nothing else asked", async () => {
  // An action without a target cannot become a resource (actionResource).
  const { pageService, asked } = service(
    new Set(["page:overview"]),
    new Set(),
    [{ ...CLOSE, target: undefined }],
  );
  await expect(pageService.getPage(person, "overview")).rejects.toMatchObject({
    status: 404,
    code: "page_not_found",
  });
  expect(asked.map(({ kind }) => kind)).toEqual(["page"]);
});

it("decides a page export's page before it asks about any dataset", async () => {
  const { pageService, asked } = service(new Set(["page:overview"]));
  const exporting = {
    ...person,
    page_export: {},
  } as unknown as Principal;
  await expect(
    pageService.getPage(exporting, "overview"),
  ).rejects.toMatchObject({ status: 404 });
  expect(asked.map(({ kind }) => kind)).toEqual(["page"]);
});

it("prints a block without the figures its reader may not have, and never one the export did not pin", async () => {
  const sales = { dataset: "sales", metric: "net_sales" };
  const profit = { dataset: "profit", metric: "margin" };
  const where = [
    { field: "orders.channel", label: "Channel", values: ["web"] },
  ];
  const trend = { trend: { metrics: [sales] } };
  // Its order names values a row rule may keep from the reader.
  const split = { by: "orders.channel", label: "Channel", order: ["web"] };
  const hint = {
    hint: "Margin after costs.",
    hint_metrics: [{ dataset: "profit", metric: "margin" }],
  };
  const read = async (refused: string[], session: object) => {
    const { pageService } = service(
      new Set(refused),
      new Set(),
      [],
      [
        {
          ...hint,
          // A row rule keeps the limited figure from every reader of it.
          blocks: [
            {
              kpi_tiles: {
                metrics: [
                  { ...sales, breakdown: split },
                  { ...profit, where },
                ],
              },
            },
            { kpi_tiles: { metrics: [sales, profit] } },
            trend,
          ],
        },
      ],
      [],
      undefined,
      new Set(["profit"]),
    );
    return (await pageService.getPage({ ...person, ...session }, "overview"))
      .sections;
  };
  const pinned = (...datasets: string[]) => ({
    page_export: {
      catalog_datasets: datasets,
      query_datasets: datasets,
      row_scopes: {},
      alert_sources: {},
      record_sources: {},
      alert_rules: [],
      conditions: [],
      filters: [],
      format: "pdf",
    },
  });
  const tiles = {
    kpi_tiles: {
      metrics: [{ ...sales, breakdown: { ...split, order: [] } }],
    },
  };
  const both = { kpi_tiles: { metrics: [sales, profit] } };
  const printed = { trend: { ...trend.trend, annotation_metrics: [] } };
  expect(await read([], {})).toEqual([
    { hint: hint.hint, blocks: [tiles, both, trend] },
  ]);
  expect(await read([], pinned("sales", "profit"))).toEqual([
    { hint: hint.hint, blocks: [tiles, both, printed] },
  ]);
  // The figure's dataset is not pinned: the rest of its block still prints,
  // and a hint that links the dataset does not.
  expect(await read([], pinned("sales"))).toEqual([
    { blocks: [tiles, printed] },
  ]);
  expect(await read([], pinned())).toEqual([]);
  // On screen this reader has neither block, so the print has neither.
  expect(await read(["profit"], {})).toEqual([{ blocks: [trend] }]);
  expect(await read(["profit"], pinned("sales", "profit"))).toEqual([
    { blocks: [printed] },
  ]);
  expect(await read(["profit"], pinned("sales"))).toEqual([
    { blocks: [printed] },
  ]);
});

it("names where an entity page's entities are read: the label's dataset, else another the reader may query", async () => {
  const parameter = {
    name: "product",
    dimension: "products.product",
    value: "SKU-1",
  };
  const answer = async (refused: string[]) =>
    (
      await service(new Set(refused)).pageService.getPage(
        person,
        "products/SKU-1",
      )
    ).parameter;
  expect(await answer([])).toEqual({
    ...parameter,
    choices: { dataset: "sales", label: "products.title" },
  });
  expect(await answer(["sales"])).toEqual({
    ...parameter,
    // It holds the products but not their title, so it names no title.
    choices: { dataset: "profit", label: null },
  });
  // Nothing to choose from where no dataset that holds them is the reader's.
  expect(await answer(["sales", "profit"])).toEqual(parameter);
});

it("keeps a record-only dataset out of a print's groupings and value names", async () => {
  const first = { dataset: "sales", rows: "products.brand" };
  const selected = { dataset: "profit", rows: "products.category" };
  const table = { ...first, splits: [first, selected] };
  const names = { gift: "Gifts" };
  const { pageService } = service(
    new Set(),
    new Set(),
    [],
    [{ blocks: [{ table }] }],
    [],
    undefined,
    undefined,
    undefined,
    {
      valueNames: [first, selected].map(({ dataset, rows }) => ({
        field: rows,
        datasets: [dataset],
        names,
      })),
    },
  );
  const print = await pageService.getPage(
    {
      ...person,
      page_export: {
        id: "print",
        reference_date: "2026-12-16",
        format: "pdf",
        catalog_datasets: ["profit", "sales"],
        query_datasets: ["profit"],
        record_sources: { order_note: ["sales"] },
        row_scopes: {},
        alert_sources: {},
        alert_rules: [],
        conditions: [],
        filters: [],
      },
    },
    "overview",
  );
  expect(print.value_names).toEqual({ [selected.rows]: { names } });
  expect(print.sections[0]?.blocks[0]?.table).toEqual({
    ...selected,
    splits: [selected],
    split_key: "table.print.0.0.by",
  });
});

it("names an export's entity from the export's own datasets, not those its notes are from", async () => {
  const answer = async (datasets: string[]) =>
    (
      await service().pageService.getPage(
        {
          ...person,
          page_export: {
            id: "00000000-0000-4000-8000-000000000001",
            reference_date: "2026-12-16",
            catalog_datasets: ["profit", "sales"],
            query_datasets: datasets,
            row_scopes: {},
            alert_sources: {},
            record_sources: { order_note: ["sales"] },
            alert_rules: [],
            conditions: [],
            filters: [],
            format: "pdf",
          },
        },
        "products/SKU-1",
      )
    ).parameter?.choices;
  expect(await answer(["profit", "sales"])).toEqual({
    dataset: "sales",
    label: "products.title",
  });
  expect(await answer(["profit"])).toEqual({ dataset: "profit", label: null });
  expect(await answer([])).toBeUndefined();
});

it.each(["display", "plan"] as const)(
  "keeps controls for a visible dated header over an all-date table in %s",
  async (mode) => {
    const filters = ["dates", "against"];
    const read = (dated: boolean, deny = false) => {
      const table = { rows: "products.id", dataset: "sales", dates: "all" };
      const header = {
        ...product.header,
        facts: [
          { dimension: "products.brand", label: "Brand" },
          { dataset: "profit", metric: "margin", follows_period: dated },
        ],
      };
      return service(
        new Set(deny ? ["query profit"] : []),
        new Set(),
        [],
        [{ blocks: [{ table }] }],
        [],
        undefined,
        undefined,
        undefined,
        { filters, header },
      ).pageService.getPage(person, "products/SKU-1", undefined, mode);
    };
    expect((await read(true)).filters).toEqual(filters);
    expect((await read(false)).filters).toEqual([]);
    const restricted = await read(true, true);
    expect(restricted.filters).toEqual([]);
    expect(restricted.header?.facts).toEqual([product.header.facts[0]]);
  },
);

it("says of an entity only what its reader may query", async () => {
  const header = async (refused: string[]) =>
    (
      await service(new Set(refused)).pageService.getPage(
        person,
        "products/SKU-1",
      )
    ).header;
  expect(await header([])).toEqual(product.header);
  // The metric's dataset is not theirs: the fact goes, the line stays.
  for (const refused of ["profit", "query profit"])
    expect(await header([refused])).toEqual({
      ...product.header,
      facts: [{ dimension: "products.brand", label: "Brand" }],
    });
  // The line's own dataset is not theirs: neither its fields nor its words.
  for (const refused of ["sales", "query sales"])
    expect(await header([refused])).toBeUndefined();
});

it("names the page that lists an entity page's entities, where its reader may open it", async () => {
  const listing = [
    { blocks: [{ table: { metrics: [], link: "products/[product]" } }] },
  ];
  const list = async (refused: string[], session: object = {}) =>
    (
      await service(
        new Set(refused),
        new Set(),
        [],
        listing,
        listing,
      ).pageService.getPage({ ...person, ...session }, "products/SKU-1")
    ).list;
  expect(await list([])).toEqual({ path: "overview", title: "Overview" });
  expect(await list(["page:overview"])).toEqual({
    path: "customers",
    title: "Overview",
  });
  expect(await list(["page:overview", "page:customers"])).toBeUndefined();
  // A picture has nothing to press.
  expect(
    await list([], { observePreviewCatalog: () => Promise.resolve() }),
  ).toBeUndefined();
});

it("asks whether the reader may query an entity page's datasets in the page's one check", async () => {
  const { pageService, asked } = service(new Set(), new Set(), []);
  await pageService.getPage(person, "products/SKU-1");
  expect(asked.filter(({ action }) => action === "query")).toHaveLength(2);
  expect(new Set(asked.map(({ turn }) => turn)).size).toBe(1);
});

it("reads an entity page for a key that holds a colon, a slash and a space", async () => {
  const { pageService } = service();
  const key = "AE:12/3 b";
  // As withParameter and the web app's links write the path.
  for (const path of ["stores/AE:12%2F3 b", "stores/AE:12%2F3 b/usage"])
    await expect(pageService.resolvePage(person, path)).resolves.toMatchObject({
      value: key,
    });
  const page = await pageService.getPage(person, "stores/AE:12%2F3 b");
  expect(page.family?.tabs.map((tab) => tab.path)).toEqual([
    "stores/AE:12%2F3 b",
    "stores/AE:12%2F3 b/usage",
  ]);
  // A deeper address that names no page is still not found.
  await expect(
    pageService.resolvePage(person, "stores/AE:12/3 b"),
  ).rejects.toMatchObject({ status: 404 });
});

it("keeps hidden calendar defaults for reads and exports without accepting hidden filter values", async () => {
  const { pageService } = service();
  const page = await pageService.getPage(person, "overview");
  expect(page.filters).toEqual([]);
  expect(page.filter_definitions).toEqual(CALENDAR);
  const applied = pageFilters(
    page.filter_definitions ?? [],
    { dates: "last_month", against: "none", customer: "other" },
    { today: "2026-12-16", weekStarts: "monday", shown: page.filters },
  );
  expect(applied.range).toEqual({ start: "2026-01-01", end: "2026-12-16" });
  expect(applied.comparison).toEqual({
    start: "2025-01-01",
    end: "2025-12-15",
  });
  expect(applied.input.filters).toEqual([]);
});

it("says which of a page's filters are shown or needed, and where a needed one's values are", async () => {
  const answer = async (refused: string[]) => {
    const { pageService } = service(new Set(refused));
    const page = await pageService.getPage(person, "customers");
    // The catalog's own key stays inside; the definitions say it all.
    expect(page).not.toHaveProperty("filter_options");
    return page.filter_definitions;
  };
  const [market, customer, channel] = FILTERS;
  const needed = { ...customer, needed: "one" };
  expect(await answer([])).toEqual([
    { ...market, show: "always" },
    { ...needed, choices: { dataset: "profit" } },
    channel,
    ...CALENDAR,
  ]);
  expect((await answer(["profit"]))?.[1]).toEqual({
    ...needed,
    choices: { dataset: "sales" },
  });
  // One the page reads comes before another that holds the values.
  const { pageService: reading } = service(
    new Set(),
    new Set(),
    [],
    [],
    [{ blocks: [{ kpi_tiles: { metrics: [{ dataset: "sales" }] } }] }],
  );
  expect(
    (await reading.getPage(person, "customers")).filter_definitions?.[1],
  ).toMatchObject({ choices: { dataset: "sales" } });
  // No dataset the reader may not query is named, also where nothing else on
  // the page asks what they may query.
  expect((await answer(["profit", "sales"]))?.[1]).toEqual(needed);
  const { pageService: describing } = service(
    new Set(["query profit", "query sales"]),
    new Set(),
    [],
  );
  expect(
    (await describing.getPage(person, "customers")).filter_definitions?.[1],
  ).toEqual(needed);

  const { pageService } = service();
  const queryable = new Set(["sales"]);
  expect(pageService.neededFiltersOf("customers", queryable)).toEqual([
    { ...needed, choices: { dataset: "sales" } },
  ]);
  // One with a default is never open, so a read need not name it.
  const { pageService: opening } = service(
    new Set(),
    new Set(),
    [],
    [],
    [],
    "Acme",
  );
  expect(opening.neededFiltersOf("customers", queryable)).toEqual([]);
  expect(pageService.neededFiltersOf("overview", queryable)).toEqual([]);
  expect(pageService.neededFiltersOf("missing", queryable)).toEqual([]);
});

it("names a page's filters that take one value, for a list of pages", () => {
  const [market] = FILTERS;
  const queryable = new Set(["sales"]);
  const picking = () =>
    service(new Set(), new Set(), [], [], [], undefined, undefined, undefined, {
      pickOne: "market",
    }).pageService;
  expect(picking().pickOneFiltersOf("customers", queryable)).toEqual([
    { ...market, show: "always", pick: "one" },
  ]);
  // A page that does not list the filter has none to take a value.
  expect(picking().pickOneFiltersOf("overview", queryable)).toEqual([]);
  expect(picking().pickOneFiltersOf("missing", queryable)).toEqual([]);
  expect(
    service().pageService.pickOneFiltersOf("customers", queryable),
  ).toEqual([]);
});

it("says what a page is for to its reader, and to no print or preview of it", async () => {
  const { pageService } = service();
  const print = {
    catalog_datasets: [],
    query_datasets: [],
    row_scopes: {},
    alert_sources: {},
    record_sources: {},
    alert_rules: [],
    conditions: [],
    filters: [],
    format: "pdf",
  };
  const read = async (session: object) =>
    (await pageService.getPage({ ...person, ...session }, "overview")).about;
  expect(await read({})).toEqual(overview.about);
  expect(await read({ page_export: print })).toBeUndefined();
  expect(
    await read({ observePreviewCatalog: () => Promise.resolve() }),
  ).toBeUndefined();
});

it("says that a page's app fills the screen, and nothing on other pages", async () => {
  const { pageService } = service();
  const page = await pageService.getPage(person, "customers");
  expect(page.layout).toBe("fill");
  expect(await pageService.getPage(person, "overview")).not.toHaveProperty(
    "layout",
  );
});

it("lists the questions a page answers, not a project's own rows", () => {
  const { pageService } = service();
  expect(pageService.purposeOf("overview")).toEqual(["Who buys again?"]);
  expect(pageService.purposeOf("customers")).toEqual(["Who buys again?"]);
  expect(pageService.purposeOf("missing")).toBeNull();
});

const ref = (metric: string, dataset = "sales") => ({ dataset, metric });
const drawnPage = [
  {
    blocks: [
      // Not drawn: the page's own descriptors serve it.
      { kpi_tiles: { metrics: [ref("plain")] } },
      { kpi_tiles: { metrics: [ref("tile")], draw: "big" } },
      { equation: { metric: ref("eq"), draw: "bars" } },
      {
        custom: {
          script: "split",
          datasets: ["sales", "profit"],
          metrics: [ref("orders"), ref("margin", "profit")],
        },
      },
      // Names none, so it is told of none.
      { custom: { script: "bare", datasets: ["sales"] } },
    ],
  },
];
const printing = (format: "pdf" | "pptx") =>
  ({
    ...person,
    page_export: {
      id: "print",
      catalog_datasets: ["sales", "profit"],
      query_datasets: ["sales", "profit"],
      row_scopes: {},
      alert_sources: {},
      record_sources: {},
      alert_rules: [],
      conditions: [],
      filters: [],
      reference_date: "2026-12-01",
      format,
    },
  }) as Principal;

it("describes the metrics each drawn block names for the screen, an export and a stored preview, never for a plan", async () => {
  const { pageService } = service(undefined, undefined, [], drawnPage);
  const wanted = ["sales.tile", "sales.eq", "sales.orders", "profit.margin"];
  const screen = await pageService.getPage(person, "overview");
  expect(drawnAsked).toEqual([wanted]);
  expect(screen.drawn_metrics?.viewer).toBe("person:u1");
  expect(Object.keys(screen.drawn_metrics?.items ?? {})).toEqual(wanted);
  drawnAsked.length = 0;
  const printed = await pageService.getPage(printing("pdf"), "overview");
  expect(drawnAsked).toEqual([wanted]);
  expect(Object.keys(printed.drawn_metrics?.items ?? {})).toEqual(wanted);
  drawnAsked.length = 0;
  const planned = await pageService.getPage(
    person,
    "overview",
    undefined,
    "plan",
  );
  expect(drawnAsked).toEqual([]);
  expect(planned.drawn_metrics).toBeUndefined();
});

it("gives the page without a drawing's words, never undecided ones, when they cannot be decided", async () => {
  const { pageService, warned } = service(undefined, undefined, [], drawnPage);
  drawnFails = true;
  const answer = await pageService.getPage(person, "overview");
  expect(answer.drawn_metrics).toBeUndefined();
  expect(answer.sections).toHaveLength(1);
  expect(warned).toContain("a drawing's metric words are not decided");
});

it("asks nothing for a page that draws nothing", async () => {
  const { pageService } = service(
    undefined,
    undefined,
    [],
    [{ blocks: [{ kpi_tiles: { metrics: [ref("plain")] } }] }],
  );
  const answer = await pageService.getPage(person, "overview");
  expect(drawnAsked).toEqual([]);
  expect(answer.drawn_metrics).toBeUndefined();
});

/** A lookup that finds only these keys, and each key it was asked for. */
function lookup(keys: readonly string[]) {
  const asked: EntityKey[] = [];
  const entities: EntityLookup = (_principal, entity) => {
    asked.push(entity);
    return Promise.resolve(keys.includes(entity.value));
  };
  return { entities, asked };
}

/** A refusal as its bytes are made: every field it carries. */
const refusalOf = (error: unknown) =>
  error instanceof Error
    ? {
        ...Object.fromEntries(Object.entries(error)),
        name: error.name,
        message: error.message,
      }
    : error;

const entityService = (
  keys: readonly string[],
  refused: ReadonlySet<string> = new Set(),
) => {
  const found = lookup(keys);
  const { pageService } = service(
    refused,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { entities: found.entities },
  );
  return { pageService, asked: found.asked };
};

it("answers an entity page, its sub page and an export's key that no row has as a missing page", async () => {
  const { pageService, asked } = entityService(["SKU-1", "S-1"]);
  const missing = refusalOf(
    await pageService
      .getPage(person, "no/such")
      .catch((error: unknown) => error),
  );
  expect(missing).toMatchObject({ status: 404, code: "page_not_found" });
  for (const [path, key] of [
    ["products/SKU-404", undefined],
    ["stores/S-404", undefined],
    ["stores/S-404/usage", undefined],
    // An export names the key beside the page's own path, or in place of the one in it.
    ["products/[product]", "SKU-404"],
    ["products/SKU-1", "SKU-404"],
  ] as const)
    expect(
      refusalOf(
        await pageService.getPage(person, path, undefined, "display", key).then(
          () => "opened",
          (error: unknown) => error,
        ),
      ),
      `${path} ${String(key)}`,
    ).toStrictEqual(missing);
  // The key is looked up alone, where the page reads its entities.
  expect(asked).toContainEqual({
    dataset: "sales",
    dimension: "products.product",
    value: "SKU-404",
  });
  expect(asked).toContainEqual({
    dataset: "sales",
    dimension: "stores.store",
    value: "S-404",
  });
});

it("opens an entity page, its sub page and an export for a key the reader sees, once each", async () => {
  const { pageService, asked } = entityService(["SKU-1", "S-1"]);
  for (const [path, key, value] of [
    ["products/SKU-1", undefined, "SKU-1"],
    ["stores/S-1", undefined, "S-1"],
    ["stores/S-1/usage", undefined, "S-1"],
    ["products/[product]", "SKU-1", "SKU-1"],
  ] as const) {
    asked.length = 0;
    const page = await pageService.getPage(
      person,
      path,
      undefined,
      "display",
      key,
    );
    expect(page.parameter?.value, path).toBe(value);
    expect(
      asked.map((entity) => entity.value),
      path,
    ).toEqual([value]);
  }
});

it("asks nothing for an entity page at its own path, a plan of it or a print of it", async () => {
  const { pageService, asked } = entityService([]);
  // Opened to choose an entity.
  const choosing = await pageService.getPage(person, "products/[product]");
  expect(choosing.parameter?.value).toBe("[product]");
  // A plan runs no query of its own; the read's queries are the reader's.
  await pageService.getPage(person, "products/SKU-404", undefined, "plan");
  // A print was asked for by a reader whose own page answered it.
  await pageService.getPage(
    {
      ...person,
      page_export: {
        id: "print",
        catalog_datasets: ["sales"],
        query_datasets: ["sales"],
        row_scopes: {},
        alert_sources: {},
        record_sources: {},
        alert_rules: [],
        conditions: [],
        filters: [],
        reference_date: "2026-12-01",
        format: "pdf",
      },
    },
    "products/SKU-404",
  );
  expect(asked).toEqual([]);
});

it("answers an entity page as a missing page, asking nothing, where the reader may query no dataset that holds its entities", async () => {
  const { pageService, asked } = entityService(
    ["SKU-1"],
    new Set(["query sales", "query profit"]),
  );
  const missing = refusalOf(
    await pageService
      .getPage(person, "no/such")
      .catch((error: unknown) => error),
  );
  expect(
    refusalOf(
      await pageService.getPage(person, "products/SKU-1").then(
        () => "opened",
        (error: unknown) => error,
      ),
    ),
  ).toStrictEqual(missing);
  expect(asked).toEqual([]);
});

it("names the page's own actions the reader may run, in the file's order, and no other", async () => {
  const outside = {
    label: "Create",
    fields: [],
    roles: ["viewer"],
    unscoped: "The same for everyone.",
    target: { records: "note" },
  };
  const { pageService } = service(
    new Set(["run close_books"]),
    new Set(),
    [
      { ...outside, name: "close_books", starts_from: "nothing" },
      { ...outside, name: "look_up", starts_from: "nothing", does: "read" },
      { ...outside, name: "create", starts_from: "nothing", does: "create" },
      { ...outside, name: "on_a_row", entity: "order" },
      { ...outside, name: "unlisted", starts_from: "nothing" },
    ],
    [],
    [],
    undefined,
    undefined,
    undefined,
    { pageActions: ["create", "close_books", "on_a_row", "gone", "look_up"] },
  );
  const answer = await pageService.getPage(person, "overview");
  expect(answer.page_actions).toEqual(["create", "look_up"]);
  expect(JSON.stringify(answer)).not.toContain("close_books");
});

const questions = [
  [
    {
      section: "question",
      name: "Question",
      origin: "core",
      text: "Why did takings fall?",
    },
  ],
];
const exporting = (query_datasets: string[]) =>
  ({
    ...person,
    page_export: {
      id: "print",
      reference_date: "2026-12-16",
      format: "pdf",
      catalog_datasets: ["profit", "sales"],
      query_datasets,
      record_sources: {},
      row_scopes: {},
      alert_sources: {},
      alert_rules: [],
      conditions: [],
      filters: [],
    },
  }) satisfies Principal;

it("sends a block's questions to the screen, never to a print or a preview", async () => {
  const inputs = {
    title: "Takings",
    about: questions,
    metrics: [{ dataset: "sales", metric: "net_sales" }],
  };
  const { pageService } = service(
    new Set(),
    new Set(),
    [],
    [{ blocks: [{ trend: inputs }] }],
  );
  const read = async (who: Principal) =>
    (await pageService.getPage(who, "overview")).sections[0]?.blocks[0]?.trend;
  expect(await read(person)).toEqual(inputs);
  const preview = {
    ...person,
    observePreviewCatalog: () => Promise.resolve(),
  } satisfies Principal;
  for (const who of [exporting(["sales"]), preview]) {
    const shown = await read(who);
    expect(shown).not.toHaveProperty("about");
    expect(shown?.title).toBe("Takings");
  }
});

it("cuts a printed block's title by what its reader sees, not by what the export pinned", async () => {
  const first = { dataset: "sales", rows: "products.brand" };
  const second = { dataset: "profit", rows: "products.category" };
  const table = { ...first, title: "By product", splits: [first, second] };
  const printed = async (refused: string[], pinned: string[]) =>
    (
      await service(
        new Set(refused),
        new Set(),
        [],
        [{ blocks: [{ table }] }],
      ).pageService.getPage(exporting(pinned), "overview")
    ).sections[0]?.blocks[0]?.table;
  // The reader may query both, so the sheet has the screen's title.
  const kept = await printed([], ["profit"]);
  expect(kept?.splits).toEqual([second]);
  expect(kept?.title).toBe("By product");
  // Without one of them on screen, the print has no title either.
  const cut = await printed(["query sales"], ["profit"]);
  expect(cut?.splits).toEqual([second]);
  expect(cut).not.toHaveProperty("title");
});

it("answers a reader without one dataset as a page without its block", async () => {
  const block = (dataset: string, title: string) => ({
    trend: {
      title,
      about: questions,
      metrics: [{ dataset, metric: "net_sales" }],
    },
  });
  const open = block("sales", "Takings");
  const closed = block("profit", "Zephyr margin");
  const read = async (refused: string[], blocks: unknown[]) =>
    service(new Set(refused), new Set(), [], [{ blocks }]).pageService.getPage(
      person,
      "overview",
    );
  expect((await read([], [closed, open])).sections[0]?.blocks).toHaveLength(2);
  // The whole answer, which the screen, MCP and the page's markdown are made of.
  const answer = await read(["profit"], [closed, open]);
  expect(answer).toEqual(await read(["profit"], [open]));
  expect(JSON.stringify(answer)).not.toContain("Zephyr");
});

it("answers get_page without a trace of a block the reader does not get, and without the words of one that lost a figure", async () => {
  const words = (title: string, question: string) => ({
    title,
    about: [
      [
        {
          section: "question",
          name: "Question",
          origin: "core",
          text: question,
        },
      ],
    ],
  });
  const whole = { dataset: "sales", metric: "net_sales" };
  const limited = {
    ...whole,
    label: "Web only",
    where: [{ field: "orders.channel", label: "Channel", values: ["web"] }],
  };
  const open = {
    kpi_tiles: {
      ...words("All sales", "How much did we sell?"),
      metrics: [whole],
    },
  };
  const closed = {
    kpi_tiles: {
      ...words("Zephyr profit", "Where is the zephyr gap?"),
      metrics: [{ dataset: "profit", metric: "margin" }],
    },
  };
  const cut = {
    kpi_tiles: {
      ...words("Zorb split", "How much comes through zorb?"),
      metrics: [whole, limited],
    },
  };
  // What get_page runs: the export of a page to Markdown.
  const read = async (blocks: object[], who: Principal) => {
    // A dataset the reader may not query, and one a row rule protects, so the
    // tile filtered over it is not theirs.
    const { pageService } = service(
      new Set(["describe profit", "query profit"]),
      new Set(),
      [],
      [{ blocks }],
      [],
      undefined,
      new Set(["sales"]),
    );
    const answer = await createPageExports({
      ui: DEFAULT_UI,
      gitSha: "abc",
      pageService,
      datasets: {
        names: () => ["profit", "sales"],
        attributes: () => Promise.resolve({}),
      },
      authorizer: {
        authorize: (_who: Principal, _action: string, resources: unknown[]) =>
          Promise.resolve(resources.map(() => true)),
      } as unknown as Authorizer,
      audit: { record: () => Promise.resolve() },
      pageMarkdown: createPageMarkdown(markdownDeps),
    }).export(who, "overview", { format: "markdown" }, "request");
    return (answer as { markdown: string }).markdown;
  };
  const reader = { ...person, via: "mcp" } satisfies Principal;
  const answer = await read([open, closed, cut], reader);
  expect(answer).toBe(await read([open, cut], reader));
  expect(answer).toContain("All sales");
  expect(answer).toContain("How much did we sell?");
  expect(answer).not.toMatch(/zephyr|zorb|Web only/iu);
  // The block that lost a figure still shows the one that is left.
  expect(answer.match(/\| net_sales \|/gu)).toHaveLength(2);
});
