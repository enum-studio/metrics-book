import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { close, openAt } from "../../pages/test-open";
import { lineageQuery, rootOnly } from "../lineage/queries";
import type { QueryClient } from "@tanstack/react-query";
import { sourcesQuery } from "../pipelines/queries";
import { utcDateTime } from "../../shell/dates";

afterEach(() => {
  close();
  vi.unstubAllGlobals();
});
const name = "int_orders";
const id = "dbt_model:" + name;
const measured = "2026-11-24T10:15:30Z";
const root = {
  kind: "node" as const,
  node_kind: "dbt_model" as const,
  id,
  name,
  label: null,
  layer: "intermediate",
  depth: 0,
  from_template: false,
  table: null,
  columns: [
    {
      id: "dbt_column:int_orders.order_key",
      kind: "dbt_column" as const,
      name: "order_key",
      description: "Order identifier",
      data_type: "varchar",
    },
  ],
};
async function openView(view: string, seed: (client: QueryClient) => void) {
  return openAt("/catalog/lineage/" + id + "?view=" + view, (client) => {
    client.setQueryData(
      lineageQuery(
        id,
        rootOnly({ up: 1, down: 1, level: "models", metrics: false }),
      ).queryKey,
      { root, nodes: [root], edges: [], truncated: false },
    );
    seed(client);
  });
}
it("opens authored dbt by default and switches to compiled SQL for the same publication", async () => {
  await openView("sql", (client) => {
    client.setQueryData(["catalog", "model-sql", name], {
      name,
      git_sha: "abc",
      raw_code: "{{ staging_contract() }}",
      compiled_code: "select order_key from source_orders",
    });
  });
  const code = () => document.querySelector("main pre")?.textContent;
  expect(code()).toBe("{{ staging_contract() }}");
  const compiled = document.querySelector<HTMLButtonElement>(
    '[aria-label="SQL version"] button:nth-child(2)',
  );
  expect(compiled).not.toBeNull();
  act(() => {
    compiled?.click();
  });
  expect(code()).toBe("select order_key from source_orders");
  expect(compiled?.getAttribute("aria-pressed")).toBe("true");
});
it("shows published preview rows including zero and null and the capture time", async () => {
  await openView("preview", (client) => {
    client.setQueryData(["catalog", "model-preview", name], {
      columns: ["quantity", "order_key"],
      rows: [[0, null]],
      captured_at: measured,
    });
  });
  expect(
    Array.from(
      document.querySelectorAll(
        '[aria-label="Model data preview"] tbody tr.data-row > th, [aria-label="Model data preview"] tbody tr.data-row .data-value',
      ),
      (c) => c.textContent,
    ),
  ).toEqual(["0", "NULL"]);
  expect(
    document.querySelector<HTMLTimeElement>(
      '[aria-label="Model data preview"] time',
    )?.dateTime,
  ).toBe(measured);
});
it("marks a masked preview column with its tag and the mask the reader gets", async () => {
  const seed = (client: QueryClient) => {
    client.setQueryData(["catalog", "model-preview", name], {
      columns: ["quantity", "order_key"],
      rows: [[1, "h_3f9a1c27e0b4d855"]],
      captured_at: measured,
      masked_fields: [{ field: "order_key", tag: "pii", mask: "sha256" }],
    });
  };
  await openView("preview", seed);
  const headers = Array.from(
    document.querySelectorAll('[aria-label="Model data preview"] thead th'),
  );
  expect(headers[0]?.querySelector("[data-policy-tag]")).toBeNull();
  const chip = headers[1]?.querySelector("[data-policy-tag]");
  expect(chip?.getAttribute("data-policy-tag")).toBe("pii");
  expect(
    chip
      ?.querySelector("[data-policy-tag-mask]")
      ?.getAttribute("data-policy-tag-mask"),
  ).toBe("sha256");
  close();
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(width < 640px)",
  }));
  await openView("preview", seed);
  // A phone card writes the chips beside the value, not only in the heading.
  const cell = document.querySelectorAll(
    '[aria-label="Model data preview"] tr.data-row td',
  )[1];
  const card = cell?.querySelector(".data-card-label [data-policy-tag]");
  expect(card?.getAttribute("data-policy-tag")).toBe("pii");
  expect(cell?.querySelector(".data-card-label")?.textContent).toContain(
    "hashed for you",
  );
});
it("retains the latest measured profile and date when a later request fails", async () => {
  await openView("preview", (client) => {
    client.setQueryData(["catalog", "model-profile", name], {
      can_request: true,
      pending: false,
      status: "failed",
      profile: {
        measured_at: measured,
        row_count: 50,
        sampled: true,
        sample_limit: 50,
        columns: [
          {
            name: "order_key",
            null_count: 1,
            non_null_count: 49,
            distinct_count: 42,
          },
        ],
      },
    });
  });
  expect(
    document.querySelector<HTMLTimeElement>('[aria-label="Model columns"] time')
      ?.dateTime,
  ).toBe(measured);
  expect(document.querySelector("main")?.textContent).toContain(
    "50 sampled rows",
  );
  expect(document.querySelector("main")?.textContent).toContain(
    "latest profile run failed",
  );
  // The fill bar says what Non-null and Null counts did; the statistics
  // dialog keeps the counts.
  expect(
    Array.from(
      document.querySelectorAll('[aria-label="Model columns"] thead th'),
      (c) => c.textContent,
    ),
  ).toEqual(["Column", "Type", "Description", "Distinct", "Distribution"]);
  expect(
    Array.from(
      document.querySelectorAll(
        '[aria-label="Model columns"] tbody tr.data-row > th, [aria-label="Model columns"] tbody tr.data-row .data-value',
      ),
      (c) => c.textContent,
    ).slice(-2),
  ).toEqual(["42", "98% filled"]);
  const showModal = vi.fn(function (this: HTMLDialogElement) {
    this.open = true;
  });
  const original = Object.getOwnPropertyDescriptor(
    HTMLDialogElement.prototype,
    "showModal",
  );
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value: showModal,
  });
  try {
    act(() => {
      document
        .querySelector<HTMLButtonElement>(
          '[aria-label="Statistics for order_key"]',
        )
        ?.click();
    });
    expect(showModal).toHaveBeenCalledOnce();
    const legend = document.querySelector("dialog dl");
    expect(legend?.textContent).toContain("Distinct values42");
    expect(legend?.textContent).toContain("Additional occurrences7");
    expect(legend?.textContent).toContain("Null1");
  } finally {
    if (original)
      Object.defineProperty(HTMLDialogElement.prototype, "showModal", original);
    else Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  }
});

