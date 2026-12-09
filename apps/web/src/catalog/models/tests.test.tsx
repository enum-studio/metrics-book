import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  modelTestsQuery,
  type ModelTest,
  type ModelTests,
  type TestStatus,
} from "../../api/catalog";
import type * as apiClient from "../../api/client";
import { close, openAt } from "../../pages/test-open";
import { lineageQuery, rootOnly } from "../lineage/queries";
import {
  checkSentence,
  detailsNote,
  testBuildsText,
  testsBadgeText,
} from "./tests";

// The generated client, through whatever fetch the test stubs.
vi.mock("../../api/client", async (importOriginal) => {
  const client = await importOriginal<typeof apiClient>();
  return {
    ...client,
    api: client.createApi({
      baseUrl: "https://app.example.test",
      fetch: (request) => fetch(request),
    }),
  };
});

afterEach(() => {
  close();
  vi.unstubAllGlobals();
});
const name = "fct_orders";
const id = "dbt_model:" + name;
const zero = { pass: 0, warn: 0, fail: 0, error: 0, skipped: 0 };
const run = "0b9c0000-0000-4000-8000-000000000001";
const earlier = "5a2d0000-0000-4000-8000-000000000002";
const served = "7f1e0000-0000-4000-8000-000000000003";
const result = (
  status: TestStatus,
  over: Partial<NonNullable<ModelTest["latest"]>> = {},
): NonNullable<ModelTest["latest"]> => ({
  run_id: run,
  status,
  failures: status === "fail" ? 37 : 0,
  message:
    status === "fail" ? "Got 37 results, configured to fail if != 0" : null,
  execution_ms: 412,
  recorded_at: "2026-11-28T14:03:11.000Z",
  ...over,
});
const answer = (over: Partial<ModelTests> = {}): ModelTests => ({
  model: name,
  details: "full",
  details_reason: null,
  latest_build: {
    run_id: run,
    finished_at: "2026-11-28T14:03:11.000Z",
    counts: { ...zero, pass: 41, warn: 2, fail: 1 },
    report_url: null,
  },
  served_build: {
    run_id: served,
    published_at: "2026-11-28T13:05:40.000Z",
    counts: { ...zero, pass: 44 },
    report_url: null,
  },
  tests: [
    {
      id: "test.model_level",
      column: null,
      name: "row_count_matches",
      namespace: "dbt_utils",
      kind: "generic",
      severity: "warn",
      target: null,
      arguments: { compare_model: "ref('stg_orders')" },
      latest: result("warn", { failures: 3, message: "Got 3 results" }),
      served: null,
      history: [],
    },
    {
      id: "test.rel",
      column: "customer_id",
      name: "relationships",
      namespace: null,
      kind: "generic",
      severity: "error",
      target: { model: "dim_customers", column: "customer_id" },
      arguments: { to: "dim_customers", field: "customer_id" },
      latest: result("fail"),
      served: result("pass", { run_id: served }),
      history: [
        {
          run_id: run,
          status: "fail",
          recorded_at: "2026-11-28T14:03:11.000Z",
        },
        {
          run_id: earlier,
          status: "fail",
          recorded_at: "2026-11-28T13:33:50.000Z",
        },
        {
          run_id: served,
          status: "pass",
          recorded_at: "2026-11-28T13:04:02.000Z",
        },
      ],
    },
    {
      id: "test.status",
      column: "status",
      name: "accepted_values",
      namespace: null,
      kind: "generic",
      severity: "error",
      target: null,
      arguments: { values: ["placed", "shipped"] },
      latest: result("pass"),
      served: result("pass"),
      history: [],
    },
    {
      id: "test.nn",
      column: "customer_id",
      name: "not_null",
      namespace: null,
      kind: "generic",
      severity: "error",
      target: null,
      arguments: {},
      latest: result("pass"),
      served: null,
      history: [],
    },
  ].map((test) => ({ description: null, code: null, ...test }) as ModelTest),
  ...over,
});
const parsed = answer;

