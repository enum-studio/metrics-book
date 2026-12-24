import { expect, it } from "vitest";
import { DEFAULT_UI, type Section } from "./ui.js";
import type { PageCatalog } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { AuditEvent } from "../audit/audit-log.js";
import { demoRefusal } from "../http/anonymous-refusals.js";
import { createBookService } from "./book.js";
import { MAX_VALUE_DATASETS, readBookValues } from "./book-values.js";
import type { MeasureGroups } from "./shared-lists.js";
import { metricAnswer } from "./catalog-shapes.js";
import type { CatalogTree, CatalogTreeWithDates } from "./catalog-tree.js";
import type { QueryAnswer, QueryService } from "./query.js";
import { notFound, ServiceError } from "./service-error.js";
import { STANDARD_LAYOUT } from "../../test/page-layouts.js";

const stamp = { git_sha: "abc", synced_at: "2026-11-01T00:00:00Z" };
const DATE = "dim_dates.calendar_date";
/** A guide's period on 30 November 2026: the comparison reads 2025. */
const NOW = () => new Date("2026-11-30T12:00:00Z");
/** Each metric's value over the period and over its comparison. */
const VALUES: Record<string, [string, string]> = {
  net_sales: ["120.50", "100.00"],
  refund_rate: ["0.10", "0.08"],
  aov: ["50", "0"],
  orders: ["10", "8"],
  order_lines: ["30", "20"],
  plan_net_sales: ["130", "110"],
  profit: ["30", "20"],
  plan_profit: ["31", "21"],
};
const none = {
  value: null,
  comparison: null,
  change: null,
  format: null,
  direction: null,
};
const netSales = {
  value: "120.50",
  comparison: "100.00",
  change: expect.closeTo(0.205, 10) as number,
  format: "[$€]#,##0.00",
  direction: "higher_is_better",
};

/**
 * A query service that answers each metric's VALUES, refuses the datasets
 * named in `refuse`, masks the metrics named in `masked`, and takes the
 * demo allowance as the real one does.
 */
function fakeQueries(
  options: {
    refuse?: string[];
    masked?: string[];
    fail?: string[];
    /** Metrics whose use the service refuses; `named` puts the field in the refusal. */
    deny?: string[];
    named?: boolean;
  } = {},
) {
  const asked: { dataset: string; aql: string; requestId?: string }[] = [];
  let inFlight = 0;
  let widest = 0;
  const queries: Pick<QueryService, "queryDataset"> = {
    queryDataset: async (_principal, input, queryOptions) => {
      inFlight++;
      widest = Math.max(widest, inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, 1));
        asked.push({
          dataset: input.dataset,
          aql: input.aql,
          ...(queryOptions?.requestId !== undefined && {
            requestId: queryOptions.requestId,
          }),
        });
        if (options.refuse?.includes(input.dataset))
          throw notFound("not_found");
        if (options.fail?.includes(input.dataset))
          throw new Error("engine down");
        const current = input.aql.includes("@2026-");
        const measures = (/measures \{ ([^}]*) \}/u.exec(input.aql)?.[1] ?? "")
          .split(", ")
          .map((entry) => entry.split(": ") as [string, string]);
        const denied = measures.find(([, metric]) =>
          options.deny?.includes(metric),
        );
        if (denied)
          throw new ServiceError(
            403,
            "masked_field_use",
            "masked",
            undefined,
            options.named ? { field: denied[0] } : {},
          );
        const masked = measures.filter(([, metric]) =>
          options.masked?.includes(metric),
        );
        return {
          result: {
            fields: measures.map(([field]) => field),
            records: [
              measures.map(([, metric]) =>
                options.masked?.includes(metric)
                  ? "redacted"
                  : (VALUES[metric]?.[current ? 0 : 1] ?? null),
              ),
            ],
          },
          ...(masked.length > 0 && {
            masked_fields: masked.map(([field]) => ({
              field,
              tag: "finance_sensitive",
              mask: "redact",
            })),
          }),
        } as unknown as QueryAnswer;
      } finally {
        inFlight--;
      }
    },
  };
  return { queries, asked, widest: () => widest };
}
const person = (roles: string[]): Principal => ({
  id: "reader",
  client_id: "client",
  kind: "person",
  via: "api",
  roles,
  attributes: {},
});
const equation = (dataset: string, metric: string) => ({
  equation: { metric: { dataset, metric } },
});
const page = (
  path: string,
  title: string,
  reading_minutes?: number,
  blocks: ReturnType<typeof equation>[] = [],
) => ({
  path,
  title,
  parent: null,
  subpages: [],
  tab: title,
  subtitle: `${title}.`,
  kind: "guide" as const,
  layout_definition: STANDARD_LAYOUT,
  parameter: null,
  dimension: null,
  filters: [],
  exports: [],
  csv: false,
  audience: "everyone" as const,
  ...(reading_minutes !== undefined && { reading_minutes }),
  sections: [{ blocks: [{ prose: { text: "Start here." } }, ...blocks] }],
});
const catalog: PageCatalog = {
  shell: {
    groups: [
      { name: "Sales", pages: ["sales/overview"] },
      {
        name: "Metrics Book",
        book: true,
        pages: ["guides/start", "guides/names", "guides/private"],
      },
    ],
    filters: [],
    exports: [],
    csv: false,
  },
  pages: [
    page("sales/overview", "Sales"),
    page("guides/start", "Start", 7.5, [
      equation("sales", "net_sales"),
      equation("sales", "orders"),
    ]),
    // Its one equation is profit's, which only a finance reader may see.
    page("guides/names", "Names", 3, [equation("finance", "profit")]),
    page("guides/private", "Private"),
  ],
  actions: [],
  record_types: [],
  connections: [],
  alert_rules: [],
  areas: [
    {
      name: "profit",
      label: "Profit",
      question: "Do we keep money?",
      order: 2,
      metrics: [{ dataset: "finance", metric: "profit" }],
    },
    {
      name: "sales",
      label: "Sales",
      question: "Do we sell more?",
      line: "What customers pay.",
      order: 1,
      reading_minutes: 2.5,
    },
    { name: "empty", label: "Empty", question: "Nothing?" },
  ],
};
const metric = (
  name: string,
  tier: string,
  tags: string[] = [],
  dataset = "sales",
) => ({
  name,
  label: name.replaceAll("_", " "),
  dataset,
  tier,
  tags: [`tier:${tier}`, ...tags],
  summary: `${name} summary`,
});
/** The tree, with each metric's values date when the caller asks for them. */
const datedTree = (
  finance: boolean,
  plan = true,
  dated = true,
): CatalogTreeWithDates => {
  const answer = tree(finance, plan);
  return dated
    ? {
        ...answer,
        value_dates: Object.fromEntries(
          answer.domains.flatMap((domain) =>
            domain.metrics.map((entry) => [
              `${entry.dataset}.${entry.name}`,
              DATE,
            ]),
          ),
        ),
      }
    : answer;
};
const tree = (finance: boolean, plan = true): CatalogTree => ({
  bridge: null,
  domains: [
    {
      name: "sales",
      metrics: [
        metric("orders", "driver", ["importance:high"]),
        {
          ...metric("net_sales", "north_star", [
            "importance:critical",
            "owner:commercial",
            "direction:higher_is_better",
          ]),
          format: "[$€]#,##0.00",
        },
        metric("refund_rate", "guardrail", ["importance:critical"]),
        metric("aov", "driver", ["importance:critical"]),
        metric("order_lines", "diagnostic", ["role:building_block"]),
        metric("plan_net_sales", "north_star", ["importance:critical"]),
      ],
    },
    ...(finance
      ? [
          {
            name: "profit",
            metrics: [
              metric("profit", "north_star", [], "finance"),
              ...(plan
                ? [metric("plan_profit", "north_star", [], "finance")]
                : []),
            ],
          },
        ]
      : []),
  ],
  datasets: [],
  terms: [],
  truncated: false,
  catalog: stamp,
});