it("shows the declared column role and excludes an incompatible baseline", async () => {
  await openView("preview", (client) => {
    client.setQueryData(["catalog", "model-profile", name], {
      can_request: true,
      pending: false,
      status: "passed",
      profile: {
        measured_at: measured,
        row_count: 80,
        sampled: false,
        sample_limit: 10000,
        columns: [
          {
            name: "order_key",
            non_null_count: 80,
            null_count: 0,
            distinct_count: 75,
            classification: {
              role: "identifier",
              reason: "declared_role",
              version: 1,
            },
            metrics: {},
          },
        ],
      },
      comparison: { status: "incomparable", previous: null },
    });
  });
  expect(
    document.querySelector('[aria-label="Model columns"] tbody td')
      ?.textContent,
  ).toBe("varcharIdentifier");
  expect(document.querySelector("main")?.textContent).toContain(
    "previous profile used a different",
  );
  expect(document.querySelector("main")?.textContent).not.toContain(
    "Compared with",
  );
});

it("opens raw table data and preserves access to its lineage", async () => {
  const table = "raw_sample_ecommerce.order_lines";
  await openAt(
    "/catalog/lineage/raw_table:" + table + "?view=preview",
    (client) => {
      client.setQueryData(["catalog", "raw-table-preview", table], {
        columns: ["quantity", "order_key"],
        rows: [[0, null]],
        captured_at: measured,
      });
      client.setQueryData(sourcesQuery.queryKey, {
        sources: [
          {
            id: "source:sample_ecommerce",
            name: "sample_ecommerce",
            label: "Sample ecommerce",
            description: null,
            resources: [
              {
                id: "resource:sample_ecommerce.order_lines",
                name: "order_lines",
                description: null,
                label: "Order lines",
                tables: [
                  {
                    id: "raw_table:" + table,
                    name: "order_lines",
                    description: "One row per order line.",
                    label: "Order lines",
                  },
                ],
              },
            ],
          },
        ],
        truncated: false,
      });
    },
  );
  expect(
    document.querySelector(
      'nav[aria-label="Raw table views"] a[aria-current="page"]',
    )?.textContent,
  ).toBe("Preview");
  expect(document.querySelector("main h1")?.textContent).toBe("Order lines");
  expect(document.querySelector("main")?.textContent).toContain(
    "One row per order line.",
  );
  expect(
    document.querySelector('main a[href*="#pipeline-resource"]')?.textContent,
  ).toBe("Sample ecommerce · Order lines");
  expect(
    Array.from(
      document.querySelectorAll(
        "main tbody tr.data-row > th, main tbody tr.data-row .data-value",
      ),
      (cell) => cell.textContent,
    ),
  ).toEqual(["0", "NULL"]);
  expect(document.querySelector<HTMLTimeElement>("main time")?.dateTime).toBe(
    measured,
  );
  const lineage = document.querySelector(
    'nav[aria-label="Raw table views"] a[href*="view=lineage"]',
  );
  expect(lineage?.textContent).toBe("Lineage");
});

