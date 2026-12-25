import { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as apiClient from "../api/client";
import { pageQuery, shellQuery, type Page } from "./data";
import { entitiesQuery, type Entity, entityQuery } from "./entity";
import { lastEntity, rememberEntity } from "./shared-filters";
import { close, openAt, PAGE, SHELL } from "./test-open";

vi.mock("../api/client", async (importOriginal) => {
  const original = await importOriginal<typeof apiClient>();
  return {
    ...original,
    api: original.createApi({
      baseUrl: "http://api.test",
      fetch: (request) => fetch(request),
    }),
  };
});

const TEMPLATE = "sales/[partner]";
const CHOOSING = {
  name: "partner",
  dimension: "partners.partner_id",
  value: "[partner]",
  choices: { dataset: "shop", label: "partners.partner_name" },
};
const PARTNERS: Entity[] = [
  { key: "P-2", name: "Birch Spa" },
  { key: "P-1", name: "Alder Gym" },
  { key: "P-3", name: "Birch Spa" },
];
const answer = (entities: Entity[], more = {}) => ({
  entities,
  cut: false,
  masked: false,
  by: [],
  ...more,
});

const partner = (value: string, page: Partial<Page> = {}): Page => ({
  ...PAGE,
  path: TEMPLATE,
  title: "Partner details",
  filters: ["period", "country"],
  parameter: { ...CHOOSING, value },
  ...page,
});
/** The page as the api answers it for each of these addresses, with the list already read. */
const seed =
  (pages: Record<string, Page>, list = answer(PARTNERS)) =>
  (client: QueryClient) => {
    for (const [path, page] of Object.entries(pages))
      client.setQueryData(pageQuery(path).queryKey, page);
    client.setQueryData(entitiesQuery(CHOOSING).queryKey, list);
  };
const SEEDS = {
  [TEMPLATE]: partner("[partner]"),
  "sales/P-1": partner("P-1"),
  "sales/P-2": partner("P-2"),
};

let asked: { url: string; body: unknown }[] = [];
let reply: (body: { input: { filters: { values: string[] }[] } }) => unknown;
beforeEach(() => {
  asked = [];
  vi.stubGlobal("fetch", async (request: Request) => {
    const body = (await request.json().catch(() => null)) as never;
    asked.push({ url: request.url, body });
    return request.url.endsWith("/api/v1/query")
      ? Response.json(reply(body))
      : Response.json(
          { error: "unavailable", message: "Not here" },
          { status: 503 },
        );
  });
});
afterEach(() => {
  close();
  vi.unstubAllGlobals();
});

const rows = () => [
  ...document.querySelectorAll<HTMLAnchorElement>("a.opt-row"),
];
const texts = () => rows().map((row) => row.textContent);
const switcher = () =>
  document.querySelector<HTMLButtonElement>("[data-entity-switcher]");
const heading = () => document.querySelector("h1")?.textContent;
const field = () => {
  const found = document.querySelector<HTMLInputElement>(".pop-search");
  if (found === null) throw new Error("No search field");
  return found;
};
const type = (text: string) => {
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set?.call(field(), text);
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const press = (target: Element, key: string) =>
  act(async () => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
    );
    await Promise.resolve();
  });

it("offers the entities by name at the page's own path, and opens the one picked with the page's filters", async () => {
  const { router } = await openAt(
    "/pages/sales/[partner]?period=last_month&table.0.0.search=gone",
    seed(SEEDS),
  );
  expect(document.querySelector("h1")?.textContent).toBe("Partner details");
  // No block and no filter bar: nothing of the page is read yet.
  expect(document.querySelector("main .page-controls")).toBeNull();
  // By name; only names that repeat carry their key.
  expect(texts()).toEqual(["Alder Gym", "Birch SpaP-2", "Birch SpaP-3"]);
  type("p-3");
  expect(texts()).toEqual(["Birch Spa"]);
  type("alder");
  await press(field(), "Enter");
  await act(() => router.load());
  expect(router.latestLocation.pathname).toBe("/pages/sales/P-1");
  expect(router.latestLocation.search).toEqual({ period: "last_month" });
  // The page now reads as the entity's name, with its key behind it.
  expect(heading()).toBe("Alder Gym");
  expect(document.querySelector("h1")?.title).toBe("P-1");
  expect(document.querySelector(".page-crumb")?.textContent).toBe(
    "Partner details",
  );
  expect(lastEntity(TEMPLATE, "viewer")).toBe("P-1");
});

it("opens the last entity directly while it is still there, and the list once it is gone", async () => {
  rememberEntity(TEMPLATE, "P-2", "viewer");
  const found = (entities: Entity[]) => (client: QueryClient) => {
    seed(SEEDS)(client);
    client.setQueryData(
      entityQuery(CHOOSING, "P-2").queryKey,
      answer(entities),
    );
  };
  const there = await openAt(
    "/pages/sales/[partner]",
    found([{ key: "P-2", name: "Birch Spa" }]),
  );
  await act(() => there.router.load());
  expect(there.router.latestLocation.pathname).toBe("/pages/sales/P-2");
  close();
  const gone = await openAt("/pages/sales/[partner]", found([]));
  expect(gone.router.latestLocation.pathname).toBe("/pages/sales/[partner]");
  expect(texts()).toHaveLength(3);
});