it.each([
  [
    "all parts, served passed",
    parsed(),
    "41 passing · 2 warn · 1 failing in the latest build · served build passed",
  ],
  [
    "zero parts left out",
    parsed({
      latest_build: {
        run_id: run,
        finished_at: "2026-11-28T14:03:11.000Z",
        counts: { ...zero, pass: 5 },
        report_url: null,
      },
      served_build: null,
    }),
    "5 passing in the latest build",
  ],
  [
    "served counts equal the latest",
    parsed({
      latest_build: {
        run_id: run,
        finished_at: "2026-11-28T14:03:11.000Z",
        counts: { ...zero, pass: 44 },
        report_url: null,
      },
    }),
    "44 passing in the latest build",
  ],
  [
    "served build failing",
    parsed({
      served_build: {
        run_id: served,
        published_at: "2026-11-28T13:05:40.000Z",
        counts: { ...zero, pass: 40, fail: 2, error: 1 },
        report_url: null,
      },
    }),
    "41 passing · 2 warn · 1 failing in the latest build · served build: 3 failing",
  ],
  [
    "served build all skipped",
    parsed({
      served_build: {
        run_id: served,
        published_at: "2026-11-28T13:05:40.000Z",
        counts: { ...zero, skipped: 3 },
        report_url: null,
      },
    }),
    "41 passing · 2 warn · 1 failing in the latest build · served build: 3 skipped",
  ],
  [
    "served build with warnings and skips but no pass",
    parsed({
      served_build: {
        run_id: served,
        published_at: "2026-11-28T13:05:40.000Z",
        counts: { ...zero, warn: 2, skipped: 1 },
        report_url: null,
      },
    }),
    "41 passing · 2 warn · 1 failing in the latest build · served build: 2 warn, 1 skipped",
  ],
  [
    "served build ran no tests",
    parsed({
      served_build: {
        run_id: served,
        published_at: "2026-11-28T13:05:40.000Z",
        counts: zero,
        report_url: null,
      },
    }),
    "41 passing · 2 warn · 1 failing in the latest build · served build ran no tests of this model",
  ],
  [
    "latest build all skipped",
    parsed({
      latest_build: {
        run_id: run,
        finished_at: "2026-11-28T14:03:11.000Z",
        counts: { ...zero, skipped: 3 },
        report_url: null,
      },
    }),
    "3 skipped in the latest build · served build passed",
  ],
  [
    "latest build ran no tests",
    parsed({
      latest_build: {
        run_id: run,
        finished_at: "2026-11-28T14:03:11.000Z",
        counts: zero,
        report_url: null,
      },
      served_build: null,
    }),
    "The latest build ran no tests of this model",
  ],
  [
    // A partial build that ran one test: the counts are that build's, and
    // the API gives the tests it did not run no latest result.
    "partial latest build",
    parsed({
      latest_build: {
        run_id: run,
        finished_at: "2026-11-28T14:03:11.000Z",
        counts: { ...zero, pass: 1 },
        report_url: null,
      },
    }),
    "1 passing in the latest build · served build passed",
  ],
  [
    "no results yet",
    parsed({ latest_build: null, served_build: null }),
    "No test results yet",
  ],
  ["no tests", parsed({ tests: [], latest_build: null }), null],
])("writes the header badge: %s", (_case, data, text) => {
  expect(testsBadgeText(data)).toBe(text);
});

it.each([
  [
    "both builds",
    parsed(),
    "Latest build 28 Nov 2026, 14:03 UTC 0b9c0000 · served build 28 Nov 2026, 13:05 UTC 7f1e0000",
  ],
  [
    "only the served build",
    parsed({ latest_build: null }),
    "Served build 28 Nov 2026, 13:05 UTC 7f1e0000",
  ],
  ["no builds", parsed({ latest_build: null, served_build: null }), null],
])("names the builds with their time and run: %s", (_case, data, text) => {
  expect(testBuildsText(data)).toBe(text);
});