it("shows saved statistics, types and declared keys for the qualified raw table", async () => {
  const table = "raw_sample_ecommerce.order_lines";
  const tableId = "raw_table:" + table;
  const tableNode = {
    ...root,
    id: tableId,
    node_kind: "raw_table" as const,
    name: "order_lines",
    columns: [
      {
        id: "raw_column:" + table + ".line_key",
        kind: "raw_column" as const,
        name: "line_key",
        data_type: "text",
        primary_key: true,
        description: "Source line identifier.",
      },
      {
        id: "raw_column:" + table + ".quantity",
        kind: "raw_column" as const,
        name: "quantity",
        data_type: "bigint",
      },
    ],
  };
  await openAt("/catalog/lineage/" + tableId + "?view=columns", (client) => {
    client.setQueryData(["catalog", "raw-table-profile", table], {
      status: "passed",
      pending: false,
      can_request: false,
      profile: {
        measured_at: measured,
        row_count: 50,
        sampled: false,
        columns: [
          {
            name: "untagged_field",
            data_type: "decimal",
            null_count: 0,
            non_null_count: 50,
            distinct_count: 18,
          },
          {
            name: "quantity",
            null_count: 2,
            non_null_count: 48,
            distinct_count: 5,
          },
        ],
      },
    });
    client.setQueryData(
      lineageQuery(
        tableId,
        rootOnly({ up: 1, down: 1, level: "models", metrics: false }),
      ).queryKey,
      { root: tableNode, nodes: [tableNode], edges: [], truncated: false },
    );
  });
  const columns = document.querySelector('[aria-label="Raw table columns"]');
  expect(columns?.textContent).toContain(
    "line_keytextSource line identifier.Primary key",
  );
  expect(columns?.textContent).toContain("quantitybigint——5");
  expect(columns?.querySelector("time")?.dateTime).toBe(measured);
  expect(
    columns?.querySelector('[aria-label="Statistics for quantity"]'),
  ).not.toBeNull();
  expect(columns?.textContent).not.toContain("Run profiler");
  const extra = columns
    ?.querySelector('[aria-label="Statistics for untagged_field"]')
    ?.closest("tr");
  expect(extra?.textContent).toContain("untagged_fielddecimal—");
  expect(extra?.querySelector("a")).toBeNull();
});