it("never opens what another person opened last", async () => {
  rememberEntity(TEMPLATE, "P-2", "someone-else");
  await openAt("/pages/sales/[partner]", seed(SEEDS));
  expect(texts()).toHaveLength(3);
});

it("reads no entity until the switcher opens, then switches by keyboard and keeps the tab", async () => {
  const tab = "sales/[partner]/usage";
  reply = () => records([["P-1", "Alder Gym"]]);
  const { router, client } = await openAt(
    "/pages/sales/P-1/usage?period=last_month",
    (client) => {
      for (const key of ["P-1", "P-2"])
        client.setQueryData(
          pageQuery(`sales/${key}/usage`).queryKey,
          partner(key, { path: tab, title: "Usage" }),
        );
    },
  );
  const list = client.getQueryCache().find(entitiesQuery(CHOOSING));
  expect(list).toBeUndefined();
  // Opened from a link, it reads the one name, once the page is idle.
  // The key stands in for the name until then.
  expect(heading()).toBe("P-1");
  expect(switcher()?.ariaLabel).toBe("Partner");
  await vi.waitFor(() => {
    expect(heading()).toBe("Alder Gym");
  });
  expect(
    asked.filter(({ url }) => url.endsWith("/api/v1/query")),
  ).toMatchObject([
    {
      body: {
        input: {
          filters: [{ field: "partners.partner_id", values: ["P-1"] }],
        },
      },
    },
  ]);
  client.setQueryData(entitiesQuery(CHOOSING).queryKey, answer(PARTNERS));
  act(() => switcher()?.click());
  expect(document.activeElement).toBe(field());
  expect(rows()[0]?.getAttribute("aria-current")).toBe("page");
  await press(field(), "ArrowDown");
  await press(rows()[0] as Element, "ArrowDown");
  expect(document.activeElement).toBe(rows()[1]);
  act(() => rows()[1]?.click());
  await act(() => router.load());
  expect(router.latestLocation.pathname).toBe("/pages/sales/P-2/usage");
  expect(router.latestLocation.search).toEqual({ period: "last_month" });
  expect(document.querySelector(".pop")).toBeNull();
});

it("keeps naming the key where the reader may list no entity", async () => {
  const hidden = { name: CHOOSING.name, dimension: CHOOSING.dimension };
  await openAt(
    "/pages/sales/P-1",
    seed({
      "sales/P-1": partner("P-1", { parameter: { ...hidden, value: "P-1" } }),
    }),
  );
  expect(switcher()).toBeNull();
  expect(heading()).toBe("P-1");
  close();
  await openAt(
    "/pages/sales/[partner]",
    seed({
      [TEMPLATE]: partner("", { parameter: { ...hidden, value: "[partner]" } }),
    }),
  );
  expect(document.querySelector("[data-empty-state]")?.textContent).toContain(
    "No partner to choose from",
  );
});

it("stays current in the sidebar on every entity, with the tabs of the open one", async () => {
  const shell = structuredClone(SHELL);
  const entry = shell.groups[0]?.pages[1];
  if (entry === undefined) throw new Error("No entity page");
  entry.subpages = [
    { path: "sales/[partner]/usage", title: "Usage", tab: "Usage" },
  ];
  const seeded = (client: QueryClient) => {
    seed(SEEDS)(client);
    client.setQueryData(shellQuery.queryKey, shell);
  };
  const link = () =>
    [...document.querySelectorAll('nav[aria-label="Pages"] a')].find(
      (each) => each.textContent === "Partner",
    );
  const tabs = () =>
    [...document.querySelectorAll("nav li li a")].map((each) =>
      each.getAttribute("href"),
    );
  await openAt("/pages/sales/P-1", seeded);
  expect(decodeURI(link()?.getAttribute("href") ?? "")).toBe(
    "/pages/sales/[partner]",
  );
  expect(link()?.getAttribute("aria-current")).toBe("page");
  expect(tabs()).toEqual(["/pages/sales/P-1/usage"]);
  close();
  // The router keeps the colon of a key encoded; its open tab is marked still.
  await openAt("/pages/sales/org:1/usage", (client) => {
    seeded(client);
    client.setQueryData(
      pageQuery("sales/org:1/usage").queryKey,
      partner("org:1", { path: "sales/[partner]/usage", title: "Usage" }),
    );
  });
  expect(
    document.querySelector("nav li li a")?.getAttribute("aria-current"),
  ).toBe("page");
  close();
  await openAt("/pages/sales/overview", seeded);
  expect(link()?.getAttribute("aria-current")).toBeNull();
  expect(tabs()).toEqual([]);
});