const root = {
  kind: "node" as const,
  node_kind: "dbt_model" as const,
  id,
  name,
  label: null,
  layer: "mart",
  depth: 0,
  from_template: false,
  table: null,
  columns: [
    {
      id: "dbt_column:fct_orders.customer_id",
      kind: "dbt_column" as const,
      name: "customer_id",
      description: "Customer",
      data_type: "varchar",
    },
    {
      id: "dbt_column:fct_orders.order_key",
      kind: "dbt_column" as const,
      name: "order_key",
      description: "Order",
      data_type: "varchar",
    },
  ],
};
async function open(view: string, data: ModelTests) {
  return openAt("/catalog/lineage/" + id + "?view=" + view, (client) => {
    seed(client, data);
  });
}
function seed(client: QueryClient, data: ModelTests) {
  client.setQueryData(
    lineageQuery(
      id,
      rootOnly({ up: 1, down: 1, level: "models", metrics: false }),
    ).queryKey,
    { root, nodes: [root], edges: [], truncated: false },
  );
  client.setQueryData(modelTestsQuery(name).queryKey, data);
}
const main = () => document.querySelector("main");
const text = () => main()?.textContent ?? "";
/** The fold-out button of the first test row of that name. */
const toggle = (test: string) =>
  Array.from(
    main()?.querySelectorAll<HTMLButtonElement>("button.test-toggle") ?? [],
  ).find((button) => button.textContent === test);
const details = (test: string) =>
  main()?.querySelector(`[role="group"][aria-label="Details of ${test}"]`);

it("shows the badge in the model header and nothing without tests", async () => {
  await open("documentation", parsed());
  const badge = document.querySelector('main [aria-label="Test results"]');
  expect(badge?.textContent).toBe(
    "41 passing · 2 warn · 1 failing in the latest build · served build passed",
  );
  const lines = Array.from(
    document.querySelectorAll('main [aria-label="Test builds"] li'),
    (line) => line.textContent,
  );
  expect(lines).toEqual([
    "Latest build 28 Nov 2026, 14:03 UTC 0b9c0000",
    "Served build 28 Nov 2026, 13:05 UTC 7f1e0000",
  ]);
  close();
  await open("documentation", parsed({ tests: [], latest_build: null }));
  expect(document.querySelector('[aria-label="Test results"]')).toBeNull();
});

it("links each build's run report only when the answer gives one", async () => {
  const link = (run: string) => `/api/v1/ops/runs/${run}`;
  const links = () =>
    Array.from(
      document.querySelectorAll<HTMLAnchorElement>(
        'main [aria-label="Test builds"] a',
      ),
      (a) => [a.textContent, a.getAttribute("href")],
    );
  const base = parsed();
  await open("documentation", {
    ...base,
    latest_build: base.latest_build && {
      ...base.latest_build,
      report_url: link(run),
    },
  });
  expect(links()).toEqual([["Run report", link(run)]]);
  close();
  await open("tests", parsed());
  expect(links()).toEqual([]);
  close();
  await open("tests", {
    ...base,
    served_build: base.served_build && {
      ...base.served_build,
      report_url: link(served),
    },
  });
  // The header and the Tests tab each link it.
  expect(links()).toEqual([
    ["Run report", link(served)],
    ["Run report", link(served)],
  ]);
});

it("lists model-level tests first, then a group per column in the order given", async () => {
  await open("tests", parsed());
  expect(
    document.querySelector('[aria-label="Model views"] [aria-current="page"]')
      ?.textContent,
  ).toBe("Tests");
  expect(
    Array.from(
      document.querySelectorAll("main th.table-group"),
      (cell) => cell.textContent,
    ),
  ).toEqual(["Model", "customer_id", "status"]);
  expect(
    Array.from(
      document.querySelectorAll("main tr.data-row > th"),
      (cell) => cell.textContent,
    ),
  ).toEqual([
    "row_count_matches · dbt_utils",
    "relationships→ dim_customers.customer_id",
    "not_null",
    "accepted_values",
  ]);
});

it("shows counts, messages, arguments and the served status at the full level", async () => {
  await open("tests", parsed());
  const body = text();
  expect(body).toContain("→ dim_customers.customer_id");
  expect(body).toContain("37 failing rows");
  expect(body).toContain("Got 37 results, configured to fail if != 0");
  // A passing test stays folded until a reader opens it.
  expect(body).not.toContain("values: placed, shipped");
  act(() => {
    toggle("accepted_values")?.click();
  });
  expect(text()).toContain("values: placed, shipped");
  expect(body).not.toContain("Failure counts and messages");
  expect(body).toContain("Latest build 28 Nov 2026, 14:03 UTC 0b9c0000");
  expect(body).toContain("Served build 28 Nov 2026, 13:05 UTC 7f1e0000");
  expect(body).not.toContain("Run report");
  const rows = Array.from(main()?.querySelectorAll("tr.data-row") ?? []);
  const relationships = rows[1];
  const cells = Array.from(relationships?.querySelectorAll("td") ?? [], (c) =>
    c.textContent.trim(),
  );
  expect(cells).toContain("✗fail");
  expect(cells).toContain("✓pass");
  const passing = rows[3];
  expect(
    Array.from(
      passing?.querySelectorAll("td") ?? [],
      (c) => c.textContent,
    ).filter((value) => value === "✓pass").length,
  ).toBe(1);
});