it("opens ordinary raw columns without starting a demo profile request", async () => {
  const name = "raw_shop.orders";
  const id = "raw_table:" + name;
  const table = {
    ...root,
    id,
    name: "orders",
    node_kind: "raw_table" as const,
  };
  const { client } = await openAt(
    "/catalog/lineage/" + id + "?view=columns",
    (client) => {
      client.setQueryData(
        lineageQuery(
          id,
          rootOnly({ up: 1, down: 1, level: "models", metrics: false }),
        ).queryKey,
        {
          root: table,
          nodes: [table],
          edges: [],
          truncated: false,
        },
      );
    },
  );
  expect(
    document.querySelector('[aria-label="Raw table columns"]')?.textContent,
  ).toContain("order_key");
  const profile = client
    .getQueryCache()
    .find({ queryKey: ["catalog", "raw-table-profile", name] });
  expect(profile?.isActive() ?? false).toBe(false);
  expect(profile?.state.fetchStatus ?? "idle").toBe("idle");
});

it("shows each category's measured count and share of the entire sample", async () => {
  await openView("preview", (client) => {
    client.setQueryData(["catalog", "model-profile", name], {
      can_request: false,
      pending: false,
      status: "passed",
      profile: {
        measured_at: measured,
        row_count: 100,
        sampled: false,
        sample_limit: 10000,
        columns: [
          {
            name: "order_key",
            null_count: 5,
            non_null_count: 95,
            distinct_count: 4,
            classification: {
              role: "category",
              reason: "declared_role",
              version: 1,
            },
            metrics: { blank_count: 0, short_count: 95 },
            category_frequencies: {
              buckets: [{ label: "Null", count: 60 }, { count: 25 }],
              other_count: 10,
            },
          },
        ],
      },
    });
  });
  const original = Object.getOwnPropertyDescriptor(
    HTMLDialogElement.prototype,
    "showModal",
  );
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = true;
    },
  });
  try {
    act(() => {
      document
        .querySelector<HTMLButtonElement>(
          '[aria-label="Statistics for order_key"]',
        )
        ?.click();
    });
    const dialog = document.querySelector("dialog[open][aria-labelledby]");
    expect(dialog?.getAttribute("closedby")).toBe("any");
    const rows = Array.from(dialog?.querySelectorAll("tbody tr") ?? [], (row) =>
      Array.from(
        row.querySelectorAll("th,td"),
        (cell) => cell.textContent,
      ).filter(Boolean),
    );
    expect(rows).toEqual([
      ["Null", "60", "60%"],
      ["Category 2 (unnamed)", "25", "25%"],
      ["Other values (combined)", "10", "10%"],
      ["Null (missing)", "5", "5%"],
    ]);
    expect(dialog?.textContent).not.toMatch(
      /Additional occurrences|Short strings/,
    );
  } finally {
    if (original)
      Object.defineProperty(HTMLDialogElement.prototype, "showModal", original);
    else Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  }
});

