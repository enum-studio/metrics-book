import { expect, it } from "vitest";
import type { CatalogPage } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { nodeAttrs } from "./catalog-shapes.js";
import { areaShown, inArea } from "./area-rule.js";
import {
  areaOfMetric,
  budgetOwnerOf,
  pageNames,
  pagesNaming,
  technicalOwnerFor,
  treeEdgesOf,
  trustOf,
} from "./metric-facts.js";
import type { ModelTestsAnswer } from "./model-tests.js";

const visible = (metric: string, sign: 1 | -1 = 1) => ({
  visible: true as const,
  dataset: "sales",
  metric,
  label: null,
  date: null,
  sign,
});

it("keeps sum, product and ratio edges and drops influences", () => {
  expect(
    treeEdgesOf([
      { operator: "sum", children: [visible("a"), visible("b", -1)] },
      { operator: "influences", children: [visible("c")] },
      { operator: "ratio", children: [visible("a"), visible("b")] },
    ]).map((edge) => edge.operator),
  ).toEqual(["sum", "ratio"]);
});

it("collapses an edge with any hidden child to one hidden child", () => {
  expect(
    treeEdgesOf([
      { operator: "sum", children: [visible("a"), { visible: false }] },
    ]),
  ).toEqual([{ operator: "sum", children: [{ visible: false }] }]);
});

it("reads the budget owner from one budget tag", () => {
  expect(budgetOwnerOf(["tier:driver", "budget:marketing"])).toBe("marketing");
  expect(budgetOwnerOf(["tier:driver"])).toBeNull();
  expect(budgetOwnerOf(["budget:a", "budget:b"])).toBeNull();
});

it("finds a metric named by a block or by a prose link", () => {
  const block: CatalogPage["sections"] = [
    {
      blocks: [
        { kpi_tiles: { metrics: [{ dataset: "sales", metric: "net_sales" }] } },
      ],
    },
  ];
  const prose: CatalogPage["sections"] = [
    { blocks: [{ prose: { text: "See [[sales.orders_count]] and more." } }] },
  ];
  expect(pageNames({ sections: block }, "sales", "net_sales")).toBe(true);
  expect(pageNames({ sections: block }, "eu", "net_sales")).toBe(false);
  expect(pageNames({ sections: prose }, "sales", "orders_count")).toBe(true);
  expect(pageNames({ sections: prose }, "sales", "orders")).toBe(false);
  expect(pageNames({ sections: prose }, "eu", "orders_count")).toBe(false);
  const linked = "See [how many](/catalog/metrics/sales/orders_count).";
  for (const page of [
    { sections: [{ blocks: [{ prose: { text: linked } }] }] },
    { sections: [], hint: linked },
  ]) {
    expect(pageNames(page, "sales", "orders_count")).toBe(true);
    expect(pageNames(page, "eu", "orders_count")).toBe(false);
    expect(pageNames(page, "sales", "orders")).toBe(false);
  }
});

it("lists a page by its header's metrics, as far as the reader sees the header", async () => {
  const page = {
    path: "orders/[order]",
    title: "Order",
    kind: "dashboard",
    audience: "everyone",
    parent: null,
    header: {
      dataset: "sales",
      facts: [
        { metric: "net_sales", dataset: "sales" },
        { metric: "margin", dataset: "finance" },
      ],
    },
    sections: [],
  };
  const listed = async (
    metric: string,
    dataset: string,
    seen: string[],
    headerDataset = "sales",
  ) =>
    (
      await pagesNaming(
        {
          pages: {
            shell: { groups: [{ label: "Sales", pages: [page.path] }] },
            pages: [
              { ...page, header: { ...page.header, dataset: headerDataset } },
            ],
            record_types: [],
          },
          catalog: {
            names: () => ["sales", "finance", "orders"],
            attributes: () => Promise.resolve({}),
          },
          authorizer: {
            authorize: (
              _principal: unknown,
              _action: string,
              asked: { kind: string; id: string }[],
            ) =>
              Promise.resolve(
                asked.map(({ kind, id }) =>
                  kind === "page"
                    ? true
                    : seen.some((name) => id.endsWith(name)),
                ),
              ),
          },
        } as unknown as Parameters<typeof pagesNaming>[0],
        {} as Principal,
        [{ metric, dataset }],
      )
    ).map(({ path }) => path);
  expect(await listed("net_sales", "sales", ["sales"])).toEqual([page.path]);
  expect(await listed("margin", "finance", ["sales"])).toEqual([]);
  // Without its dimensions' dataset the page draws no header.
  expect(await listed("margin", "finance", ["finance"])).toEqual([]);
  // Both facts are readable on their own, but the header itself is hidden.
  expect(
    await listed("margin", "finance", ["sales", "finance"], "orders"),
  ).toEqual([]);
  expect(
    await listed("margin", "finance", ["sales", "finance", "orders"], "orders"),
  ).toEqual([page.path]);
});

it("finds a metric linked from a page's, a section's or a block's hint", () => {
  const hint = "Counts [[sales.orders_count]] only.";
  const trend = { trend: { metrics: [{ dataset: "eu", metric: "net" }] } };
  const names = (page: Parameters<typeof pageNames>[0]) =>
    pageNames(page, "sales", "orders_count");
  expect(names({ sections: [{ blocks: [trend] }] })).toBe(false);
  expect(names({ hint, sections: [{ blocks: [trend] }] })).toBe(true);
  expect(names({ sections: [{ title: "A", hint, blocks: [trend] }] })).toBe(
    true,
  );
  expect(
    names({ sections: [{ blocks: [{ trend: { ...trend.trend, hint } }] }] }),
  ).toBe(true);
});