it("labels each history mark with its status and time, newest on the right", async () => {
  await open("tests", parsed());
  const marks = Array.from(
    document.querySelectorAll(
      'ul[aria-label^="History of relationships"] [role="img"]',
    ),
    (mark) => mark.getAttribute("aria-label"),
  );
  expect(marks).toEqual([
    "pass, 28 Nov 2026, 13:04 UTC",
    "fail, 28 Nov 2026, 13:33 UTC",
    "fail, 28 Nov 2026, 14:03 UTC",
  ]);
});

it("labels the results of a test on a locked column as withheld, with the reason", async () => {
  await open(
    "tests",
    parsed({
      withheld_fields: [
        {
          field: "status",
          tag: "pii",
          code: "policy_tags.lineage_untagged",
          origin: "shop.orders.email",
          suggestion: "mb tags apply pii fct_orders.status",
        },
      ],
    }),
  );
  const labels = Array.from(
    main()?.querySelectorAll("[data-test-withheld]") ?? [],
    (label) => [label.getAttribute("data-test-withheld"), label.textContent],
  );
  expect(labels).toEqual([
    [
      "test.status",
      "Results withheld: status is derived from shop.orders.email, which carries pii, without declaring it",
    ],
  ]);
  // No row claims a field, so no note above the table repeats it.
  expect(main()?.querySelector("[data-withheld-fields]")).toBeNull();
});

it("notes above the table a withheld field no test row names, and keeps a test that did not run as No result", async () => {
  // The API sends no arguments for a test touching a flagged column, and no
  // column when only the effective column is set: no row can claim email.
  const tests = answer().tests.map((test) =>
    test.id === "test.status" ? { ...test, latest: null } : test,
  );
  await open(
    "tests",
    parsed({
      tests,
      withheld_fields: [
        {
          field: "status",
          tag: "pii",
          code: "policy_tags.lineage_untagged",
          origin: "shop.orders.email",
          suggestion: "mb tags apply pii fct_orders.status",
        },
        {
          field: "email_domain",
          tag: "pii",
          code: "policy_tags.lineage_untagged",
          origin: "shop.orders.email",
          suggestion: "mb tags apply pii fct_orders.email_domain",
        },
      ],
    }),
  );
  const note = main()?.querySelector("[data-withheld-fields]");
  expect(note?.getAttribute("data-withheld-fields")).toBe("email_domain");
  expect(note?.textContent).toContain(
    "Results of tests that read 1 column are withheld for everyone.",
  );
  expect(note?.querySelector("details summary")?.textContent).toBe(
    "How to fix",
  );
  const row = main()
    ?.querySelector('[data-test-withheld="test.status"]')
    ?.closest("tr");
  expect(row?.textContent).toContain("No result");
  expect(row?.textContent).not.toContain("Withheld");
});

it("hides counts, messages and arguments at the status level and says why", async () => {
  // As the API answers at status: no failures, message or arguments in
  // either build, and opaque ids.
  const withheld = (value: ModelTest["latest"]) =>
    value === null ? null : { ...value, failures: null, message: null };
  const hidden = (test: ModelTest, index: number): ModelTest => ({
    ...test,
    id: `t_${String(index).padStart(16, "0")}`,
    arguments: null,
    latest: withheld(test.latest),
    served: withheld(test.served),
  });
  await open(
    "tests",
    parsed({
      details: "status",
      details_reason: "access",
      tests: answer().tests.map(hidden),
    }),
  );
  const body = text();
  expect(body).toContain(
    "Failure counts and messages need query access to every dataset behind this model.",
  );
  expect(body).not.toContain("failing rows");
  expect(body).not.toContain("Got 37 results");
  expect(body).not.toContain("values:");
  expect(body).toContain("→ dim_customers.customer_id");
});