it.each([
  {
    role: "boolean",
    heading: "Boolean values",
    metrics: { true_count: 57, false_count: 38 },
    text: ["True57 · 57%", "False38 · 38%", "Null5 · 5%"],
  },
  {
    role: "text",
    heading: "Text length",
    metrics: {
      blank_count: 5,
      length_1_to_8_count: 10,
      length_9_to_32_count: 25,
      length_33_to_128_count: 50,
      length_over_128_count: 5,
      whitespace_count: 5,
      multiword_count: 57,
    },
    text: [
      "Empty strings5 · 5%",
      "33–128 characters50 · 50%",
      "Whitespace only5",
      "Multiple words57",
    ],
  },
  {
    role: "structured_text",
    reason: "code_shape",
    heading: "Text length",
    metrics: {
      blank_count: 0,
      length_1_to_8_count: 15,
      length_9_to_32_count: 80,
      length_33_to_128_count: 0,
      length_over_128_count: 0,
      format_match_count: 85,
    },
    text: ["Code pattern matches85", "Outside the inferred format10"],
  },
  {
    role: "identifier",
    heading: "Key multiplicity",
    metrics: { unique_key_count: 65, duplicate_key_count: 10 },
    text: [
      "Rows with a unique key65 · 65%",
      "Rows with a repeated key30 · 30%",
      "Missing keys5 · 5%",
      "Distinct keys75",
      "Repeated distinct keys10",
      "Excess rows20",
    ],
  },
  {
    role: "integer",
    heading: "Numeric summary",
    metrics: {
      positive_count: 95,
      zero_count: 0,
      negative_count: 0,
      non_finite_count: 0,
    },
    distribution: {
      numeric_distribution: {
        min: "9007199254740993",
        p25: "9007199254740994",
        median: "9007199254740995",
        p75: "9007199254740996",
        max: "9007199254740997",
        buckets: [
          { upper: "9007199254740994", count: 22 },
          { upper: "9007199254740997", count: 73 },
        ],
      },
    },
    text: [
      "9007199254740993",
      "9007199254740997",
      "23.16%",
      "Share of finite values",
    ],
  },
  {
    role: "decimal",
    heading: "Numeric summary",
    metrics: {
      positive_count: 95,
      zero_count: 0,
      negative_count: 0,
      non_finite_count: 0,
    },
    distribution: {
      numeric_distribution: {
        min: "0.0001",
        p25: "1.0025",
        median: "2.0050",
        p75: "3.0075",
        max: "999999999999999.9999",
        buckets: [{ upper: "999999999999999.9999", count: 95 }],
      },
    },
    text: ["0.0001", "2.0050", "999999999999999.9999"],
  },
  {
    role: "float",
    heading: "Numeric summary",
    metrics: {
      positive_count: 85,
      zero_count: 0,
      negative_count: 5,
      non_finite_count: 5,
    },
    distribution: {
      numeric_distribution: {
        min: "-1.2",
        p25: "0.9",
        median: "1.5",
        p75: "2.7",
        max: "3.5",
        buckets: [
          { upper: "0.9", count: 20 },
          { upper: "3.5", count: 70 },
        ],
      },
    },
    text: ["Non-finite5 · 5%", "Negative5 · 5%", "22.22%", "77.78%"],
  },
  {
    role: "date",
    heading: "Time coverage",
    metrics: { future_count: 5, non_finite_count: 10 },
    distribution: {
      temporal_distribution: {
        min: "2026-01-02",
        max: "2027-03-03",
        grain: "month",
        buckets: [
          { start: "2026-01-01", count: 20 },
          { start: "2027-03-01", count: 65 },
        ],
      },
    },
    text: [
      "Earliest2026-01-02",
      "Latest2027-03-03",
      "Future at capture5",
      "Non-finite10",
      "23.53%",
      "By month",
    ],
  },
  {
    role: "timestamp",
    heading: "Time coverage",
    metrics: { future_count: 0, non_finite_count: 0 },
    distribution: {
      temporal_distribution: {
        min: "2026-01-02T00:12:00Z",
        max: "2026-01-02T01:04:00Z",
        grain: "hour",
        buckets: [
          { start: "2026-01-02T00:00:00Z", count: 38 },
          { start: "2026-01-02T01:00:00Z", count: 57 },
        ],
      },
    },
    text: [
      "2026-01-02 00:12:00 UTC",
      "2026-01-02 01:00:00 UTC",
      "By hour",
      "40%",
      "60%",
    ],
  },
  {
    role: "decimal",
    metrics: { positive_count: 90, zero_count: 5, negative_count: 0 },
    text: ["No numeric range or histogram was captured in this profile."],
  },
  {
    role: "timestamp",
    metrics: {},
    suppressed: true,
    text: ["Some statistics are withheld to protect small groups."],
  },
])("shows the right statistics and denominator for $role", async (fixture) => {
  await openView("preview", (client) => {
    client.setQueryData(["catalog", "model-profile", name], {
      can_request: false,
      pending: false,
      status: "passed",
      profile: {
        measured_at: measured,
        row_count: 100,
        sampled: true,
        sample_limit: 10000,
        columns: [
          {
            name: "order_key",
            null_count: 5,
            non_null_count: 95,
            distinct_count: 75,
            classification: {
              role: fixture.role,
              reason: fixture.reason ?? "physical_type",
              version: 1,
            },
            metrics: fixture.metrics,
            statistics_suppressed: fixture.suppressed,
            ...fixture.distribution,
          },
        ],
      },
    });
  });
  const original = Object.getOwnPropertyDescriptor(
    HTMLDialogElement.prototype,
    "showModal",
  );
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = true;
    },
  });
  try {
    act(() => {
      document
        .querySelector<HTMLButtonElement>(
          '[aria-label="Statistics for order_key"]',
        )
        ?.click();
    });
    const dialog = document.querySelector("dialog[open]");
    expect(dialog?.textContent).toContain("100 sampled rows");
    if (fixture.heading)
      expect(
        dialog?.querySelector(`section[aria-label="${fixture.heading}"]`),
      ).not.toBeNull();
    for (const text of fixture.text)
      expect(dialog?.textContent).toContain(text);
    expect(dialog?.textContent).not.toContain("Additional occurrences");
    if (fixture.suppressed)
      expect(dialog?.textContent).not.toContain("No time range");
  } finally {
    if (original)
      Object.defineProperty(HTMLDialogElement.prototype, "showModal", original);
    else Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  }
});