it("puts a metric in the area its domain starts with", async () => {
  const areas = [
    { name: "sales", label: "Sales", question: "?" },
    { name: "ops", label: "Operations", question: "?" },
  ];
  const tagged = (domain: string) => ({ tags: [`domain:${domain}`] });
  const none = () => Promise.resolve(0);
  expect(await areaOfMetric(areas, tagged("sales.orders"), none)).toEqual({
    name: "sales",
    label: "Sales",
  });
  expect(await areaOfMetric(areas, tagged("salesy"), none)).toBeNull();
  expect(await areaOfMetric(undefined, tagged("sales"), none)).toBeNull();
});

it("names an area that declares metrics only when the reader sees one of them", async () => {
  const declared = [
    {
      name: "sales",
      label: "Sales",
      question: "?",
      metrics: [{ dataset: "sales", metric: "net_sales" }],
    },
  ];
  const attrs = { tags: ["domain:sales"] };
  expect(
    await areaOfMetric(declared, attrs, () => Promise.resolve(0)),
  ).toBeNull();
  expect(await areaOfMetric(declared, attrs, () => Promise.resolve(1))).toEqual(
    { name: "sales", label: "Sales" },
  );
});

it("shows an area by the one rule the book and the metric page share", () => {
  expect(areaShown({}, 0, 1)).toBe(true);
  expect(areaShown({}, 0, 0)).toBe(false);
  expect(areaShown({ metrics: [] }, 0, 3)).toBe(false);
  expect(areaShown({ metrics: [{}] }, 0, 3)).toBe(false);
  expect(areaShown({ metrics: [{}, {}] }, 1, 0)).toBe(true);
  expect(inArea("sales.orders", "sales")).toBe(true);
  expect(inArea("salesy", "sales")).toBe(false);
  expect(inArea(null, "sales")).toBe(false);
});

it("matches a bare link only where the page reads the metric's dataset", () => {
  const link: CatalogPage["sections"] = [
    { blocks: [{ prose: { text: "See [[net_sales]]." } }] },
  ];
  const reading: CatalogPage["sections"] = [
    {
      blocks: [
        { prose: { text: "See [[net_sales]]." } },
        { kpi_tiles: { metrics: [{ dataset: "sales", metric: "orders" }] } },
      ],
    },
  ];
  expect(pageNames({ sections: link }, "sales", "net_sales")).toBe(false);
  expect(pageNames({ sections: reading }, "sales", "net_sales")).toBe(true);
  expect(pageNames({ sections: reading }, "eu", "net_sales")).toBe(false);
});

it("counts the latest results of the visible tests", () => {
  const result = (status: "pass" | "fail" | "warn", at: string) => ({
    run_id: "r",
    status,
    failures: null,
    message: null,
    execution_ms: 1,
    recorded_at: at,
  });
  const answer = {
    tests: [
      { latest: result("pass", "2100-01-01T10:00:00.000Z") },
      { latest: result("fail", "2100-01-01T12:00:00.000Z") },
      { latest: result("warn", "2100-01-01T11:00:00.000Z") },
      { latest: null },
    ],
  } as unknown as ModelTestsAnswer;
  expect(trustOf([answer])).toEqual({
    tests: {
      passing: 1,
      failing: 1,
      total: 3,
      last_run_at: "2100-01-01T12:00:00.000Z",
    },
  });
  expect(trustOf([]).tests.last_run_at).toBeNull();
});

it("reads a catalog without manifest attrs as no manifest", () => {
  expect(nodeAttrs.parse({}).manifest).toBeNull();
  const manifest = nodeAttrs.parse({
    manifest: {
      access: "public",
      contract_enforced: true,
      version: "2",
      deprecation_date: null,
      grain: "One row per order.",
    },
  }).manifest;
  expect(manifest?.access).toBe("public");
  // A catalog built before the primary key reads as having none.
  expect(manifest?.primary_key).toBeNull();
});

it("gives an email technical owner only to a person's own session or mb, never to impersonation or an export", () => {
  const base: Principal = {
    kind: "person",
    id: "p1",
    roles: ["viewer"],
    attributes: {},
    via: "browser",
    client_id: null,
    connection: { kind: "session", id: "s1" },
  };
  const email = "data@example.com";
  expect(technicalOwnerFor(base, email)).toBe(email);
  expect(
    technicalOwnerFor(
      {
        ...base,
        impersonation: {
          id: "i1",
          actor_person_id: "admin",
          actor_session_id: "s0",
          expires_at: "2099-01-01T00:00:00Z",
        },
      },
      email,
    ),
  ).toBeUndefined();
  expect(
    technicalOwnerFor(
      { ...base, page_export: {} as NonNullable<Principal["page_export"]> },
      email,
    ),
  ).toBeUndefined();
  expect(
    technicalOwnerFor(
      { ...base, connection: { kind: "api_key", id: "k" } },
      email,
    ),
  ).toBeUndefined();
  expect(
    technicalOwnerFor(
      { ...base, kind: "service_account", via: "api", client_id: "mb-cli" },
      email,
    ),
  ).toBeUndefined();
  // A team name and null pass everywhere; an absent owner stays absent.
  expect(
    technicalOwnerFor({ ...base, via: "mcp", client_id: "x" }, "Data team"),
  ).toBe("Data team");
  expect(technicalOwnerFor(base, null)).toBeNull();
  expect(technicalOwnerFor(base, undefined)).toBeUndefined();
});