function service(
  options: {
    finance?: boolean;
    plan?: boolean;
    home?: "areas" | "missing";
    queries?: ReturnType<typeof fakeQueries>;
    off?: Section[];
  } = {},
) {
  const events: AuditEvent[] = [];
  const curationReads: string[] = [];
  const fake = options.queries ?? fakeQueries();
  const book = createBookService({
    pages: {
      ...catalog,
      shell: {
        ...catalog.shell,
        ui: { ...DEFAULT_UI, sections: { off: options.off ?? [] } },
      },
    },
    queries: fake.queries,
    now: NOW,
    audit: {
      record: (event) => {
        events.push(event);
        return Promise.resolve();
      },
    },
    pageService: {
      getShell: () =>
        Promise.resolve({
          groups: [
            {
              name: "Metrics Book",
              book: true,
              pages: ["guides/start", "guides/names"].map((path) => ({
                path,
                title: path,
                kind: "guide" as const,
                layout_definition: STANDARD_LAYOUT,
                badge: null,
                icon: null,
                subpages: [],
              })),
            },
          ],
          filters: [],
          exports: [],
          csv: false,
          guides: [],
          guide_jobs: [],
          ui: DEFAULT_UI,
        }),
    },
    catalog: {
      catalogTree: () =>
        Promise.resolve(datedTree(options.finance ?? false, options.plan)),
      getMetric: (_principal, { name }) =>
        Promise.resolve(
          metricAnswer.parse({
            id: `metric:${name}`,
            name: name.split(".").at(-1),
            label: "Net sales",
            dataset: "sales",
            summary: null,
            definition: null,
            when_to_use: null,
            formula: null,
            aql: null,
            format: null,
            owner: null,
            tags: [],
            related_terms: [],
            reports: [],
            lineage_summary: { marts: [], root_columns: [], truncated: false },
            freshness: null,
            from_template: false,
            catalog: stamp,
            built_from: { anchors: [], truncated: false },
            used_by: { anchors: [], truncated: false },
            mentions: { anchors: [], truncated: false },
            mentioned_by: { anchors: [], truncated: false },
            where_it_sits: {
              parent: null,
              siblings: [],
              children: [
                { dataset: "sales", metric: "orders", sign: 1 },
                { dataset: "sales", metric: "refund_rate", sign: -1 },
              ],
            },
          }),
        ),
    },
    teamCuration: {
      read: (_principal, _requestId, role) => {
        curationReads.push(String(role));
        if (options.home === "missing")
          return Promise.reject(notFound("curation.target_unavailable"));
        return Promise.resolve({
          sections: [
            {
              role: String(role),
              heading: "Commercial",
              declared: true,
              revision: "1",
              item_count: 3,
              items: [
                {
                  id: "00000000-0000-4000-8000-000000000001",
                  position: 0,
                  kind: "area" as const,
                  target_name: "profit",
                  label: "profit",
                  link: "/catalog?area=profit",
                  link_target: null,
                },
                {
                  id: "00000000-0000-4000-8000-000000000002",
                  position: 1,
                  kind: "area" as const,
                  target_name: "sales",
                  label: "sales",
                  link: "/catalog?area=sales",
                  link_target: null,
                },
                {
                  id: "00000000-0000-4000-8000-000000000003",
                  position: 2,
                  kind: "page" as const,
                  target_name: "sales/overview",
                  label: "Sales",
                  link: "/pages/sales/overview",
                  link_target: {
                    kind: "page",
                    key: { path: "sales/overview" },
                  },
                },
              ],
            },
          ],
          fallback: false,
          next_cursor: null,
        });
      },
    },
  });
  return { book, events, curationReads, asked: fake.asked };
}