it("writes captured times in UTC like the schedules beside them", () => {
  expect(utcDateTime("2026-11-27T15:09:30Z")).toBe("27 Nov 2026, 15:09 UTC");
});

it("says which columns the preview leaves out for everyone, with the fix as code", async () => {
  await openView("preview", (client) => {
    client.setQueryData(["catalog", "model-preview", name], {
      columns: ["quantity"],
      rows: [[1]],
      captured_at: measured,
      withheld_fields: [
        {
          field: "order_key",
          tag: "pii",
          code: "policy_tags.lineage_untagged",
          origin: "shop.orders.email",
          suggestion: "mb tags apply pii int_orders.order_key",
        },
      ],
    });
  });
  const note = document.querySelector("main [data-withheld-fields]");
  expect(note?.getAttribute("role")).toBe("note");
  expect(note?.textContent).toContain("leaves out 1 column for everyone");
  expect(note?.textContent).toContain(
    "order_key is derived from shop.orders.email, which carries pii",
  );
  expect(note?.querySelector("code")?.textContent).toBe(
    "mb tags apply pii int_orders.order_key",
  );
  // The fix sits behind the same disclosure as a lineage lock's.
  const fix = note?.querySelector("details");
  expect(fix?.querySelector("summary")?.textContent).toBe("How to fix");
  expect(fix?.querySelector("code")).toBe(note?.querySelector("code"));
});

it("styles a masked value apart from a real one and says why in its title", async () => {
  await openView("preview", (client) => {
    client.setQueryData(["catalog", "model-preview", name], {
      columns: ["quantity", "order_key"],
      rows: [[1, "h_3f9a1c27e0b4d855"]],
      captured_at: measured,
      masked_fields: [{ field: "order_key", tag: "pii", mask: "sha256" }],
    });
  });
  const masked = document.querySelectorAll("main [data-masked-value]");
  expect(masked).toHaveLength(1);
  expect(masked[0]?.textContent).toBe("h_3f9a1c27e0b4d855");
  expect(masked[0]?.getAttribute("title")).toBe("Hashed: you can't unmask pii");
  expect(masked[0]?.className).toContain("border-dashed");
});