it("shows the key where the name cannot be read", async () => {
  reply = () => ({ error: "unavailable" });
  await openAt("/pages/sales/P-1", seed(SEEDS));
  await vi.waitFor(() => {
    expect(asked.some(({ url }) => url.endsWith("/api/v1/query"))).toBe(true);
    expect(heading()).toBe("P-1");
  });
});

const run = (parameter = CHOOSING, search?: string) =>
  new QueryClient().query(entitiesQuery(parameter, search));
const records = (list: (string | null)[][], masked: string[] = []) => ({
  total_rows: list.length,
  columns: [],
  result: { fields: ["entity_key", "entity_name"], records: list },
  masked_fields: masked.map((field) => ({ field, tag: "pii", mask: "sha256" })),
});

it("reads keys and names in one governed query, and asks the warehouse for a name past the first 1,000", async () => {
  reply = () =>
    records([
      ["P-1", "Alder Gym"],
      ["P-9", null],
      ["", "No key"],
    ]);
  expect(await run()).toEqual(
    answer([
      { key: "P-1", name: "Alder Gym" },
      { key: "P-9", name: "P-9" },
    ]),
  );
  expect(asked[0]?.body).toMatchObject({
    dataset: "shop",
    aql: "explore { dimensions { entity_key: partners.partner_id, entity_name: partners.partner_name } }",
    limit: 1000,
    input: { filters: [] },
  });
  reply = () =>
    records(
      Array.from({ length: 1000 }, (_, n) => [String(n), `Name ${String(n)}`]),
    );
  expect((await run()).cut).toBe(true);
  await run(CHOOSING, "zebra");
  expect(asked.at(-1)?.body).toMatchObject({
    input: {
      filters: [
        {
          field: "partners.partner_name",
          operator: "contains",
          values: ["zebra"],
        },
      ],
    },
  });
});

it("lists a yes or no dimension's values", async () => {
  reply = () => ({
    ...records([]),
    result: { fields: ["entity_key"], records: [[true], [false], [null]] },
  });
  expect((await run()).entities.map(({ key }) => key)).toEqual([
    "true",
    "false",
  ]);
});

it("keeps a filter put away when another entity is chosen", async () => {
  const country = { name: "country", kind: "dimension", show: "always" };
  const page = {
    filters: ["country"],
    filter_definitions: [{ ...country, dimension: "orders.country" }],
  } as Partial<Page>;
  await openAt(
    "/pages/sales/P-1?country=",
    seed({ ...SEEDS, "sales/P-1": partner("P-1", page) }),
  );
  act(() => switcher()?.click());
  const other = [...document.querySelectorAll(".pop a")].find((each) =>
    each.getAttribute("href")?.includes("P-2"),
  );
  expect(other?.getAttribute("href")).toContain("country=");
});

it("offers no entity whose key has no address", async () => {
  await openAt(
    "/pages/sales/[partner]",
    seed(SEEDS, answer([...PARTNERS, { key: "..", name: "No address" }])),
  );
  expect(document.body.textContent).toContain(PARTNERS[0]?.name);
  expect(document.body.textContent).not.toContain("No address");
});

it("shows the key for a masked name, and offers nothing where the key is masked", async () => {
  reply = () => records([["P-1", "h_0123456789abcdef"]], ["entity_name"]);
  expect((await run()).entities).toEqual([{ key: "P-1", name: "P-1" }]);
  reply = () => records([["h_0123456789abcdef", "Alder Gym"]], ["entity_key"]);
  expect(await run()).toEqual(answer([], { masked: true }));
});

it("says a name search failed, and finds an exact key where the names are masked", async () => {
  let refusal = { error: "query_failed", message: "No answer", status: 400 };
  const keys = [["P-77", null]];
  vi.stubGlobal("fetch", async (request: Request) => {
    // The queries run here, so the shell asks for its own things too.
    if (!request.url.endsWith("/api/v1/query"))
      return Response.json(
        { error: "unavailable", message: "Not here" },
        { status: 503 },
      );
    const body = (await request.json().catch(() => null)) as {
      input?: { filters: { operator: string }[] };
    } | null;
    return body?.input?.filters[0]?.operator === "contains"
      ? Response.json(refusal, { status: refusal.status })
      : Response.json(records(keys));
  });
  const search = async () => {
    await openAt("/pages/sales/[partner]", (client) => {
      client.setDefaultOptions({
        queries: { staleTime: Number.POSITIVE_INFINITY, retry: false },
      });
      seed(SEEDS, answer(PARTNERS, { cut: true }))(client);
    });
    type("p-77");
  };
  await search();
  await vi.waitFor(() => {
    expect(document.querySelector("main [role=alert]")).not.toBeNull();
  });
  close();
  refusal = { error: "masked_field_filter", message: "Masked", status: 403 };
  await search();
  await vi.waitFor(() => {
    expect(texts()).toEqual(["P-77"]);
  });
  expect(document.querySelector("main [role=alert]")).toBeNull();
});