it("lists the visible book guides in shell order and the visible areas in their order", async () => {
  const { book, events } = service();
  const answer = await book.read(person(["viewer"]), {});
  expect(answer.guides).toEqual([
    {
      path: "guides/start",
      title: "Start",
      subtitle: "Start.",
      reading_minutes: 7.5,
      headline: {
        dataset: "sales",
        metric: "net_sales",
        label: "net sales",
        ...netSales,
      },
    },
    {
      path: "guides/names",
      title: "Names",
      subtitle: "Names.",
      reading_minutes: 3,
      headline: null,
    },
  ]);
  // profit's one metric is hidden and empty has none: neither is listed.
  expect(answer.areas).toEqual([
    {
      name: "sales",
      label: "Sales",
      line: "What customers pay.",
      question: "Do we sell more?",
      order: 1,
      headline: [
        {
          dataset: "sales",
          metric: "net_sales",
          label: "net sales",
          ...netSales,
        },
        {
          dataset: "sales",
          metric: "refund_rate",
          label: "refund rate",
          value: "0.10",
          comparison: "0.08",
          change: expect.closeTo(0.25, 10) as number,
          format: null,
          direction: null,
        },
        // A comparison of 0 has no change.
        {
          dataset: "sales",
          metric: "aov",
          label: "aov",
          value: "50",
          comparison: "0",
          change: null,
          format: null,
          direction: null,
        },
      ],
      metric_count: 6,
      reading_minutes: 2.5,
    },
  ]);
  expect(answer.period).toEqual({
    from: "2026-09-01",
    to: "2026-11-29",
    comparison_from: "2025-09-01",
    comparison_to: "2025-11-29",
  });
  expect(answer.values_truncated).toBe(false);
  expect(answer.team).toBeNull();
  // A reader who may see profit gets the names guide's headline.
  const finance = await service({ finance: true }).book.read(
    person(["viewer", "finance_viewer"]),
    {},
  );
  expect(finance.guides.map((guide) => guide.headline)).toEqual([
    { dataset: "sales", metric: "net_sales", label: "net sales", ...netSales },
    {
      dataset: "finance",
      metric: "profit",
      label: "profit",
      value: "30",
      comparison: "20",
      change: 0.5,
      format: null,
      direction: null,
    },
  ]);
  expect(events).toMatchObject([
    {
      action: "view",
      resource: { kind: "page", id: "book" },
      decision: "allow",
    },
  ]);
});

it("shows a team's curated areas only to a member of that role", async () => {
  const member = service({ finance: true });
  const answer = await member.book.read(person(["viewer", "commercial"]), {
    team: "commercial",
  });
  expect(answer.areas.map((area) => area.name)).toEqual(["sales", "profit"]);
  expect(answer.team).toEqual({
    role: "commercial",
    heading: "Commercial",
    areas: ["profit", "sales"],
  });
  const other = service({ finance: true });
  expect(
    (await other.book.read(person(["viewer"]), { team: "commercial" })).team,
  ).toBeNull();
  expect(other.curationReads).toEqual([]);
  const anonymous = service();
  expect(
    (
      await anonymous.book.read(
        { ...person(["commercial"]), kind: "anonymous", id: "anonymous" },
        { team: "commercial" },
      )
    ).team,
  ).toBeNull();
  const empty = service({ home: "missing" });
  expect(
    (await empty.book.read(person(["commercial"]), { team: "commercial" }))
      .team,
  ).toEqual({ role: "commercial", heading: null, areas: [] });
});