it.each([
  [null, null],
  [
    "access",
    "Failure counts and messages need query access to every dataset behind this model.",
  ],
  [
    "no_scope",
    "Failure counts and messages are not shown for this model because its upstream datasets could not be determined.",
  ],
  [
    "anonymous",
    "Failure counts and messages are not shown on the public demo.",
  ],
] as const)("words why details are held back: %s", (reason, note) => {
  expect(
    detailsNote(
      parsed({
        details: reason === null ? "full" : "status",
        details_reason: reason,
      }),
    ),
  ).toBe(note);
});

it("leaves a gap between the build line and the first group", async () => {
  await open("tests", parsed());
  const table = document.querySelector(
    'main section[aria-label="Model tests"] .data-table',
  );
  expect(table?.parentElement?.className).toBe("mt-4");
  const before = table?.parentElement?.previousElementSibling;
  expect(before?.className).toBe("page-note");
  expect(before?.querySelector('[aria-label="Test builds"]')).not.toBeNull();
});

// The page's list style is for Documentation's markdown only; it once drew a
// disc over every history mark.
it("keeps the documentation list style off the history strip and the chips", async () => {
  const css = readFileSync(
    resolve(process.cwd(), "src/catalog/lineage/lineage.css"),
    "utf8",
  );
  expect(css).not.toMatch(/\.lineage-inspect\s+(ul|ol)\b/u);
  expect(css).toMatch(/\.lineage-prose ul,\s*\.lineage-prose ol\s*\{/u);
  await open("tests", parsed());
  const strip = document.querySelector('ul[aria-label^="History of"]');
  expect(strip).not.toBeNull();
  expect(strip?.closest(".lineage-prose")).toBeNull();
  close();
  await open("documentation", parsed());
  expect(
    document.querySelector('[aria-label="Model documentation"] .lineage-prose'),
  ).not.toBeNull();
});

it("says when the latest and the served build ran none of the model's tests", async () => {
  // The API takes both builds from build evidence, so either may have run
  // no test of the model: zero counts, no latest or served result, and the
  // older results only in history.
  const base = parsed();
  const quiet = parsed({
    latest_build: base.latest_build && { ...base.latest_build, counts: zero },
    served_build: base.served_build && { ...base.served_build, counts: zero },
    tests: base.tests.map((test) => ({ ...test, latest: null, served: null })),
  });
  await open("tests", quiet);
  const body = text();
  expect(body).toContain("The latest build ran no tests of this model");
  expect(body).toContain("Latest build 28 Nov 2026, 14:03 UTC 0b9c0000");
  expect(body).toContain("Served build 28 Nov 2026, 13:05 UTC 7f1e0000");
  expect(body).not.toContain("passing");
  const latest = Array.from(
    main()?.querySelectorAll("tr.data-row") ?? [],
    (row) => row.querySelectorAll("td")[1]?.textContent,
  );
  expect(latest).toEqual(base.tests.map(() => "No result"));
  close();
  await open("documentation", {
    ...quiet,
    latest_build: base.latest_build,
  });
  expect(
    document.querySelector('main [aria-label="Test results"]')?.textContent,
  ).toBe(
    "41 passing · 2 warn · 1 failing in the latest build · served build ran no tests of this model",
  );
});

it("says so when there are no tests", async () => {
  await open("tests", parsed({ tests: [], latest_build: null }));
  expect(text()).toContain("This model has no dbt tests.");
});

it("shows a chip per test under its column's name, from the latest status", async () => {
  await open("columns", parsed());
  const row = (column: string) =>
    Array.from(document.querySelectorAll("main tbody tr")).find(
      (tr) => tr.querySelector("th a")?.textContent === column,
    );
  // No column of their own, so the description keeps its width.
  expect(
    Array.from(
      document.querySelectorAll("main thead th"),
      (cell) => cell.textContent,
    ),
  ).toEqual(["Column", "Type", "Description"]);
  const chips = (column: string) =>
    Array.from(row(column)?.querySelectorAll("th li") ?? [], (chip) => [
      chip.textContent,
      chip.getAttribute("aria-label"),
    ]);
  expect(chips("customer_id")).toEqual([
    ["relationships ✗", "relationships: failing"],
    ["not_null ✓", "not_null: passing"],
  ]);
  expect(chips("order_key")).toEqual([]);
});

// The palette rules (apps/cli palettes/rules.py) hold ink and the better,
// worse and warning roles at 4.5:1 on surface in both themes, so the chip
// draws its text in ink on surface and colours only the glyph. The badge
// ground is the accent's and holds only badge-ink.
it("draws each chip neutral, in ink on surface, and colours only its glyph", async () => {
  await open("columns", parsed());
  const chips = Array.from(document.querySelectorAll("main tbody th li"));
  expect(chips.length).toBeGreaterThan(0);
  const tones = /\btext-(better|worse|warning|ink-muted|badge-ink)\b/u;
  for (const chip of chips) {
    const classes = chip.className.split(/\s+/u);
    expect(classes).toEqual(expect.arrayContaining(["bg-surface", "text-ink"]));
    expect(classes).not.toContain("badge");
    expect(chip.className).not.toMatch(tones);
    const glyph = chip.querySelector("[data-glyph]");
    expect(glyph?.className).toMatch(tones);
  }
  const failing = chips.find((chip) =>
    chip.getAttribute("aria-label")?.endsWith("failing"),
  );
  expect(failing?.querySelector("[data-glyph]")?.className).toBe("text-worse");
});

it("fetches the tests once for the badge, the Columns view and the Tests view", async () => {
  const endpoint = "/api/v1/catalog/models/" + name + "/tests";
  const requests: string[] = [];
  vi.stubGlobal("fetch", (input: Request) => {
    const url = new URL(input.url);
    // The sidebar finds the model's folder through the model search.
    if (url.pathname === "/api/v1/catalog/models")
      return Promise.resolve(
        Response.json({ models: [], total: 0, next_offset: null }),
      );
    if (url.pathname !== endpoint) return Promise.resolve(Response.json(null));
    requests.push(url.search);
    return Promise.resolve(Response.json(answer()));
  });
  const { router } = await openAt(
    "/catalog/lineage/" + id + "?view=columns",
    (client) => {
      client.setQueryData(
        lineageQuery(
          id,
          rootOnly({ up: 1, down: 1, level: "models", metrics: false }),
        ).queryKey,
        { root, nodes: [root], edges: [], truncated: false },
      );
      // The test client fetches nothing by default; this query must.
      client.setQueryDefaults(["catalog", "model-tests"], { enabled: true });
    },
  );
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(
      document.querySelector('main [aria-label="Test results"]')?.textContent,
    ).toContain("in the latest build");
    expect(text()).toContain("relationships ✗");
  });
  const tab = Array.from(
    document.querySelectorAll<HTMLAnchorElement>(
      '[aria-label="Model views"] a',
    ),
  ).find((link) => link.textContent === "Tests");
  await act(async () => {
    tab?.click();
    await router.load();
  });
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(text()).toContain("37 failing rows");
  });
  expect(requests).toEqual(["?history=10"]);
});