it("states a lock every column shares once above the table, with each column's fix", async () => {
  const lock = (column: string) => ({
    tag: "pii",
    code: "policy_tags.lineage_untagged",
    origin: "shop.customers.email",
    suggestion: `mb tags apply pii int_orders.${column}`,
  });
  await openAt("/catalog/lineage/" + id + "?view=columns", (client) => {
    const locked = {
      ...root,
      columns: ["order_key", "email"].map((column) => ({
        id: `dbt_column:int_orders.${column}`,
        kind: "dbt_column" as const,
        name: column,
        policy_tags_lineage_untagged: [lock(column)],
      })),
    };
    client.setQueryData(
      lineageQuery(
        id,
        rootOnly({ up: 1, down: 1, level: "models", metrics: false }),
      ).queryKey,
      { root: locked, nodes: [locked], edges: [], truncated: false },
    );
    client.setQueryData(["catalog", "model-profile", name], {
      can_request: false,
      pending: false,
      status: "never",
      profile: null,
    });
  });
  const shared = document.querySelectorAll(
    'main [data-policy-tags-shared] [data-policy-tags-note="lineage"]',
  );
  expect(shared).toHaveLength(1);
  expect(
    Array.from(shared[0]?.querySelectorAll("code") ?? [], (c) => c.textContent),
  ).toEqual([
    "mb tags apply pii int_orders.order_key",
    "mb tags apply pii int_orders.email",
  ]);
  // Each row says only which tag locks it.
  const rows = Array.from(
    document.querySelectorAll(
      '[aria-label="Model columns"] tbody [data-policy-tag-lock="pii"]',
    ),
    (chip) => chip.textContent,
  );
  expect(rows).toEqual(["Locked: pii", "Locked: pii"]);
});

it("shows every column's tags to a reader who may unmask them", async () => {
  await openAt("/catalog/lineage/" + id + "?view=preview", (client) => {
    const tagged = {
      ...root,
      columns: [
        {
          id: "dbt_column:int_orders.order_key",
          kind: "dbt_column" as const,
          name: "order_key",
          policy_tags: [
            { name: "pii", description: "A person.", masked: false as const },
          ],
        },
      ],
    };
    client.setQueryData(
      lineageQuery(
        id,
        rootOnly({ up: 1, down: 1, level: "models", metrics: false }),
      ).queryKey,
      { root: tagged, nodes: [tagged], edges: [], truncated: false },
    );
    client.setQueryData(["catalog", "model-preview", name], {
      columns: ["quantity", "order_key"],
      rows: [[1, "a@example.com"]],
      captured_at: measured,
    });
  });
  const headers = Array.from(
    document.querySelectorAll('[aria-label="Model data preview"] thead th'),
  );
  expect(headers[1]?.querySelector("[data-policy-tag]")?.textContent).toBe(
    "pii",
  );
  expect(document.querySelector("main [data-masked-value]")).toBeNull();
});

it("shows ten preview rows until asked for all, and numbers a phone's cards", async () => {
  const seed = (client: QueryClient) => {
    client.setQueryData(["catalog", "model-preview", name], {
      columns: ["is_paid"],
      rows: Array.from({ length: 12 }, () => [true]),
      captured_at: measured,
    });
  };
  const rows = () =>
    Array.from(
      document.querySelectorAll(
        '[aria-label="Model data preview"] tr.data-row',
      ),
      (row) => row.textContent,
    );
  await openView("preview", seed);
  expect(rows()).toEqual(Array(10).fill("true"));
  const button = Array.from(document.querySelectorAll("main button")).find(
    (each) => each.textContent === "Show all 12 rows",
  ) as HTMLButtonElement | undefined;
  act(() => {
    button?.click();
  });
  expect(rows()).toHaveLength(12);
  close();
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(width < 640px)",
  }));
  await openView("preview", seed);
  expect(rows()[0]).toContain("Row 1");
});