it("drops a curated area the caller may not see", async () => {
  const { book } = service({ finance: false });
  const answer = await book.read(person(["commercial"]), {
    team: "commercial",
  });
  expect(answer.team?.areas).toEqual(["sales"]);
});

it("leaves the link off a book answer when the book section is off", async () => {
  const { book } = service({ off: ["book"] });
  const overview = await book.markdown(person(["viewer"]), "book");
  expect(overview.link).toBeNull();
  expect(overview.markdown).toContain("## Start guide");
  expect(
    (await book.markdown(person(["viewer"]), "book/areas/sales")).link,
  ).toBeNull();
});

it("answers get_page for the book and an area, and a hidden area like a missing page", async () => {
  const { book, events } = service();
  expect(book.isBookPath("book")).toBe(true);
  expect(book.isBookPath("book/areas/sales")).toBe(true);
  expect(book.isBookPath("book/areas/../x")).toBe(false);
  expect(book.isBookPath("guides/start")).toBe(false);
  const overview = await book.markdown(person(["viewer"]), "book");
  expect(overview.markdown).toContain("## Start guide\n\n- Start: Start.");
  const area = await book.markdown(person(["viewer"]), "book/areas/sales");
  expect(area.link).toBe("/book/areas/sales");
  expect(area.markdown).toContain("Steered by: commercial.");
  expect(area.markdown).toContain(
    "## Where it sits\n\norders - refund rate = net sales (now 120.50, change 20.5%)",
  );
  // Critical first within a tier; building blocks and plan metrics stay off.
  expect(area.markdown).toContain(
    "## What moves it\n\n- aov (`sales.aov`, critical, now 50): aov summary\n- orders",
  );
  expect(area.markdown).not.toContain("order_lines");
  expect(area.markdown).not.toContain("plan_net_sales`");
  await expect(
    book.markdown(person(["viewer"]), "book/areas/profit"),
  ).rejects.toMatchObject({ status: 404, code: "page_not_found" });
  expect(events.at(-1)).toMatchObject({
    resource: { kind: "page", id: "book:areas/profit" },
    decision: "deny",
  });
});

it("names an area's visible plan metrics and leaves a hidden one out", async () => {
  const { book } = service();
  const sales = await book.readArea(person(["viewer"]), "sales");
  expect(sales.plan_metrics).toMatchObject([
    { dataset: "sales", metric: "plan_net_sales", label: "plan net sales" },
  ]);
  const profit = await service({ finance: true }).book.readArea(
    person(["viewer", "finance_viewer"]),
    "profit",
  );
  expect(profit.plan_metrics).toEqual([
    {
      dataset: "finance",
      metric: "plan_profit",
      label: "plan profit",
      value: "31",
      comparison: "21",
      change: expect.closeTo(10 / 21, 10) as number,
      format: null,
      direction: null,
    },
  ]);
  // The catalog withholds plan_profit from this reader, so the area omits it.
  const withheld = await service({ finance: true, plan: false }).book.readArea(
    person(["viewer", "finance_viewer"]),
    "profit",
  );
  expect(withheld.plan_metrics).toEqual([]);
  expect(JSON.stringify(withheld)).not.toContain("plan_profit");
});

it("gives a guide without an equation no headline", async () => {
  const { book } = service();
  const answer = await book.read(person(["viewer"]), {});
  expect(answer.guides.every((guide) => "headline" in guide)).toBe(true);
  const bare = createBookService({
    queries: fakeQueries().queries,
    pages: {
      ...catalog,
      pages: catalog.pages.map((entry) => ({ ...entry, sections: [] })),
    },
    audit: { record: () => Promise.resolve() },
    pageService: {
      getShell: () =>
        Promise.resolve({
          groups: [
            {
              name: "Metrics Book",
              book: true,
              pages: [
                {
                  path: "guides/start",
                  title: "Start",
                  kind: "guide" as const,
                  layout_definition: STANDARD_LAYOUT,
                  badge: null,
                  icon: null,
                  subpages: [],
                },
              ],
            },
          ],
          filters: [],
          exports: [],
          csv: false,
          guides: [],
          guide_jobs: [],
          ui: DEFAULT_UI,
        }),
    },
    catalog: {
      catalogTree: () => Promise.resolve(tree(true)),
      getMetric: () => Promise.reject(new Error("unused")),
    },
  });
  expect(
    (await bare.read(person(["viewer"]), {})).guides.map(
      (guide) => guide.headline,
    ),
  ).toEqual([null]);
});