it("opens a failing or warning test and keeps a passing one folded", async () => {
  await open("tests", parsed());
  expect(toggle("relationships")?.getAttribute("aria-expanded")).toBe("true");
  expect(toggle("row_count_matches")?.getAttribute("aria-expanded")).toBe(
    "true",
  );
  expect(toggle("not_null")?.getAttribute("aria-expanded")).toBe("false");
  expect(details("not_null")).toBeNull();
  const relationships = details("relationships")?.textContent ?? "";
  expect(relationships).toContain(
    "Every customer_id value matches customer_id in dim_customers.",
  );
  expect(relationships).toContain("37 failing rows");
  expect(relationships).toContain("The catalog keeps the count, not the rows");
  expect(relationships).toContain("dbt: Got 37 results");
});

it("folds a passing test out to what it checks", async () => {
  await open("tests", parsed());
  const button = toggle("not_null");
  act(() => {
    button?.click();
  });
  expect(button?.getAttribute("aria-expanded")).toBe("true");
  const group = details("not_null");
  expect(button?.getAttribute("aria-controls")).toBe(group?.id);
  const body = group?.textContent ?? "";
  expect(body).toContain("No description.");
  expect(body).toContain("customer_id is never null.");
  expect(body).toContain("fct_orders.customer_id");
  expect(body).toContain("not_null (dbt)");
  expect(body).toContain("error: a failure stops publish");
  expect(body).toContain("0 failing rows");
  expect(body).toContain("This test's SQL is not shown.");
  // A business screen carries no config key or file to edit.
  expect(body).not.toContain("stack.yml");
  expect(body).not.toContain("yml");
  act(() => {
    button?.click();
  });
  expect(details("not_null")).toBeNull();
});

