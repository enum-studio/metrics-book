import { afterEach, expect, it } from "vitest";
import type { Authorizer } from "../access/authorize.js";
import type { PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import { createPageService } from "./pages.js";

// The authorizer sends every question a request asks in one turn of the event
// loop as one Cerbos check (access/authorize.ts). These tests record the turn
// each question is asked in, so "the same turn" is "the same check".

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
  path: "overview",
  title: "Overview",
  kind: "dashboard",
  parameter: null,
  parent: null,
  subpages: [],
  audience: "everyone",
  sections: [],
};

const product = {
  ...overview,
  path: "products/[product]",
  title: "Product",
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
  subpages: ["stores/[store]/usage"],
};
const usage = {
  ...overview,
  path: "stores/[store]/usage",
  parameter: "store",
  parent: "stores/[store]",
};

let ticking = false;
afterEach(() => {
  ticking = false;
});

function service(
  refused: ReadonlySet<string> = new Set(),
  failing: ReadonlySet<string> = new Set(),
  actions: unknown[] = [
    { name: "close", entity: "order", roles: ["viewer"], target: {} },
  ],
  sections: unknown[] = [],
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
      action: string,
      resources: { kind: string; id: string }[],
    ) => {
      for (const { kind } of resources) asked.push({ kind, action, turn });
      // An answer arrives in a later turn, as Cerbos's does.
      return new Promise<boolean[]>((resolve, reject) =>
        setImmediate(() => {
          if (resources.some(({ kind }) => failing.has(kind)))
            reject(new Error("Cerbos could not answer"));
          else resolve(resources.map(({ id }) => !refused.has(id)));
        }),
      );
    },
  } as unknown as Authorizer;
  const audit: AuditLog = { record: () => Promise.resolve() };
  const pages = {
    shell: { groups: [], filters: [], exports: [], csv: true },
    pages: [{ ...overview, sections }, product, store, usage],
    actions,
    record_types: [],
    goals: [],
  } as unknown as PageCatalog;
  const pageService = createPageService({
    pages,
    pool: {
      query: () => Promise.resolve({ rows: [{ dataset: "sales" }] }),
    },
    authorizer,
    catalog: {
      names: () => ["profit", "sales"],
      attributes: () => Promise.resolve({}),
    },
    catalogService: {},
    audit,
    logger: { warn: (message: string) => warned.push(message) },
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
    [{ name: "close", entity: "order", roles: ["viewer"] }],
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