it("reads each dataset's values once per range, all its metrics as measures", async () => {
  const fake = fakeQueries();
  const { book } = service({ finance: true, queries: fake });
  await book.read(person(["viewer", "finance_viewer"]), {}, "request-1");
  // sales and finance, each for the period and its comparison.
  expect(fake.asked.map((entry) => entry.dataset).sort()).toEqual([
    "finance",
    "finance",
    "sales",
    "sales",
  ]);
  const sales = fake.asked.filter((entry) => entry.dataset === "sales");
  for (const entry of sales)
    expect(entry.aql).toMatch(
      /measures \{ m0: net_sales, m1: refund_rate, m2: aov \}/u,
    );
  expect(sales.map((entry) => entry.aql)).toEqual([
    `explore { measures { m0: net_sales, m1: refund_rate, m2: aov } filters { ${DATE} >= @2026-09-01, ${DATE} <= @2026-11-29 } }`,
    `explore { measures { m0: net_sales, m1: refund_rate, m2: aov } filters { ${DATE} >= @2025-09-01, ${DATE} <= @2025-11-29 } }`,
  ]);
  // Each read is linked to the book's own request.
  expect(fake.asked.every((entry) => entry.requestId === "request-1")).toBe(
    true,
  );
  // An area page reads its cards, its sum and its plan metrics the same way.
  const area = fakeQueries();
  const page = await service({ queries: area }).book.readArea(
    person(["viewer"]),
    "sales",
  );
  expect(area.asked).toHaveLength(2);
  expect(area.asked[0]?.aql).toContain(
    "m0: net_sales, m1: refund_rate, m2: aov, m3: orders, m4: plan_net_sales",
  );
  expect(page.sum?.metric).toEqual({
    dataset: "sales",
    metric: "net_sales",
    label: "net sales",
    ...netSales,
  });
  expect(page.plan_metrics).toEqual([
    {
      dataset: "sales",
      metric: "plan_net_sales",
      label: "plan net sales",
      value: "130",
      comparison: "110",
      change: expect.closeTo(20 / 110, 10) as number,
      format: null,
      direction: null,
    },
  ]);
  expect(
    page.tiers.flatMap((tier) => tier.metrics.map((entry) => entry.value)),
  ).toEqual(["120.50", "50", "10", "0.10"]);
  expect(page.values_truncated).toBe(false);
});

it("reads no metric for a values-free book, and lists the same guides, areas and team", async () => {
  const valued = await service({ finance: true }).book.read(
    person(["viewer", "finance_viewer"]),
    { team: "finance" },
  );
  const fake = fakeQueries();
  const { book, events } = service({ finance: true, queries: fake });
  const bare = await book.read(
    person(["viewer", "finance_viewer"]),
    { team: "finance", values: false },
    "request-1",
  );
  // No query, so no anfra read and no data-read audit event.
  expect(fake.asked).toEqual([]);
  expect(events).toMatchObject([
    { action: "view", resource: { kind: "page", id: "book" } },
  ]);
  expect(events).toHaveLength(1);
  expect(bare.values_read).toBe(false);
  expect(valued.values_read).toBe(true);
  expect(bare.team).toEqual(valued.team);
  expect(bare.areas.map((area) => [area.name, area.label])).toEqual(
    valued.areas.map((area) => [area.name, area.label]),
  );
  expect(bare.guides.map((guide) => guide.path)).toEqual(
    valued.guides.map((guide) => guide.path),
  );
  const shown = [
    ...bare.guides.flatMap((guide) =>
      guide.headline === null ? [] : [guide.headline],
    ),
    ...bare.areas.flatMap((area) => area.headline),
  ];
  expect(shown.length).toBeGreaterThan(0);
  for (const metric of shown)
    expect(metric).toMatchObject({
      value: null,
      comparison: null,
      change: null,
    });
  expect(bare.values_truncated).toBe(false);
});

it("gives a refused or failed dataset null values and keeps the rest", async () => {
  for (const options of [{ refuse: ["finance"] }, { fail: ["finance"] }]) {
    const fake = fakeQueries(options);
    const answer = await service({ finance: true, queries: fake }).book.read(
      person(["viewer", "finance_viewer"]),
      {},
    );
    expect(answer.guides.map((guide) => guide.headline)).toEqual([
      {
        dataset: "sales",
        metric: "net_sales",
        label: "net sales",
        ...netSales,
      },
      { dataset: "finance", metric: "profit", label: "profit", ...none },
    ]);
    expect(
      answer.areas.find((area) => area.name === "profit")?.headline,
    ).toEqual([
      { dataset: "finance", metric: "profit", label: "profit", ...none },
    ]);
  }
});

it("never reads or names a metric the caller may not see", async () => {
  const fake = fakeQueries();
  const answer = await service({ queries: fake }).book.read(
    person(["viewer"]),
    {},
  );
  expect(JSON.stringify(answer)).not.toMatch(/profit/u);
  expect(fake.asked.map((entry) => entry.dataset)).toEqual(["sales", "sales"]);
  expect(fake.asked.map((entry) => entry.aql).join("\n")).not.toMatch(
    /profit|finance/u,
  );
});