it("folds out a row when its row is clicked anywhere", async () => {
  await open("tests", parsed());
  const row = toggle("not_null")?.closest("tr");
  act(() => {
    row?.querySelector("td")?.click();
  });
  expect(toggle("not_null")?.getAttribute("aria-expanded")).toBe("true");
});

it("shows a singular test's description and its published SQL", async () => {
  const singular: ModelTest = {
    id: "test.columns_match",
    column: null,
    name: "assert_columns_match_the_yml",
    namespace: null,
    kind: "singular",
    severity: "error",
    target: null,
    arguments: {},
    description: "Every column the model's yml declares exists in the model.",
    code: {
      raw_code: "select name from {{ ref('fct_orders') }} where false",
      compiled_code: 'select name from "db"."marts"."fct_orders" where false',
    },
    latest: result("pass"),
    served: null,
    history: [],
  };
  await open("tests", parsed({ tests: [singular] }));
  act(() => {
    toggle("assert_columns_match_the_yml")?.click();
  });
  const group = details("assert_columns_match_the_yml");
  const body = group?.textContent ?? "";
  expect(body).toContain(
    "Every column the model's yml declares exists in the model.",
  );
  expect(body).toContain("Singular test: a SQL file of its own");
  expect(body).toContain("Its query returns the rows that break its rule.");
  expect(group?.querySelector("pre")?.textContent).toBe(
    "select name from {{ ref('fct_orders') }} where false",
  );
  const compiled = Array.from(group?.querySelectorAll("button") ?? []).find(
    (button) => button.textContent === "Compiled SQL",
  );
  act(() => {
    compiled?.click();
  });
  expect(
    group?.querySelector('pre[aria-label^="Compiled SQL"]')?.textContent,
  ).toBe('select name from "db"."marts"."fct_orders" where false');
});

it("says why no test of the model shows failing rows", async () => {
  const withheld = (value: ModelTest["latest"]) =>
    value === null ? null : { ...value, failures: null, message: null };
  await open(
    "tests",
    parsed({
      details: "status",
      details_reason: "no_scope",
      tests: answer().tests.map((test) => ({
        ...test,
        arguments: null,
        latest: withheld(test.latest),
      })),
    }),
  );
  expect(details("relationships")?.textContent).toContain(
    "Failure counts and messages are not shown for this model because its upstream datasets could not be determined.",
  );
});

it("says when one test's failing rows are not shown at the full level", async () => {
  const withheld = (value: ModelTest["latest"]) =>
    value === null ? null : { ...value, failures: null, message: null };
  await open(
    "tests",
    parsed({
      tests: answer().tests.map((test) =>
        test.name === "relationships"
          ? { ...test, arguments: null, latest: withheld(test.latest) }
          : test,
      ),
    }),
  );
  expect(details("relationships")?.textContent).toContain(
    "Failing rows are not shown for this test",
  );
});

it.each([
  ["unique", { name: "unique" }, "Every value of customer_id is unique."],
  [
    "accepted_values without its list",
    { name: "accepted_values", arguments: null },
    "customer_id only holds the test's accepted values.",
  ],
  [
    "relationships without a resolved target",
    { name: "relationships", target: null },
    "Every customer_id value matches a row in another model.",
  ],
  [
    "a package test",
    { name: "expression_is_true", namespace: "dbt_utils" },
    "The expression_is_true test from dbt_utils.",
  ],
  [
    "a project's own generic test",
    { name: "is_positive" },
    "The project's own is_positive test.",
  ],
  [
    "a model-level test",
    { name: "unique", column: null },
    "Every value of the column is unique.",
  ],
])("says what a test checks: %s", (_case, over, sentence) => {
  const base = answer().tests[3];
  if (base === undefined) throw new Error("fixture");
  expect(checkSentence({ ...base, ...over })).toBe(sentence);
});