it("reads a measure masked for the caller as null, never its masked text", async () => {
  const fake = fakeQueries({ masked: ["refund_rate"] });
  const answer = await service({ queries: fake }).book.read(
    person(["viewer"]),
    {},
  );
  const headline = answer.areas[0]?.headline;
  expect(headline?.find((entry) => entry.metric === "refund_rate")).toEqual({
    dataset: "sales",
    metric: "refund_rate",
    label: "refund rate",
    ...none,
  });
  expect(headline?.find((entry) => entry.metric === "net_sales")).toEqual({
    dataset: "sales",
    metric: "net_sales",
    label: "net sales",
    ...netSales,
  });
  expect(JSON.stringify(answer)).not.toContain("redacted");
});

it("reads no value for a metric without a values date", async () => {
  const fake = fakeQueries();
  const book = createBookService({
    pages: catalog,
    queries: fake.queries,
    now: NOW,
    audit: { record: () => Promise.resolve() },
    pageService: {
      getShell: () =>
        Promise.resolve({
          groups: [],
          filters: [],
          exports: [],
          csv: false,
          guides: [],
          guide_jobs: [],
          ui: DEFAULT_UI,
        }),
    },
    catalog: {
      catalogTree: () => Promise.resolve(datedTree(false, true, false)),
      getMetric: () => Promise.reject(new Error("unused")),
    },
  });
  const answer = await book.read(person(["viewer"]), {});
  expect(fake.asked).toEqual([]);
  expect(answer.areas[0]?.headline.every((entry) => entry.value === null)).toBe(
    true,
  );
});

it("reads metrics apart that one query would answer wrong, and none past the cap", async () => {
  const fake = fakeQueries();
  const refs = ["profit", "net_sales", "orders"].map((metric) => ({
    dataset: "sales",
    metric,
  }));
  const ranges = {
    current: { start: "2026-09-02", end: "2026-11-30" },
    comparison: null,
  };
  const looked: string[] = [];
  const queries = {
    ...fake.queries,
    measureGroups: ((dataset) => {
      looked.push(dataset);
      return Promise.resolve((measures) => [
        measures.filter((each) => each !== "profit"),
        measures.filter((each) => each === "profit"),
      ]);
    }) satisfies MeasureGroups,
  };
  const dates = Object.fromEntries(
    refs.map((ref) => [`${ref.dataset}.${ref.metric}`, DATE]),
  );
  const read = await readBookValues(
    queries,
    person(["viewer"]),
    refs,
    dates,
    ranges,
    undefined,
  );
  expect(
    fake.asked
      .map(({ aql }) => /measures \{ ([^}]*) \}/u.exec(aql)?.[1])
      .sort(),
  ).toEqual(["m0: net_sales, m1: orders", "m0: profit"]);
  expect([...read.values.values()].every(({ value }) => value !== null)).toBe(
    true,
  );
  expect(read.truncated).toBe(false);
  expect(looked).toEqual(["sales"]);
});

it("reads at most MAX_VALUE_DATASETS datasets and says it left the rest out", async () => {
  const fake = fakeQueries();
  const refs = Array.from({ length: MAX_VALUE_DATASETS + 1 }, (_, index) => ({
    dataset: `dataset_${String(index)}`,
    metric: "net_sales",
  }));
  const read = await readBookValues(
    fake.queries,
    person(["viewer"]),
    refs,
    Object.fromEntries(
      refs.map((ref) => [`${ref.dataset}.${ref.metric}`, DATE]),
    ),
    {
      current: { start: "2026-09-02", end: "2026-11-30" },
      comparison: { start: "2025-09-02", end: "2025-11-30" },
    },
    undefined,
  );
  expect(read.truncated).toBe(true);
  expect(fake.asked).toHaveLength(2 * MAX_VALUE_DATASETS);
  expect(fake.widest()).toBeLessThanOrEqual(4);
  expect(read.values.get("dataset_0.net_sales")?.value).toBe("120.50");
  expect(
    read.values.has(`dataset_${String(MAX_VALUE_DATASETS)}.net_sales`),
  ).toBe(false);
  // A demo refusal stops the reads that follow it.
  const refused = fakeQueries();
  const stopped = await readBookValues(
    {
      queryDataset: (principal, input, options) =>
        input.dataset === "dataset_0"
          ? Promise.reject(demoRefusal("demo_rate_limited", 61, "cap"))
          : refused.queries.queryDataset(principal, input, options),
    },
    { ...person(["viewer"]), kind: "anonymous", id: "anonymous" },
    refs.slice(0, 3),
    Object.fromEntries(
      refs.map((ref) => [`${ref.dataset}.${ref.metric}`, DATE]),
    ),
    {
      current: { start: "2026-09-02", end: "2026-11-30" },
      comparison: null,
    },
    undefined,
  );
  expect(refused.asked).toEqual([]);
  expect(
    [...stopped.values.values()].every((entry) => entry.value === null),
  ).toBe(true);
});

it("stops reading once the person's query allowance refuses, and passes the response signal", async () => {
  const refs = ["sales", "returns", "customers"].map((dataset) => ({
    dataset,
    metric: "net_sales",
  }));
  const signal = new AbortController().signal;
  const asked: string[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  const read = await readBookValues(
    {
      queryDataset: (_principal, input, options) => {
        asked.push(input.dataset);
        signals.push(options?.responseSignal);
        return Promise.reject(
          new ServiceError(429, "rate_limited", "Rate limited.", 30),
        );
      },
    },
    { ...person(["viewer"]), kind: "anonymous", id: "anonymous" },
    refs,
    Object.fromEntries(
      refs.map((ref) => [`${ref.dataset}.${ref.metric}`, DATE]),
    ),
    {
      current: { start: "2026-09-02", end: "2026-11-30" },
      comparison: { start: "2025-09-02", end: "2025-11-30" },
    },
    undefined,
    undefined,
    signal,
  );
  // One read is refused; the five that would follow are never asked.
  expect(asked).toEqual(["sales"]);
  expect(signals).toEqual([signal]);
  expect([...read.values.values()].every((entry) => entry.value === null)).toBe(
    true,
  );
});

it("reads a group's other metrics when one is denied by masking, within the read cap", async () => {
  const refs = ["net_sales", "profit", "plan_net_sales"].map((metric) => ({
    dataset: "sales",
    metric,
  }));
  const dates = Object.fromEntries(
    refs.map((ref) => [`${ref.dataset}.${ref.metric}`, DATE]),
  );
  const period = {
    current: { start: "2026-09-02", end: "2026-11-30" },
    comparison: { start: "2025-09-02", end: "2025-11-30" },
  };
  for (const named of [true, false]) {
    const fake = fakeQueries({ deny: ["profit"], named });
    const logged: string[] = [];
    const logger = {
      debug: () => undefined,
      info: () => undefined,
      error: () => undefined,
      warn: (message: string) => logged.push(message),
    };
    const read = await readBookValues(
      fake.queries,
      person(["viewer"]),
      refs,
      dates,
      period,
      undefined,
      logger,
    );
    // The reader returns values only; format and direction come from the tree.
    expect(read.values.get("sales.net_sales")).toMatchObject({
      value: netSales.value,
      comparison: netSales.comparison,
    });
    expect(read.values.get("sales.plan_net_sales")?.value).toBe("130");
    expect(read.values.get("sales.profit")).toMatchObject({
      value: null,
      comparison: null,
      change: null,
    });
    // Named: the group, then the group less the field, per range. Unnamed:
    // the group, then each metric alone, per range.
    expect(fake.asked).toHaveLength(named ? 4 : 8);
    expect(logged).toEqual([]);
  }
  // Retries spend only what the groups left of the cap.
  const wide = Array.from({ length: MAX_VALUE_DATASETS }, (_, index) => [
    { dataset: `d${String(index)}`, metric: "net_sales" },
    { dataset: `d${String(index)}`, metric: "profit" },
  ]).flat();
  const crowded = fakeQueries({ deny: ["profit"], named: true });
  const answer = await readBookValues(
    crowded.queries,
    person(["viewer"]),
    wide,
    Object.fromEntries(
      wide.map((ref) => [`${ref.dataset}.${ref.metric}`, DATE]),
    ),
    period,
    undefined,
  );
  expect(crowded.asked).toHaveLength(2 * MAX_VALUE_DATASETS);
  expect(answer.values.get("d0.net_sales")?.value).toBeNull();
});

it("logs the code of a failed read with the request id, never a value", async () => {
  const fake = fakeQueries({ refuse: ["sales"] });
  const lines: Record<string, unknown>[] = [];
  const logger = {
    debug: () => undefined,
    info: () => undefined,
    error: () => undefined,
    warn: (_message: string, fields?: Record<string, unknown>) =>
      lines.push(fields ?? {}),
  };
  await readBookValues(
    fake.queries,
    person(["viewer"]),
    [{ dataset: "sales", metric: "net_sales" }],
    { "sales.net_sales": DATE },
    { current: { start: "2026-09-02", end: "2026-11-30" }, comparison: null },
    "req-1",
    logger,
  );
  expect(lines).toEqual([{ code: "not_found", requestId: "req-1" }]);
});

it("answers get_page(guides) with the shell's tree as Markdown, audited, and links Guides", async () => {
  const events: AuditEvent[] = [];
  const guides = [
    {
      key: "start" as const,
      title: "Get started",
      pages: [
        {
          path: "guides/access",
          title: "Ask for access",
          subtitle: "Who to ask.",
          screens: [],
          reading_minutes: null,
          core: false,
        },
        {
          path: "help/find-your-way",
          title: "Find your way around",
          subtitle: "Move between screens.",
          screens: ["/", "/search"],
          reading_minutes: 2,
          core: true,
        },
      ],
    },
    {
      key: "book" as const,
      title: "Metrics Book",
      pages: [
        {
          path: "help/metrics-book",
          title: "Read the Metrics Book",
          subtitle: "Start with the guides.",
          screens: ["/book"],
          reading_minutes: 1,
          core: true,
        },
      ],
    },
  ];
  const book = createBookService({
    pages: catalog,
    pageService: {
      getShell: () => Promise.resolve({ groups: [], guides, guide_jobs: [] }),
    },
    catalog: {} as never,
    queries: {} as never,
    audit: {
      record: (event) => {
        events.push(event);
        return Promise.resolve();
      },
    },
  });
  expect(book.isBookPath("guides")).toBe(true);
  expect(book.isBookPath("guides/access")).toBe(false);
  const answer = await book.markdown(person(["viewer"]), "guides");
  expect(answer.link).toBe("/guides");
  // Guides is served under the pages section: with pages off, no link.
  const noPages = createBookService({
    pages: {
      ...catalog,
      shell: {
        ...catalog.shell,
        ui: { ...DEFAULT_UI, sections: { off: ["pages"] } },
      },
    } as never,
    pageService: {
      getShell: () => Promise.resolve({ groups: [], guides, guide_jobs: [] }),
    },
    catalog: {} as never,
    queries: {} as never,
    audit: { record: () => Promise.resolve() },
  });
  expect(
    (await noPages.markdown(person(["viewer"]), "guides")).link,
  ).toBeNull();
  expect(answer.markdown).toBe(
    [
      "# Guides",
      "Guides show a person how to use this app, screen by screen. Before you explain to a person how to do something in the app, read the guide for that screen.",
      "## Get started",
      '- Ask for access: Who to ask. Read it with get_page("guides/access").\n' +
        '- Find your way around: Move between screens. Screens: `/`, `/search`. Read it with get_page("help/find-your-way"), 2 min.',
      "## Metrics Book",
      'The business guides and areas are read with get_page("book"); these guides explain how to read the Metrics Book.',
      '- Read the Metrics Book: Start with the guides. Screens: `/book`. Read it with get_page("help/metrics-book"), 1 min.',
    ].join("\n\n") + "\n",
  );
  expect(events.at(-1)).toMatchObject({
    resource: { kind: "page", id: "guides" },
    decision: "allow",
  });
});

it("points get_page(guides) at the book alone when the Metrics Book section lists no guide", async () => {
  const book = createBookService({
    pages: catalog,
    pageService: {
      getShell: () =>
        Promise.resolve({
          groups: [],
          guides: [{ key: "book", title: "Metrics Book", pages: [] }],
          guide_jobs: [],
        }),
    },
    catalog: {} as never,
    queries: {} as never,
    audit: { record: () => Promise.resolve() },
  });
  const answer = await book.markdown(person(["viewer"]), "guides");
  expect(answer.markdown).toBe(
    [
      "# Guides",
      "Guides show a person how to use this app, screen by screen. Before you explain to a person how to do something in the app, read the guide for that screen.",
      "## Metrics Book",
      'The business guides and areas are read with get_page("book").',
    ].join("\n\n") + "\n",
  );
});

it("answers get_page(guides) with a plain line when no guide is listed for the caller", async () => {
  const book = createBookService({
    pages: catalog,
    pageService: {
      getShell: () =>
        Promise.resolve({ groups: [], guides: [], guide_jobs: [] }),
    },
    catalog: {} as never,
    queries: {} as never,
    audit: { record: () => Promise.resolve() },
  });
  const answer = await book.markdown(person(["viewer"]), "guides");
  expect(answer.markdown).toContain("No guide is listed for you.");
  // No guide, no job: the list is left out with them.
  expect(answer.markdown).not.toContain("Common jobs");
});

async function jobsAnswer(pages: PageCatalog) {
  const book = createBookService({
    pages,
    pageService: {
      getShell: () =>
        Promise.resolve({
          groups: [],
          guides: [
            {
              key: "follow",
              title: "Keep track",
              pages: [
                {
                  path: "help/alerts",
                  title: "Get alerts",
                  subtitle: "Hear when a number moves.",
                  screens: [],
                  reading_minutes: null,
                  core: true,
                },
              ],
            },
          ],
          guide_jobs: [
            {
              title: "Set an alert",
              line: "Follow a metric to hear when it moves.",
              path: "help/alerts",
              anchor: "follow-a-metric",
            },
          ],
        }),
    },
    catalog: {} as never,
    queries: {} as never,
    audit: { record: () => Promise.resolve() },
  });
  return book.markdown(person(["viewer"]), "guides");
}

it("lists the shell's common jobs in get_page(guides), each with its guide and section", async () => {
  const answer = await jobsAnswer(catalog);
  expect(
    answer.markdown.endsWith(
      [
        "## Common jobs",
        '- Set an alert: Follow a metric to hear when it moves. Read it with get_page("help/alerts"); in the app it opens at `/pages/help/alerts#follow-a-metric`.',
      ].join("\n\n") + "\n",
    ),
  ).toBe(true);
});

it("leaves the in-app address out of a common job when the pages section is off", async () => {
  const answer = await jobsAnswer({
    ...catalog,
    shell: {
      ...catalog.shell,
      ui: { ...DEFAULT_UI, sections: { off: ["pages"] } },
    },
  });
  expect(answer.markdown).toContain(
    '- Set an alert: Follow a metric to hear when it moves. Read it with get_page("help/alerts").',
  );
  expect(answer.markdown).not.toContain("in the app it opens");
});
