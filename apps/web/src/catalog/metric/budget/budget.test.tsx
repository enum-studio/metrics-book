import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "../../../api/client";
import { brandQuery, parseBrand } from "../../../shell/brand";
import { DEFAULT_LOOK } from "../../../shell/brand-look.fixture";
import { useDialogs } from "../../../shell/dialog-test";
import { ownersQuery } from "../ownership";
import type { Metric } from "../queries";
import { BudgetView, type BudgetBlock } from "./page";
import {
  actualsQuery,
  budgetRecordsQuery,
  latestQuery,
  valuesQuery,
  type Actuals,
  type ActualsRequest,
  type BudgetRecord,
} from "./queries";
import { notOwnerReason } from "./model";
import type { BudgetState } from "./search";

// The chart is drawn by the shared LineView, which has its own tests; here it
// reports the lines it was given.
vi.mock("../../../charts/line", () => ({
  LineView: ({
    lines,
    dotLonePoints,
    fromZero,
  }: {
    lines: unknown[];
    dotLonePoints?: boolean;
    fromZero?: boolean;
  }) => (
    <div
      data-plan-chart
      data-lines={JSON.stringify(lines)}
      data-dot-lone-points={String(dotLonePoints)}
      data-from-zero={String(fromZero)}
    />
  ),
}));
useDialogs();
const NOW = new Date("2026-11-30T12:00:00Z");
const metric = {
  name: "net_sales",
  format: "#,##0",
  tags: ["budget:finance", "direction:higher_is_better"],
  values: {
    date: "shop.order_date",
    periods: ["3m", "12m"],
    breakdowns: { country: "shop.country", channel: "shop.channel" },
  },
} as unknown as Pick<
  Metric,
  "name" | "format" | "values" | "tags" | "data_freshness"
>;
const BUDGET: BudgetBlock = {
  record_type: "budget",
  grains: ["month", "quarter", "year"],
  split_by: ["country"],
  kind: "amount",
  scale: 2,
  owners_from: ["budget"],
  can_set: true,
  owner_closed: false,
  waits_for_run: false,
};

/** The last day of the period a record of a grain attaches to. */
const endOf = (from: string, grain: string) => {
  if (grain === "day") return from;
  const months = grain === "month" ? 1 : grain === "quarter" ? 3 : 12;
  const [year = 0, month = 0] = from.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1 + months, 0))
    .toISOString()
    .slice(0, 10);
};
const record = (
  from: string,
  value: string,
  narrow: Record<string, string> = {},
  grain = "month",
): BudgetRecord => ({
  id: `${grain}-${from}-${JSON.stringify(narrow)}`,
  key: null,
  fields: { value },
  author: "ada",
  author_name: null,
  version: 1,
  hidden: false,
  metric: "net_sales",
  from,
  to: endOf(from, grain),
  attach_grain: grain,
  narrow,
  created_at: "2026-11-01T00:00:00Z",
  updated_at: "2026-11-01T00:00:00Z",
});

const series = (entries: [string, number][]) => new Map(entries);
const actuals = (
  total: [string, number][] = [],
  plan: [string, number][] = [],
  members: Record<string, [string, number][]> = {},
  planMembers: Record<string, [string, number][]> = {},
): Actuals => ({
  total: series(total),
  plan: series(plan),
  members: new Map(
    Object.entries(members).map(([name, entries]) => [name, series(entries)]),
  ),
  planMembers: new Map(
    Object.entries(planMembers).map(([name, entries]) => [
      name,
      series(entries),
    ]),
  ),
});

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;
const media = (matches: boolean) =>
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: () => ({
      matches,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }),
  });
beforeEach(() => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
  media(false);
  client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  client.setQueryData(
    brandQuery.queryKey,
    parseBrand({
      name: "Metrics",
      paths: {},
      locale: "en-GB",
      currency: "DKK",
      ...DEFAULT_LOOK,
    }),
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  client.clear();
  vi.restoreAllMocks();
  Reflect.deleteProperty(window, "matchMedia");
});

const request = (
  year: number,
  patch: Partial<ActualsRequest> = {},
): ActualsRequest => ({
  dataset: "shop",
  metric: "net_sales",
  date: "shop.order_date",
  year,
  grain: "month",
  member: null,
  plan: false,
  ...patch,
});

/** The latest month up to `to` in which the metric, or each value of a split, has an actual. */
const since = <T extends string | null>(member: T, to: string) => ({
  dataset: "shop",
  metric: "net_sales",
  date: "shop.order_date",
  member,
  from: "2026-01-01",
  to,
});
const went = (
  member: string | null,
  to: string,
  latest: Record<string, string>,
) =>
  client.setQueryData(
    latestQuery(since(member, to)).queryKey,
    new Map(Object.entries(latest)),
  );

/** The reads a year's page makes: the records, the grid's answer and the month trend. */
function seed(
  year: number,
  records: BudgetRecord[],
  grid: Actuals = actuals(),
  options: {
    grain?: "day" | "month" | "quarter" | "year";
    /** The month whose days are read, at the day grain. */
    month?: number;
    member?: string | null;
    trend?: Actuals;
    plan?: boolean;
    /** The plan breaks down by the split's dimension. */
    planBy?: boolean;
    /** The split's values since the start of last year. */
    known?: string[];
  } = {},
) {
  client.setQueryData(
    valuesQuery({
      dataset: "shop",
      metric: "net_sales",
      date: metric.values?.date ?? "",
      member: options.member ?? "",
      from: "2025-01-01",
      to: "2026-11-30",
    }).queryKey,
    options.known ?? [],
  );
  client.setQueryData(
    budgetRecordsQuery(
      "net_sales",
      `${String(year)}-01-01`,
      `${String(year)}-12-31`,
    ).queryKey,
    records,
  );
  const plan = options.plan ?? false;
  const days =
    options.month === undefined
      ? {}
      : { grain: "day" as const, month: options.month };
  // Set first: with no split the month or day grid reads the same key.
  client.setQueryData(
    actualsQuery(request(year, { plan, ...days })).queryKey,
    options.trend ?? actuals(),
  );
  client.setQueryData(
    actualsQuery(
      request(year, {
        grain: options.grain ?? "month",
        ...days,
        member: options.member ?? null,
        plan:
          plan &&
          ((options.member ?? null) === null || options.planBy === true),
      }),
    ).queryKey,
    grid,
  );
}
async function show(
  search: BudgetState = {},
  props: {
    budget?: BudgetBlock;
    hasPlan?: boolean;
    planBreakdowns?: string[];
    now?: Date;
  } = {},
  onSearch: (patch: BudgetState) => void = () => undefined,
) {
  await showFolded(search, props, onSearch);
  // Most tests are about the rows, so they read the table unfolded.
  await click("Expand all");
}
async function showFolded(
  search: BudgetState = {},
  props: Parameters<typeof show>[1] = {},
  onSearch: (patch: BudgetState) => void = () => undefined,
) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <BudgetView
          dataset="shop"
          metric={metric}
          budget={props.budget ?? BUDGET}
          search={search}
          onSearch={onSearch}
          hasPlan={props.hasPlan ?? false}
          planBreakdowns={props.planBreakdowns ?? []}
          now={props.now ?? NOW}
        />
      </QueryClientProvider>,
    );
    await Promise.resolve();
  });
}
const input = (label: string) =>
  container.querySelector<HTMLInputElement>(
    `input[aria-label="${label}"], input[aria-label="${label} (%)"]`,
  );
async function type(label: string, text: string) {
  const field = input(label);
  if (field === null) throw new Error(`No input ${label}`);
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set?.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await Promise.resolve();
  });
}
/** Leaves the field, as a click on a button does. */
const leave = (label: string) =>
  act(async () => {
    input(label)?.dispatchEvent(new Event("focusout", { bubbles: true }));
    await Promise.resolve();
  });
const button = (name: string) =>
  [...container.querySelectorAll("button")].find((b) =>
    b.textContent.startsWith(name),
  );
const click = (name: string) =>
  act(async () => {
    button(name)?.click();
    await Promise.resolve();
  });
const select = (label: string) =>
  container.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);
const reply = (data: unknown) =>
  ({ data, response: new Response(null, { status: 200 }) }) as never;
type Drawn = { name: string; values: (number | null)[]; plan?: true };
const chart = () =>
  JSON.parse(
    container.querySelector("[data-plan-chart]")?.getAttribute("data-lines") ??
      "[]",
  ) as Drawn[];
const heads = () =>
  [...container.querySelectorAll("th[scope=col]")].map((th) => th.textContent);
/** The groups' own rows: what folds, with its sums. */
const groupRows = () => [
  ...container.querySelectorAll<HTMLElement>(
    "tbody[data-group] > tr:first-child",
  ),
];
const groupLabels = () =>
  groupRows().map((row) => row.parentElement?.dataset["group"]);
/** The rows a target belongs to, without the groups' own. */
const rowsShown = () =>
  [
    ...container.querySelectorAll<HTMLElement>("tr:has(> th[scope=row])"),
  ].filter((row) => !groupRows().includes(row));
/** What a row is called on screen, without what is read out beside it. */
const seen = (cell: Element | null) => {
  const copy = cell?.cloneNode(true) as Element | undefined;
  copy?.querySelectorAll(".sr-only").forEach((hidden) => {
    hidden.remove();
  });
  return copy?.textContent;
};
const rowLabels = () => rowsShown().map((row) => seen(row.querySelector("th")));
const fold = (label: string) =>
  act(async () => {
    groupRows()[groupLabels().indexOf(label)]?.querySelector("button")?.click();
    await Promise.resolve();
  });
/** The panel that asks how a pasted block is laid out. */
const sheet = () => container.querySelector("dialog");
const pasteInto = (label: string, text: string) =>
  act(async () => {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: { getData: () => text },
    });
    const field = input(label);
    field?.focus();
    field?.dispatchEvent(event);
    await Promise.resolve();
  });

it("runs the year's periods down, with target, actual and variance across", async () => {
  seed(
    2027,
    [record("2027-01-01", "120000.25")],
    actuals([["2027-01-01", 130000]]),
  );
  await show({ year: 2027 });
  expect(heads()).toEqual(["Month", "Target", "Actual", "Variance"]);
  expect(rowLabels()).toHaveLength(12);
  expect(rowLabels()[0]).toBe("Jan 2027");
  expect(rowLabels()[11]).toBe("Dec 2027");
  // The record is attached to the bare metric name, so this read found it.
  expect(input("Target Jan 2027")?.value).toBe("120,000");
  // Without a plan metric the chart draws the targets themselves.
  expect(container.textContent).not.toContain(
    "in the plan about two minutes after saving",
  );
  expect(chart().map((line) => line.name)).toEqual(["Actual", "Target"]);
});

it("leaves the period in progress off the chart's actual line, not off the table", async () => {
  const months = actuals([
    ["2026-10-01", 700],
    ["2026-11-01", 45],
  ]);
  seed(2026, [], months, { trend: months });
  await show({ year: 2026 });
  expect(chart()[0]?.values.slice(9, 11)).toEqual([700, null]);
  expect(rowsShown()[10]?.textContent).toContain("45");
  const drawn = container.querySelector("[data-plan-chart]");
  expect(drawn?.getAttribute("data-dot-lone-points")).toBe("true");
  expect(drawn?.getAttribute("data-from-zero")).toBe("true");
});

it("reads a past year's actuals and plan, not a trailing window", async () => {
  const lines = actuals(
    [
      ["2025-03-01", 700],
      ["2025-04-01", 800],
    ],
    [["2025-03-01", 650]],
  );
  seed(2025, [], lines, { plan: true, trend: lines });
  await show({ year: 2025 }, { hasPlan: true });
  const drawn = JSON.parse(
    container.querySelector("[data-plan-chart]")?.getAttribute("data-lines") ??
      "[]",
  ) as { name: string; values: (number | null)[]; plan?: true }[];
  expect(drawn.map((line) => [line.name, line.plan])).toEqual([
    ["Actual", undefined],
    ["Plan", true],
  ]);
  expect(drawn[0]?.values.slice(2, 4)).toEqual([700, 800]);
  expect(drawn[1]?.values.slice(2, 4)).toEqual([650, null]);
});

it("reads quarters and years from the answer at that grain, not as sums of months", async () => {
  seed(2025, [], actuals([["2025-04-01", 5000]]), { grain: "quarter" });
  await show({ year: 2025, grain: "quarter" });
  expect(monthCell("Actual", 2)).toContain("5,000");
  expect(rowLabels()).toEqual(["Q1 2025", "Q2 2025", "Q3 2025", "Q4 2025"]);
});

it("asks the governed query route for the year at the grain, with the plan and the split", async () => {
  const post = vi.spyOn(api, "POST").mockResolvedValue(
    reply({
      result: {
        fields: ["period", "member", "actual"],
        records: [["2027-01-01", "DK", "10"]],
      },
      has_more: false,
      next_cursor: null,
    }),
  );
  const answer = await client.query(
    actualsQuery(request(2027, { member: "shop.country", plan: true })),
  );
  expect(post.mock.calls[0]?.[1]).toMatchObject({
    body: {
      dataset: "shop",
      aql: "explore { dimensions { period: shop.order_date | month(), member: shop.country } measures { actual: net_sales, plan: plan_net_sales } filters { shop.order_date >= @2027-01-01, shop.order_date <= @2027-12-31 } sorts { period asc } }",
    },
  });
  expect(answer.members.get("DK")?.get("2027-01-01")).toBe(10);
});

it("says in one sentence that the targets are withheld with the metric's value", async () => {
  seed(2026, [], actuals());
  const { queryKey } = budgetRecordsQuery(
    "net_sales",
    "2026-01-01",
    "2026-12-31",
  );
  client.removeQueries({ queryKey });
  const message =
    "You cannot see the targets of net_sales, because its value is withheld from you.";
  vi.spyOn(api, "GET").mockResolvedValue({
    error: { error: "masked_field_use", message },
    response: new Response(null, { status: 403 }),
  });
  await showFolded({ year: 2026 }, { budget: { ...BUDGET, can_set: false } });
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(container.textContent).toBe(message);
  expect(container.querySelector("[role=alert]")).toBeNull();
});

it("asks for the split targets too, which the records read leaves out by default", async () => {
  seed(2026, [], actuals());
  const { queryKey } = budgetRecordsQuery(
    "net_sales",
    "2026-01-01",
    "2026-12-31",
  );
  client.removeQueries({ queryKey });
  const get = vi.spyOn(api, "GET").mockResolvedValue({
    data: { records: [record("2026-11-01", "40", { country: "DK" })] },
    response: new Response(null, { status: 200 }),
  } as never);
  await show({ year: 2026 });
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  expect(get).toHaveBeenCalledWith(
    "/api/v1/records/{type}",
    expect.objectContaining({
      params: {
        path: { type: "budget" },
        query: {
          metric: "net_sales",
          from: "2026-01-01",
          to: "2026-12-31",
          include_narrower: "true",
        },
      },
    }),
  );
});

it("shows a closed period read only with a lock and its reason", async () => {
  seed(2026, [record("2026-10-01", "900")], actuals([["2026-10-01", 1000]]));
  await show({ year: 2026 });
  expect(input("Target Oct 2026")).toBeNull();
  expect(input("Target Nov 2026")).not.toBeNull();
  expect(input("Target Dec 2026")).not.toBeNull();
  expect(container.textContent).toContain(
    "Closed: this period starts before the current month",
  );
  expect(container.textContent).toContain("900");
  // Actual 1000 against budget 900.
  expect(container.textContent).toContain("100 (11.1%)");
});

/**
 * A month's cell, January first: the column named Target, Actual or Variance,
 * or the target of the value a split names.
 */
const cellAt = (label: string, month: number) => {
  const column = heads().indexOf(label);
  const split = heads()[0]?.includes(" and ") === true;
  // In a split a column's name means the month's own row, and so does Total.
  const rows =
    split && (column !== -1 || label === "Total")
      ? groupRows()
      : rowsShown().filter(
          (row) => !split || seen(row.querySelector("th")) === label,
        );
  return rows[month - 1]?.querySelectorAll("td")[Math.max(column, 1) - 1];
};
const monthCell = (label: string, month: number) =>
  cellAt(label, month)?.textContent ?? "";

it("shows the published plan where no budget is stored, locked in a closed month", async () => {
  seed(2026, [], actuals([["2026-10-01", 1000]], [["2026-10-01", 900]]), {
    plan: true,
  });
  await show({ year: 2026 }, { hasPlan: true });
  expect(input("Target Oct 2026")).toBeNull();
  expect(monthCell("Target", 10)).toContain("900");
  expect(monthCell("Target", 10)).toContain("From the plan data");
  expect(monthCell("Target", 10)).not.toContain("No target");
  // Actual 1000 against the plan 900.
  expect(monthCell("Variance", 10)).toContain("100 (11.1%)");
});

it("keeps an open month with a source plan editable, and a typed value becomes a budget", async () => {
  seed(2026, [], actuals([], [["2026-11-01", 1200]]), { plan: true });
  await show({ year: 2026 }, { hasPlan: true });
  expect(input("Target Nov 2026")?.value).toBe("");
  expect(input("Target Nov 2026")?.placeholder).toBe("1,200");
  expect(monthCell("Target", 11)).toContain("From the plan data");
  await type("Target Nov 2026", "1500");
  expect(input("Target Nov 2026")?.value).toBe("1500");
  expect(monthCell("Target", 11)).not.toContain("From the plan data");
  // The typed value is a change to review: it will be written as a record.
  expect(button("Review changes")?.disabled).toBe(false);
});

it("lets a record win over the source plan for the same period", async () => {
  seed(
    2026,
    [record("2026-11-01", "1300")],
    actuals([["2026-11-01", 1400]], [["2026-11-01", 1200]]),
    { plan: true },
  );
  await show({ year: 2026 }, { hasPlan: true });
  expect(input("Target Nov 2026")?.value).toBe("1,300");
  expect(input("Target Nov 2026")?.placeholder).toBe("");
  expect(monthCell("Target", 11)).not.toContain("From the plan data");
  // Against the record 1300, not the plan 1200.
  expect(monthCell("Variance", 11)).toContain("100 (7.7%)");
});

it("says no budget only where neither a record nor a plan exists", async () => {
  seed(2026, [], actuals([["2026-10-01", 1000]], [["2026-09-01", 900]]), {
    plan: true,
  });
  await show({ year: 2026 }, { hasPlan: true });
  expect(monthCell("Target", 10)).toContain("No target");
  expect(monthCell("Target", 10)).not.toContain("From the plan data");
  expect(monthCell("Variance", 10)).toBe("");
  expect(monthCell("Target", 9)).toContain("900");
});

it("reads the plan by member when the plan breaks down by the split, and not otherwise", async () => {
  seed(
    2026,
    [],
    actuals(
      [["2026-10-01", 300]],
      [],
      { DK: [["2026-10-01", 300]] },
      { DK: [["2026-10-01", 250]] },
    ),
    { plan: true, planBy: true, member: "shop.country" },
  );
  await show(
    { year: 2026, by: "country" },
    { hasPlan: true, planBreakdowns: ["country"] },
  );
  expect(monthCell("DK", 10)).toContain("250");
  expect(monthCell("DK", 10)).toContain("From the plan data");
  expect(monthCell("Total", 10)).toContain("250");
  expect(monthCell("Variance", 10)).toContain("50 (20.0%)");
  seed(
    2026,
    [],
    actuals([["2026-10-01", 300]], [], { DK: [["2026-10-01", 300]] }),
    {
      member: "shop.country",
    },
  );
  await show({ year: 2026, by: "country" }, { hasPlan: true });
  expect(monthCell("DK", 10)).toContain("No target");
});

it("tones the variance by the metric's direction", async () => {
  const tone = async (tags: string[]) => {
    Object.assign(metric, { tags });
    await show({ year: 2026 });
    return cellAt("Variance", 10)?.querySelector("span.tabular-nums")
      ?.className;
  };
  const original = [...metric.tags];
  try {
    seed(2026, [record("2026-10-01", "900")], actuals([["2026-10-01", 1000]]));
    expect(await tone(["direction:higher_is_better"])).toContain("text-better");
    expect(await tone(["direction:lower_is_better"])).toContain("text-worse");
    expect(await tone([])).not.toMatch(/text-(better|worse)/u);
  } finally {
    Object.assign(metric, { tags: original });
  }
});

it("opens on the level the records use, with each value's actual and a read only total", async () => {
  seed(
    2027,
    [
      record("2027-01-01", "100", { country: "DK" }),
      record("2027-01-01", "50.5", { country: "SE" }),
    ],
    actuals([["2027-01-01", 130]], [], {
      DK: [["2027-01-01", 90]],
      SE: [["2027-01-01", 40]],
      NO: [["2027-01-01", 0]],
    }),
    { member: "shop.country" },
  );
  await show({ year: 2027 });
  expect(container.querySelector("[data-entered]")?.textContent).toContain(
    "Entered by country",
  );
  expect(
    container.querySelector('button[aria-pressed="true"]')?.textContent,
  ).toBe("Country");
  // Each month is a row with the sum, and its values fold under it.
  expect(heads()).toEqual([
    "Month and country",
    "Target",
    "Actual",
    "Variance",
  ]);
  expect(groupLabels()).toHaveLength(12);
  expect(rowLabels().slice(0, 4)).toEqual(["DK", "NO", "SE", "DK"]);
  expect(input("Total Jan 2027")).toBeNull();
  expect(monthCell("Total", 1)).toContain("151");
  const denmark = rowsShown()[0]?.querySelectorAll("td");
  expect(denmark?.[1]?.textContent).toContain("90");
  // A value with no budget is an empty entry, not zero.
  expect(input("NO Jan 2027")?.value).toBe("");
});

it("offers only the dimensions the type splits this metric by and the metric can break down by", async () => {
  seed(2027, []);
  await show(
    { year: 2027 },
    { budget: { ...BUDGET, split_by: ["country", "customer_type"] } },
  );
  expect(
    [...container.querySelectorAll("#budget-by + .mb-segmented button")].map(
      (b) => b.textContent,
    ),
  ).toEqual(["Total", "Country"]);
});

it("shows a stored total locked when the year is viewed by values", async () => {
  seed(2027, [record("2027-01-01", "400")], actuals(), {
    member: "shop.country",
  });
  await show({ year: 2027, by: "country" });
  expect(container.querySelector("[data-entered]")?.textContent).toContain(
    "Entered as a total",
  );
  const total = groupRows()[0];
  expect(total?.textContent).toContain("400");
  expect(total?.textContent).toContain("Entered as a total");
  expect(total?.querySelector("input")).toBeNull();
});

it("states the refusal's rule before saving when the level conflicts", async () => {
  seed(2027, [record("2027-01-01", "100", { country: "DK" })], actuals());
  await show({ year: 2027, by: "total" });
  expect(container.querySelector("[data-entered]")?.textContent).toContain(
    "A total next to values, or two dimensions, is refused",
  );
  expect(input("Target Jan 2027")).toBeNull();
  expect(container.textContent).toContain("Entered by country");
  expect(input("Target Feb 2027")).not.toBeNull();
});

const splitOver = (names: string[]) => {
  seed(
    2027,
    [],
    actuals([], [], Object.fromEntries(names.map((name) => [name, []]))),
    { member: "shop.country" },
  );
  return show({ year: 2027, by: "country" });
};
/** Every field that holds a number, by its name. */
const filled = () =>
  Object.fromEntries(
    [
      ...container.querySelectorAll<HTMLInputElement>(".table-frame input"),
    ].flatMap((field) =>
      field.value === ""
        ? []
        : [[field.getAttribute("aria-label") ?? "", field.value]],
    ),
  );

describe("rows that fold", () => {
  const heldMonths = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(
    " ",
  );
  const opened = () =>
    groupRows()
      .filter(
        (row) =>
          row.querySelector("button")?.getAttribute("aria-expanded") === "true",
      )
      .map((row) => row.parentElement?.dataset["group"]);

  it("opens a split on its first open month, with the rest as sums", async () => {
    seed(
      2026,
      [
        record("2026-12-01", "100", { country: "DK" }),
        record("2026-12-01", "50", { country: "SE" }),
      ],
      actuals([["2026-10-01", 1000]], [], { DK: [], SE: [] }),
      { member: "shop.country" },
    );
    await showFolded({ year: 2026, by: "country" });
    expect(opened()).toEqual(["Nov 2026"]);
    expect(rowLabels()).toEqual(["DK", "SE"]);
    const december = groupRows()[11];
    expect(december?.textContent).toContain("2 of 2 set");
    expect(monthCell("Target", 12)).toContain("150");
    // A closed month has nothing to fill in.
    expect(groupRows()[0]?.textContent).not.toContain("set");
  });

  it("keeps what was typed while its month is folded, and says so", async () => {
    await splitOver(["DK", "SE"]);
    await click("Collapse all");
    expect(opened()).toEqual([]);
    await fold("Feb 2027");
    expect(opened()).toEqual(["Feb 2027"]);
    await type("DK Feb 2027", "10");
    expect(container.querySelector("[data-year-total]")?.textContent).toMatch(
      /^2027 target .*10/u,
    );
    await fold("Feb 2027");
    expect(input("DK Feb 2027")).toBeNull();
    expect(groupRows()[1]?.textContent).toContain("1 of 2 set, 1 changed");
    await fold("Feb 2027");
    expect(input("DK Feb 2027")?.value).toBe("10");
  });

  it("opens for a wrong number, and stays open once it is right", async () => {
    await splitOver(["DK", "SE"]);
    await click("Collapse all");
    await fold("Jan 2027");
    await pasteInto("DK Jan 2027", "1\t2\tx\t7\n3\t4\t5\t8\n");
    await click("Fill in by country");
    expect(opened()).toEqual(["Jan 2027", "Mar 2027"]);
    expect(container.textContent).toContain("Use digits and a point");
    await type("DK Mar 2027", "6");
    expect(opened()).toEqual(["Jan 2027", "Mar 2027"]);
    expect(input("DK Mar 2027")?.value).toBe("6");
  });

  it("opens a folded month for a refused number and goes to it", async () => {
    await splitOver(["DK", "SE"]);
    await type("SE Feb 2027", "20");
    await click("Collapse all");
    expect(opened()).toEqual([]);
    vi.spyOn(api, "POST").mockResolvedValue({
      error: {
        code: "records.split_conflict",
        message: "Refused",
        field: "items[0].value",
      },
      response: new Response(null, { status: 409 }),
    });
    await click("Review changes");
    expect(opened()).toEqual(["Feb 2027"]);
    expect(document.activeElement).toBe(input("SE Feb 2027"));
  });

  it("folds a year's months by quarter, closed quarters first", async () => {
    seed(
      2026,
      [
        record("2026-07-01", "10"),
        record("2026-08-01", "20"),
        record("2026-09-01", "30"),
        record("2026-10-01", "40"),
      ],
      actuals([
        ["2026-07-01", 12],
        ["2026-08-01", 22],
        ["2026-09-01", 32],
        ["2026-10-01", 42],
      ]),
    );
    await showFolded({ year: 2026 });
    expect(groupLabels()).toHaveLength(4);
    expect(opened()).toEqual([groupLabels()[3]]);
    const [target, actual, difference] = [
      ...(groupRows()[2]?.querySelectorAll("td") ?? []),
    ].map((cell) => cell.textContent);
    expect(target).toContain("60");
    expect(actual).toContain("66");
    expect(difference).toContain("6");
    // November has no target and no actual, so the quarter has no variance.
    expect(groupRows()[3]?.querySelectorAll("td")[2]?.textContent).not.toMatch(
      /\d/u,
    );
  });

  it("counts a longer target once, in the quarter and the year", async () => {
    seed(2027, [
      record("2027-01-01", "300", {}, "quarter"),
      ...["04", "05", "06"].map((month) => record(`2027-${month}-01`, "100.5")),
    ]);
    await showFolded({ year: 2027 });
    const sums = groupRows().map((row) => row.querySelector("td")?.textContent);
    expect(sums[0]).toContain("300");
    expect(sums[1]).toContain("30");
    expect(sums[2]).toBe("No target");
    expect(container.querySelector("[data-year-total]")?.textContent).toMatch(
      /60[12].*, partly set$/u,
    );
  });

  it("says where a target is that reaches past the quarter", async () => {
    seed(2027, [record("2027-01-01", "1200", {}, "year")]);
    await showFolded({ year: 2027 });
    expect(groupRows()[1]?.querySelector("td")?.textContent).toBe("In 2027");
    const total = container.querySelector("[data-year-total]")?.textContent;
    expect(total).toContain("1,200");
    expect(total).not.toContain("partly");
  });

  it("compares no half set month with the whole metric", async () => {
    const sold = actuals([["2026-10-01", 1000]], [], {
      DK: [["2026-10-01", 600]],
      SE: [["2026-10-01", 400]],
    });
    const split = { member: "shop.country" };
    seed(2026, [record("2026-10-01", "100", { country: "DK" })], sold, split);
    await show({ year: 2026, by: "country" });
    expect(groupRows()[9]?.textContent).toContain("1 of 2 set");
    expect(monthCell("Variance", 10)).toBe("");
    seed(
      2026,
      [
        record("2026-10-01", "500", { country: "DK" }),
        record("2026-10-01", "400", { country: "SE" }),
      ],
      sold,
      split,
    );
    await show({ year: 2026, by: "country" });
    expect(groupRows()[9]?.textContent).not.toContain("set");
    expect(monthCell("Variance", 10)).toContain("100");
  });

  it("compares a split seen in total only when every value that sold has a target", async () => {
    const months = ["07", "08", "09"].map((month) => `2026-${month}-01`);
    const total = actuals(months.map((month) => [month, 1000]));
    const each = (value: string) =>
      months.map((month) => record(month, "400", { country: value }));
    const open = async (records: BudgetRecord[], known: boolean) => {
      seed(2026, records, total, { trend: total });
      const read = actualsQuery({
        ...request(2026),
        member: "shop.country",
      }).queryKey;
      if (known)
        client.setQueryData(
          read,
          actuals([], [], {
            DK: months.map((month) => [month, 600]),
            SE: months.map((month) => [month, 400]),
          }),
        );
      else client.removeQueries({ queryKey: read });
      await show({ year: 2026, by: "total" });
    };
    vi.spyOn(api, "POST").mockRejectedValue(new Error("down"));
    await open(each("DK"), true);
    expect(monthCell("Target", 7)).toContain("400");
    expect(monthCell("Variance", 7)).toBe("");
    expect(groupRows()[2]?.querySelectorAll("td")[2]?.textContent).toBe("");
    await open([...each("DK"), ...each("SE")], true);
    expect(monthCell("Variance", 7)).toContain("200");
    expect(groupRows()[2]?.querySelectorAll("td")[2]?.textContent).toContain(
      "600",
    );
    // The rest of the year as totals leaves the split months as they are.
    await open(
      [...each("DK"), ...each("SE"), record("2026-10-01", "900")],
      true,
    );
    expect(monthCell("Variance", 7)).toContain("200");
    // A quarter for one value alone holds each of its months for that value.
    await open(
      [record("2026-07-01", "900", { country: "DK" }, "quarter")],
      true,
    );
    expect(groupRows()[2]?.querySelectorAll("td")[2]?.textContent).toBe("");
    await open(
      [
        record("2026-07-01", "900", { country: "DK" }, "quarter"),
        record("2026-07-01", "600", { country: "SE" }, "quarter"),
      ],
      true,
    );
    expect(groupRows()[2]?.querySelectorAll("td")[2]?.textContent).toContain(
      "1,500",
    );
    // Without knowing what each value sold, there is no comparison to trust.
    await open([...each("DK"), ...each("SE")], false);
    expect(monthCell("Variance", 7)).toBe("");
    await act(async () => {
      await vi.waitFor(() => {
        expect(container.textContent).toContain(
          "Targets set by country show no variance here",
        );
      });
    });
  });

  it("says next year is partly set while a known value has no target", async () => {
    const months = Array.from(
      { length: 12 },
      (_, at) => `2027-${String(at + 1).padStart(2, "0")}-01`,
    );
    const each = (value: string) =>
      months.map((month) => record(month, "60", { country: value }));
    const open = async (records: BudgetRecord[]) => {
      seed(2027, records, actuals(), {
        member: "shop.country",
        known: ["DK", "SE"],
      });
      await show({ year: 2027, by: "total" });
      return container.querySelector("[data-year-total]")?.textContent;
    };
    expect(await open(each("DK"))).toMatch(/720.*, partly set$/u);
    const full = await open([...each("DK"), ...each("SE")]);
    expect(full).toContain("1,440");
    expect(full).not.toContain("partly");
    // Without the list of values, the page says what it cannot tell.
    vi.spyOn(api, "POST").mockRejectedValue(new Error("down"));
    client.removeQueries({ queryKey: ["budget", "values"] });
    await show({ year: 2026, by: "total" });
    await show({ year: 2027, by: "total" });
    await act(async () => {
      await vi.waitFor(() => {
        expect(container.textContent).toContain(
          "Whether every country has a target is not known",
        );
      });
    });
  });

  it("draws no target line from half a split, and calls the year partly set", async () => {
    const months = Array.from(
      { length: 12 },
      (_, at) => `2025-${String(at + 1).padStart(2, "0")}-01`,
    );
    const total = actuals(months.map((month) => [month, 1000]));
    const each = (value: string) =>
      months.map((month) => record(month, "400", { country: value }));
    const open = async (records: BudgetRecord[]) => {
      seed(2025, records, total, { trend: total });
      client.setQueryData(
        actualsQuery({ ...request(2025), member: "shop.country" }).queryKey,
        actuals([], [], {
          DK: months.map((month) => [month, 600]),
          SE: months.map((month) => [month, 300]),
          // Sales that name no country can have no target of their own.
          null: months.map((month) => [month, 100]),
        }),
      );
      await show({ year: 2025, by: "total" });
      return {
        chart: container
          .querySelector("[data-plan-chart]")
          ?.getAttribute("data-lines"),
        year: container.querySelector("[data-year-total]")?.textContent,
      };
    };
    const half = await open(each("DK"));
    expect(half.chart).not.toContain("Target");
    expect(half.year).toContain("partly set");
    const full = await open([...each("DK"), ...each("SE")]);
    expect(full.chart).toContain("Target");
    expect(full.year).not.toContain("partly set");
  });

  it("counts a level's value set by day, though its days differ", async () => {
    const days = Array.from({ length: 31 }, (_, at) =>
      record(
        `2025-10-${String(at + 1).padStart(2, "0")}`,
        String(60 + at),
        { country: "DK" },
        "day",
      ),
    );
    seed(
      2025,
      days,
      actuals([], [], { DK: [["2025-10-01", 70]], SE: [["2025-10-01", 90]] }),
      { member: "shop.country" },
    );
    await showFolded(
      { year: 2025, by: "country" },
      { budget: { ...DAILY, kind: "level" } },
    );
    expect(groupRows()[9]?.textContent).toContain("1 of 2 set");
  });

  it("says a year is partly set while a value has no target", async () => {
    await splitOver(["DK", "SE"]);
    for (const month of heldMonths) await type(`DK ${month} 2027`, "10");
    const total = () =>
      container.querySelector("[data-year-total]")?.textContent;
    expect(total()).toMatch(/120.*, partly set$/u);
    for (const month of heldMonths) await type(`SE ${month} 2027`, "10");
    expect(total()).toMatch(/240\D*$/u);
    expect(total()).not.toContain("partly");
  });

  it("counts what a closed split of a level holds, which has no sum", async () => {
    seed(
      2025,
      [record("2025-10-01", "80", { country: "DK" })],
      actuals([], [], { DK: [["2025-10-01", 70]], SE: [["2025-10-01", 90]] }),
      { member: "shop.country" },
    );
    await showFolded(
      { year: 2025, by: "country" },
      { budget: { ...BUDGET, kind: "level" } },
    );
    expect(groupRows()[9]?.textContent).toContain("1 of 2 set");
    expect(groupRows()[8]?.textContent).toContain("0 of 2 set");
  });

  it("reads out the month with each value of a split", async () => {
    await splitOver(["DK", "SE"]);
    expect(rowsShown()[0]?.querySelector("th")?.textContent).toBe(
      "DK Jan 2027",
    );
  });

  it("gives a level no sum: months stay flat, and a split's months are bare", async () => {
    const budget: BudgetBlock = { ...BUDGET, kind: "level" };
    seed(2027, [], actuals([], [], { DK: [], SE: [] }), {
      member: "shop.country",
    });
    await showFolded({ year: 2027, by: "total" }, { budget });
    expect(groupRows()).toEqual([]);
    expect(rowLabels()).toHaveLength(12);
    await showFolded({ year: 2027, by: "country" }, { budget });
    expect(groupRows()).toHaveLength(12);
    expect(monthCell("Target", 1)).toBe("");
  });
});

describe("a block pasted into a split", () => {
  it("places values by months when it fits no other way", async () => {
    await splitOver(["DK", "SE"]);
    await pasteInto("DK Feb 2027", "10\t20\t30.5\t1\n40\t50\t60\t2\n");
    // It fits only one way, and is still shown with its names first.
    expect(filled()).toEqual({});
    expect(button("Fill in by month")).toBeUndefined();
    await click("Fill in by country");
    expect(filled()).toEqual({
      "DK Feb 2027": "10",
      "DK Mar 2027": "20",
      "DK Apr 2027": "30.5",
      "DK May 2027": "1",
      "SE Feb 2027": "40",
      "SE Mar 2027": "50",
      "SE Apr 2027": "60",
      "SE May 2027": "2",
    });
    expect(container.textContent).not.toContain("Not filled in");
  });

  it("turns months by values over when it fits no other way", async () => {
    // More values than the block has rows, and more columns than months.
    const names = Array.from({ length: 15 }, (_, at) => `V${String(at + 10)}`);
    await splitOver(names);
    const cells = Array.from({ length: 12 }, (_, month) =>
      names.map((_name, at) => String((month + 1) * 100 + at)),
    );
    await pasteInto(
      "V10 Jan 2027",
      cells.map((row) => row.join("\t")).join("\n"),
    );
    await click("Fill in by month");
    expect(input("V10 Jan 2027")?.value).toBe("100");
    expect(input("V11 Jan 2027")?.value).toBe("101");
    expect(input("V10 Feb 2027")?.value).toBe("200");
    expect(input("V24 Dec 2027")?.value).toBe("1214");
    expect(Object.keys(filled())).toHaveLength(180);
  });

  it.each([
    ["Fill in by country", { "DK Feb 2027": "3", "SE Jan 2027": "2" }],
    ["Fill in by month", { "DK Feb 2027": "2", "SE Jan 2027": "3" }],
  ])("asks when it fits both ways round: %s", async (answer, rest) => {
    await splitOver(["DK", "SE"]);
    await pasteInto("DK Jan 2027", "1\t3\n2\t4\n");
    expect(filled()).toEqual({});
    // Nothing unread can be reviewed or saved while the question is open.
    expect(sheet()).not.toBeNull();
    expect(sheet()?.contains(document.activeElement)).toBe(true);
    expect(button("Review changes")?.disabled).toBe(true);
    await click(answer);
    expect(filled()).toEqual({
      "DK Jan 2027": "1",
      "SE Feb 2027": "4",
      ...rest,
    });
    expect(sheet()).toBeNull();
    expect(document.activeElement).toBe(input("DK Jan 2027"));
    expect(button("Review changes")?.disabled).toBe(false);
  });

  it("keeps what was typed when the question is cancelled", async () => {
    await splitOver(["DK", "SE"]);
    await type("SE Dec 2027", "9");
    await pasteInto("DK Jan 2027", "1\t3\n2\t4\n");
    expect(button("Review changes")?.disabled).toBe(true);
    await click("Cancel");
    expect(filled()).toEqual({ "SE Dec 2027": "9" });
    expect(sheet()).toBeNull();
    expect(document.activeElement).toBe(input("DK Jan 2027"));
    expect(button("Review changes")?.disabled).toBe(false);
  });

  it("asks about a block that may be targets beside their actuals", async () => {
    seed(2026, [], actuals([["2026-10-01", 1]], [], { DK: [], SE: [] }), {
      member: "shop.country",
    });
    await show({ year: 2026, by: "country" });
    await pasteInto("DK Nov 2026", "100\t90\n200\t190\n300\t290\n");
    expect(filled()).toEqual({});
    // Three rows are DK, SE and their total: two months cannot be three.
    expect(button("Fill in by month")).toBeUndefined();
    await click("Cancel");
    expect(filled()).toEqual({});
  });

  it("waits for the values, and is never sure without them", async () => {
    await splitOver(["DK"]);
    const values = { queryKey: ["budget", "values"] };
    client.removeQueries(values);
    const read = Promise.withResolvers<never>();
    vi.spyOn(api, "POST").mockReturnValue(read.promise);
    await show({ year: 2027, by: "country" });
    // Three countries by two months, of which only DK is on screen.
    await pasteInto("DK Jan 2027", "1\t10\n2\t20\n3\t30\n");
    expect(filled()).toEqual({});
    expect(container.textContent).toContain(
      "the country values are still loading",
    );
    // One cell copied from a spreadsheet ends in a line break.
    await pasteInto("DK Jan 2027", "5\r\n");
    expect(filled()).toEqual({ "DK Jan 2027": "5" });
    await click("Discard changes");
    read.reject(new Error("down"));
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Some values may be missing");
    });
    await pasteInto("DK Jan 2027", "1\t10\n2\t20\n3\t30\n");
    expect(filled()).toEqual({});
    expect(sheet()).not.toBeNull();
  });

  it("places by the lines that stood when it was pasted", async () => {
    await splitOver(["DK", "SE"]);
    await pasteInto("DK Jan 2027", "1\t3\n2\t4\n");
    await act(async () => {
      client.setQueriesData<string[]>({ queryKey: ["budget", "values"] }, [
        "DK",
        "FI",
        "SE",
      ]);
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(input("FI Jan 2027")).not.toBeNull();
    });
    await click("Fill in by country");
    expect(filled()).toEqual({
      "DK Jan 2027": "1",
      "DK Feb 2027": "3",
      "SE Jan 2027": "2",
      "SE Feb 2027": "4",
    });
  });

  it.each([
    ["last", "1\t10\n2\t20\n3\t30\n"],
    ["first", "3\t30\n1\t10\n2\t20\n"],
  ])(
    "asks where the total stands, and leaves it out: %s",
    async (at, block) => {
      await splitOver(["DK", "SE"]);
      await pasteInto("DK Jan 2027", block);
      expect(filled()).toEqual({});
      await click(`Fill in by country, total ${at}`);
      expect(filled()).toEqual({
        "DK Jan 2027": "1",
        "DK Feb 2027": "10",
        "SE Jan 2027": "2",
        "SE Feb 2027": "20",
      });
      // The total was left out as the preview said, so nothing is amiss.
      expect(container.textContent).not.toContain("Not filled in");
    },
  );

  it("names each number in the preview as it would be filled in", async () => {
    await splitOver(["DK", "SE"]);
    await pasteInto("DK Jan 2027", "300\n100\n200\n");
    expect(filled()).toEqual({});
    const previews = [...(sheet()?.querySelectorAll("section") ?? [])].map(
      (section) => [
        section.querySelector("h3")?.textContent,
        ...[...section.querySelectorAll("tr")].map((row) =>
          [...row.children].map((cell) => cell.textContent).join(" "),
        ),
      ],
    );
    expect(previews).toEqual([
      [
        "Country down, month across, total first",
        "Country Jan 2027",
        "Total, left out 300",
        "DK 100",
        "SE 200",
      ],
      [
        "Country down, month across, total last",
        "Country Jan 2027",
        "DK 300",
        "SE 100",
        "Total, left out 200",
      ],
    ]);
  });

  it("shows every number of a wide block, a few columns at a time", async () => {
    await splitOver(["DK", "SE"]);
    const row = Array.from({ length: 12 }, (_, at) => String(at + 1));
    await pasteInto("DK Jan 2027", row.join("\t"));
    const tables = [...(sheet()?.querySelectorAll("table") ?? [])].map(
      (table) =>
        [...table.querySelectorAll("th, td")].map((c) => c.textContent),
    );
    expect(tables).toHaveLength(3);
    expect(tables[2]).toEqual([
      "Country",
      "Sep 2027",
      "Oct 2027",
      "Nov 2027",
      "Dec 2027",
      "DK",
      "9",
      "10",
      "11",
      "12",
    ]);
  });

  it("takes a total under the values from a later value on, not over them", async () => {
    await splitOver(["DK", "NO", "SE"]);
    await pasteInto("NO Jan 2027", "1\n2\n3\n");
    expect(button("Fill in by country, total first")).toBeUndefined();
    await click("Fill in by country, total last");
    expect(filled()).toEqual({ "NO Jan 2027": "1", "SE Jan 2027": "2" });
  });

  it("runs a column down the fields under it, and no further", async () => {
    await splitOver(["DK", "SE"]);
    await pasteInto("DK Jan 2027", "1\n2\n");
    await click("Fill in by country");
    expect(filled()).toEqual({ "DK Jan 2027": "1", "SE Jan 2027": "2" });
    await click("Discard changes");
    // Twelve months, or four months of DK, SE and Total: nothing says which.
    await pasteInto("DK Jan 2027", "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n");
    expect(filled()).toEqual({});
    expect(container.textContent).toContain("Nothing was pasted");
  });

  it("keeps the month open when a paste puts its wrong number right", async () => {
    await splitOver(["DK", "SE"]);
    await type("DK Jan 2027", "x");
    await leave("DK Jan 2027");
    await click("Collapse all");
    // The wrong number holds its month open, and a click cannot hide it.
    const button = groupRows()[0]?.querySelector("button");
    expect(button?.getAttribute("aria-disabled")).toBe("true");
    await fold("Jan 2027");
    expect(rowLabels()).toEqual(["DK", "SE"]);
    await pasteInto("DK Jan 2027", "5\r\n");
    expect(input("DK Jan 2027")?.value).toBe("5");
    expect(document.activeElement).toBe(input("DK Jan 2027"));
  });
});

describe("a column pasted down the year", () => {
  it("is refused when it runs past the year", async () => {
    seed(2027, [], actuals());
    await show({ year: 2027 });
    await pasteInto("Target Dec 2027", "1\n2\n3\n");
    expect(filled()).toEqual({});
    expect(container.textContent).toContain(
      "Paste one column of targets, with a row for each month.",
    );
  });

  it("compares no month the load stopped in", async () => {
    const total = actuals([
      ["2026-09-01", 1000],
      ["2026-10-01", 300],
    ]);
    seed(
      2026,
      [record("2026-09-01", "900"), record("2026-10-01", "900")],
      total,
      { trend: total },
    );
    went(null, "2026-11-30", { "": "2026-10-01" });
    const updated = "2026-10-10T04:00:00Z";
    Object.assign(metric, {
      data_freshness: {
        complete: true,
        inputs: [{ loaded_at: updated, source_updated_at: updated }],
      },
    });
    try {
      await show({ year: 2026 });
      expect(monthCell("Variance", 9)).toContain("100");
      expect(monthCell("Variance", 10)).toBe("Through 10 Oct");
      // A frozen copy never decides it: the live load is past the month.
      const later = "2026-11-30T04:00:00Z";
      Object.assign(metric, {
        data_freshness: {
          complete: true,
          inputs: [
            { loaded_at: later, source_updated_at: later },
            { loaded_at: updated, source_updated_at: null, frozen: true },
          ],
        },
      });
      await show({ year: 2026 });
      expect(monthCell("Variance", 10)).toContain("-600");
      // One input that seldom changes is old while the metric goes on.
      const now = "2026-11-30T04:00:00Z";
      const old = "2026-03-10T04:00:00Z";
      Object.assign(metric, {
        data_freshness: {
          complete: true,
          inputs: [
            { loaded_at: now, source_updated_at: now },
            { loaded_at: old, source_updated_at: old },
          ],
        },
      });
      const each = Array.from(
        { length: 11 },
        (_, at) => `2026-${String(at + 1).padStart(2, "0")}-01`,
      );
      const all = actuals(each.map((month) => [month, 1000]));
      seed(
        2026,
        each.map((month) => record(month, "900")),
        all,
        { trend: all },
      );
      went(null, "2026-11-30", { "": "2026-11-01" });
      await show({ year: 2026 });
      for (const month of [3, 6, 10])
        expect(monthCell("Variance", month)).toContain("100");
    } finally {
      Reflect.deleteProperty(metric, "data_freshness");
    }
  });

  describe("December, opened in January", () => {
    const JANUARY = new Date("2027-01-05T08:00:00Z");
    const input = (loaded_at: string | null, frozen?: true) => ({
      node_id: `raw_table:shop.${loaded_at ?? "undated"}`,
      label: "orders",
      loaded_at,
      source_updated_at: null,
      ...(frozen && { frozen }),
    });
    const december = async (
      inputs: ReturnType<typeof input>[],
      { complete = true, latest = "2026-12-01", withheld = false } = {},
    ) => {
      const total = actuals([
        ["2026-11-01", 1000],
        ["2026-12-01", 800],
      ]);
      seed(
        2026,
        [record("2026-11-01", "900"), record("2026-12-01", "900")],
        total,
        { trend: total },
      );
      went(null, "2027-01-05", { "": latest });
      Object.assign(metric, {
        data_freshness: {
          complete,
          inputs,
          ...(withheld && { live_input_withheld: true }),
        },
      });
      try {
        await show({ year: 2026 }, { now: JANUARY });
        expect(monthCell("Variance", 11)).toContain("100");
        return monthCell("Variance", 12);
      } finally {
        Reflect.deleteProperty(metric, "data_freshness");
      }
    };
    const recent = input("2027-01-05T03:00:00Z");
    const stopped = input("2026-12-28T03:00:00Z");
    const copy = input("2026-12-10T03:00:00Z", true);

    // A part of the upstream that is not traced leaves `complete` false.
    it.each([true, false])(
      "compares it once every live load is past it (complete: %s)",
      async (complete) => {
        expect(await december([recent, copy], { complete })).toContain("-100");
      },
    );

    it.each([true, false])(
      "says how far a load that stopped in it reaches (complete: %s)",
      async (complete) => {
        expect(await december([stopped, recent, copy], { complete })).toBe(
          "Through 28 Dec",
        );
      },
    );

    it("holds it back for a live input that is not shown, until January has rows", async () => {
      const hidden = { complete: false, withheld: true };
      for (const inputs of [[recent, copy], []])
        expect(await december(inputs, hidden)).toBe("Load time unknown");
      expect(
        await december([recent], { ...hidden, latest: "2027-01-01" }),
      ).toContain("-100");
    });

    it("compares it when a source was asked past it and had no new rows", async () => {
      const checked = (at: string) => ({ ...stopped, checked_at: at });
      expect(
        await december([checked("2027-01-05T02:00:00Z"), recent]),
      ).toContain("-100");
      // It was last asked in the month: what came after it is not known.
      expect(await december([checked("2026-12-30T02:00:00Z"), recent])).toBe(
        "Through 30 Dec",
      );
    });

    it("compares it when a table is only quiet, since January has rows", async () => {
      const latest = "2027-01-01";
      expect(await december([stopped, recent], { latest })).toContain("-100");
    });

    it.each(["country", "total"] as const)(
      "never lets one market's January clear another's December (by %s)",
      async (by) => {
        const total = actuals([["2026-12-01", 800]]);
        const split = actuals([["2026-12-01", 800]], [], {
          DK: [["2026-12-01", 500]],
          SE: [["2026-12-01", 300]],
        });
        seed(
          2026,
          ["DK", "SE"].map((country) =>
            record("2026-12-01", "350", { country }),
          ),
          split,
          { member: "shop.country", trend: total },
        );
        client.setQueryData(
          valuesQuery(since("shop.country", "2027-01-05")).queryKey,
          ["DK", "SE"],
        );
        Object.assign(metric, {
          data_freshness: { complete: true, inputs: [stopped, recent] },
        });
        const variance = (label: string) =>
          cellAt(label, 12)?.closest("tr")?.querySelectorAll("td")[2]
            ?.textContent;
        try {
          went("shop.country", "2027-01-05", {
            DK: "2027-01-01",
            SE: "2026-12-01",
          });
          await show({ year: 2026, by }, { now: JANUARY });
          expect(monthCell("Variance", 12)).toBe("Through 28 Dec");
          if (by === "country") {
            expect(variance("DK")).toContain("150");
            expect(variance("SE")).toBe("Through 28 Dec");
          }
          await act(async () => {
            went("shop.country", "2027-01-05", {
              DK: "2027-01-01",
              SE: "2027-01-01",
            });
            // The query cache tells the page in a task of its own.
            await new Promise((resolve) => setTimeout(resolve, 0));
          });
          expect(monthCell("Variance", 12)).toContain("100");
        } finally {
          Reflect.deleteProperty(metric, "data_freshness");
        }
      },
    );

    it.each(["country", "total"] as const)(
      "holds a sum back for a market that has a target and no sales (by %s)",
      async (by) => {
        const total = actuals([["2026-12-01", 500]]);
        const split = actuals([["2026-12-01", 500]], [], {
          DK: [["2026-12-01", 500]],
        });
        seed(
          2026,
          ["DK", "SE"].map((country) =>
            record("2026-12-01", "350", { country }),
          ),
          split,
          { member: "shop.country", trend: total },
        );
        client.setQueryData(
          valuesQuery(since("shop.country", "2027-01-05")).queryKey,
          ["DK", "SE"],
        );
        went("shop.country", "2027-01-05", {
          DK: "2027-01-01",
          SE: "2026-11-01",
        });
        Object.assign(metric, {
          data_freshness: { complete: true, inputs: [stopped, recent] },
        });
        try {
          await show({ year: 2026, by }, { now: JANUARY });
          expect(monthCell("Variance", 12)).toBe("Through 28 Dec");
        } finally {
          Reflect.deleteProperty(metric, "data_freshness");
        }
      },
    );

    it("says how far the load reaches when the month has no numbers at all", async () => {
      const total = actuals([["2026-11-01", 1000]]);
      seed(2026, [record("2026-12-01", "900")], total, { trend: total });
      went(null, "2027-01-05", { "": "2026-11-01" });
      Object.assign(metric, {
        data_freshness: {
          complete: true,
          inputs: [input("2026-11-30T03:00:00Z")],
        },
      });
      try {
        await show({ year: 2026 }, { now: JANUARY });
        expect(monthCell("Actual", 12)).toBe("Through 30 Nov");
        expect(monthCell("Variance", 12)).toBe("Through 30 Nov");
        // The quarter it ends is no whole one either.
        const quarter = groupRows().at(-1)?.querySelectorAll("td");
        expect(quarter?.[1]?.textContent).toContain("1,000");
        expect(quarter?.[2]?.textContent).toBe("Through 30 Nov");
      } finally {
        Reflect.deleteProperty(metric, "data_freshness");
      }
    });

    it("holds December back, and says why, when its later actuals cannot be read", async () => {
      vi.spyOn(api, "POST").mockRejectedValue(new Error("down"));
      const total = actuals([["2026-12-01", 800]]);
      seed(2026, [record("2026-12-01", "900")], total, { trend: total });
      Object.assign(metric, {
        data_freshness: { complete: true, inputs: [stopped] },
      });
      try {
        await show({ year: 2026 }, { now: JANUARY });
        await act(async () => {
          await vi.waitFor(() => {
            expect(container.textContent).toContain("could not be read");
          });
        });
        expect(monthCell("Variance", 12)).toBe("Through 28 Dec");
      } finally {
        Reflect.deleteProperty(metric, "data_freshness");
      }
    });

    it("asks for later actuals just past the load, where a source may run behind it", async () => {
      // No sales on 31 December, and a table that is quiet since 2 January.
      const total = actuals([["2026-11-01", 1000]]);
      seed(2026, [record("2026-12-01", "900")], total, { trend: total });
      const post = vi.spyOn(api, "POST").mockResolvedValue(
        reply({
          result: {
            fields: ["period", "actual"],
            records: [["2027-01-01", 30]],
          },
          has_more: false,
          next_cursor: null,
        }),
      );
      Object.assign(metric, {
        data_freshness: {
          complete: true,
          inputs: [input("2027-01-02T03:00:00Z")],
        },
      });
      try {
        await show({ year: 2026 }, { now: JANUARY });
        await act(async () => {
          await vi.waitFor(() => {
            expect(post).toHaveBeenCalled();
          });
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
        expect(monthCell("Actual", 12)).toBe("");
      } finally {
        Reflect.deleteProperty(metric, "data_freshness");
      }
    });

    it("asks each market alone, and any later actual where there is no target", async () => {
      const total = actuals([["2026-10-01", 500]]);
      const split = actuals([["2026-10-01", 500]], [], {
        DK: [["2026-10-01", 300]],
        SE: [["2026-10-01", 200]],
      });
      seed(
        2026,
        ["DK", "SE"].map((country) => record("2026-12-01", "350", { country })),
        split,
        { member: "shop.country", trend: total },
      );
      client.setQueryData(
        valuesQuery(since("shop.country", "2027-01-05")).queryKey,
        ["DK", "SE"],
      );
      went("shop.country", "2027-01-05", {
        DK: "2027-01-01",
        SE: "2026-10-01",
      });
      Object.assign(metric, {
        data_freshness: {
          complete: true,
          inputs: [input("2026-11-28T03:00:00Z")],
        },
      });
      try {
        await show({ year: 2026, by: "country" }, { now: JANUARY });
        const cells = (label: string) =>
          [
            ...(cellAt(label, 12)?.closest("tr")?.querySelectorAll("td") ?? []),
          ].map((cell) => cell.textContent);
        expect(monthCell("Variance", 12)).toBe("Through 28 Nov");
        expect(cells("SE").slice(1)).toEqual([
          "Through 28 Nov",
          "Through 28 Nov",
        ]);
        // Denmark sold in January, so it had nothing in December.
        expect(cells("DK").slice(1)).not.toContain("Not yet");
        expect(cells("DK").slice(1)).not.toContain("Through 28 Nov");
        // Nobody has a target for November.
        expect(monthCell("Actual", 11)).toBe("");
      } finally {
        Reflect.deleteProperty(metric, "data_freshness");
      }
    });

    it("counts only the metric's own actuals, none of them zero or after today", async () => {
      const post = vi.spyOn(api, "POST").mockResolvedValue(
        reply({
          result: {
            fields: ["period", "actual"],
            // A calendar gives a month without sales a zero.
            records: [
              ["2027-01-01", 0],
              ["2026-12-01", 800],
              ["2026-11-01", 1000],
            ],
          },
          has_more: false,
          next_cursor: null,
        }),
      );
      const latest = await client.query(latestQuery(since(null, "2027-01-05")));
      expect([...latest]).toEqual([["", "2026-12-01"]]);
      expect(post.mock.calls[0]?.[1]).toMatchObject({
        body: {
          aql: "explore { dimensions { period: shop.order_date | month() } measures { actual: net_sales } filters { shop.order_date >= @2026-01-01, shop.order_date <= @2027-01-05 } sorts { period desc } }",
        },
      });
    });

    it("compares nothing with a live input whose load is not on record", async () => {
      expect(await december([input(null), recent])).toBe("Load time unknown");
    });
  });

  it("names what it could not fill in", async () => {
    seed(2027, [
      ...Array.from({ length: 31 }, (_, at) =>
        record(`2027-03-${String(at + 1).padStart(2, "0")}`, "1", {}, "day"),
      ),
    ]);
    await show({ year: 2027 }, { budget: DAILY });
    await pasteInto("Target Feb 2027", "1\n2\n3\n");
    await click("Fill in");
    expect(input("Target Feb 2027")?.value).toBe("1");
    expect(input("Target Apr 2027")?.value).toBe("3");
    expect(container.textContent).toContain(
      "Not filled in, because it takes no target here: Mar 2027.",
    );
  });

  it("is shown by month first, so a quarter's sum between them is seen", async () => {
    seed(2027, []);
    await show({ year: 2027 });
    // The sheet showed rounded numbers, so the sum is not quite the parts'.
    await pasteInto("Target Jan 2027", "1000\n1000\n1000\n3001\n1100\n");
    expect(filled()).toEqual({});
    expect(
      [...(sheet()?.querySelectorAll("tbody tr") ?? [])].map((row) =>
        [...row.children].map((cell) => cell.textContent).join(" "),
      ),
    ).toEqual([
      "Jan 2027 1000",
      "Feb 2027 1000",
      "Mar 2027 1000",
      "Apr 2027 3001",
      "May 2027 1100",
    ]);
    await click("Cancel");
    expect(filled()).toEqual({});
  });
});

it("pastes nothing when a block holds more than the targets", async () => {
  seed(2026, [], actuals([["2026-10-01", 1000]]));
  await show({ year: 2026 });
  // A target and its actual, or two months: either could be meant.
  for (const block of ["1\t2", "1\t2\t3\t4\n5\t6\t7\t8"]) {
    await pasteInto("Target Nov 2026", block);
    expect(filled()).toEqual({});
    expect(container.textContent).toContain(
      "Paste one column of targets, with a row for each month.",
    );
  }
});

it("rejects a malformed cell inline and will not review it", async () => {
  seed(2027, []);
  await show({ year: 2027 });
  await type("Target Jan 2027", "12,5 abc");
  // Half a number is not yet a wrong one.
  expect(container.textContent).not.toContain("Use digits and a point");
  await leave("Target Jan 2027");
  expect(container.textContent).toContain("Use digits and a point");
  expect(button("Review changes")?.disabled).toBe(true);
});

it("sends one dry run, then one write holding every changed cell under the bare metric name", async () => {
  seed(2027, [record("2027-01-01", "100")]);
  const post = vi.spyOn(api, "POST").mockResolvedValue(
    reply({
      status: "ok",
      record: null,
      changes: [],
      counts: { new: 1, changed: 1, unchanged: 0, total: 2 },
    }),
  );
  await show({ year: 2027 });
  await type("Target Jan 2027", "110.50");
  await type("Target Feb 2027", "95");
  await click("Review changes");
  expect(post).toHaveBeenCalledTimes(1);
  expect(container.querySelector("[data-review]")?.textContent).toBe(
    "2 targets change",
  );
  vi.spyOn(api, "GET").mockResolvedValue(
    reply({ records: [record("2027-01-01", "110.50")] }),
  );
  await click("Save 2 targets");
  expect(post).toHaveBeenCalledTimes(2);
  const [first, second] = post.mock.calls;
  expect(first?.[1]).toMatchObject({
    params: { path: { name: "set_budget" }, query: { dry_run: true } },
  });
  expect(second?.[1]).toMatchObject({
    params: { query: { dry_run: false } },
  });
  const items = (second?.[1] as unknown as { body: { items: unknown[] } }).body
    .items;
  expect(items).toEqual([
    {
      attach_metric: "net_sales",
      attach_from: "2027-01-01",
      attach_to: "2027-01-31",
      attach_grain: "month",
      fields: { value: "110.50" },
    },
    {
      attach_metric: "net_sales",
      attach_from: "2027-02-01",
      attach_to: "2027-02-28",
      attach_grain: "month",
      fields: { value: "95" },
    },
  ]);
  expect(container.textContent).toContain("Saved.");
});

it("asks how the last run went before it says when a saved target is in the plan", async () => {
  const answer = (waits_for_run: boolean) =>
    ({ budget: { ...BUDGET, waits_for_run } }) as never;
  const owners = ownersQuery("shop.net_sales");
  client.setQueryData(owners.queryKey, answer(false));
  const Tab = () => (
    <BudgetView
      dataset="shop"
      metric={metric}
      budget={useQuery(owners).data?.budget ?? BUDGET}
      search={{ year: 2027 }}
      onSearch={() => undefined}
      hasPlan
      planBreakdowns={[]}
      now={NOW}
    />
  );
  seed(2027, [record("2027-01-01", "100")]);
  vi.spyOn(api, "POST").mockResolvedValue(
    reply({
      status: "ok",
      record: null,
      changes: [],
      counts: { new: 0, changed: 1, unchanged: 0, total: 1 },
    }),
  );
  // A run failed since the tab opened, which the api is slow to say.
  const read = Promise.withResolvers<never>();
  vi.spyOn(api, "GET").mockImplementation((path: string) =>
    path === "/api/v1/metrics/{name}/owners"
      ? read.promise
      : Promise.resolve(reply({ records: [record("2027-01-01", "110.50")] })),
  );
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <Tab />
      </QueryClientProvider>,
    );
    await Promise.resolve();
  });
  await click("Expand all");
  await type("Target Jan 2027", "110.50");
  await click("Review changes");
  await click("Save 1 target");
  expect(container.textContent).not.toContain("Saved.");
  await act(async () => {
    read.resolve(reply(answer(true)));
    await read.promise;
  });
  await vi.waitFor(() => {
    expect(container.textContent).toContain("Saved. A run since the last good");
  });
  expect(container.textContent).not.toContain("two minutes");
});

it("shows a refusal on its cell with the code, rule and suggestion", async () => {
  seed(2027, [], actuals([], [], { DK: [], SE: [] }), {
    member: "shop.country",
  });
  vi.spyOn(api, "POST").mockResolvedValue({
    error: {
      code: "records.split_conflict",
      message: "Refused",
      field: "items[1].value",
      rule: "A period is split by one dimension.",
      suggestion: "Use the existing split dimension.",
    },
    response: new Response(null, { status: 409 }),
  });
  await show({ year: 2027, by: "country" });
  await type("DK Jan 2027", "10");
  await type("SE Jan 2027", "20");
  await leave("SE Jan 2027");
  await click("Review changes");
  // The refused target may be out of view, so the page goes to it.
  expect(document.activeElement).toBe(input("SE Jan 2027"));
  const alerts = [...container.querySelectorAll("[role=alert]")].map(
    (node) => node.textContent,
  );
  expect(alerts).toEqual([
    "records.split_conflict. A period is split by one dimension.. Use the existing split dimension.",
  ]);
  const owner = input("SE Jan 2027")?.closest("div");
  expect(owner?.querySelector("[role=alert]")).not.toBeNull();
  expect(container.querySelector("[data-review]")).toBeNull();
});

it("reports a failure that is not an API refusal instead of losing it", async () => {
  seed(2027, []);
  vi.spyOn(api, "POST").mockRejectedValue(new Error("Network is down"));
  await show({ year: 2027 });
  await type("Target Jan 2027", "10");
  await click("Review changes");
  expect(container.querySelector("[role=alert]")?.textContent).toBe(
    "Network is down",
  );
});

it("holds the year, grain and level while changes are open, until they are discarded", async () => {
  seed(2027, []);
  const search = vi.fn();
  await show({ year: 2027 }, {}, search);
  await type("Target Jan 2027", "10");
  expect(select("Year")?.disabled).toBe(true);
  expect(select("Grain")?.disabled).toBe(true);
  expect(
    [...container.querySelectorAll("#budget-by + .mb-segmented button")].every(
      (b) => (b as HTMLButtonElement).disabled,
    ),
  ).toBe(true);
  await click("Country");
  expect(search).not.toHaveBeenCalled();
  await click("Discard changes");
  expect(input("Target Jan 2027")?.value).toBe("");
  expect(select("Year")?.disabled).toBe(false);
  expect(button("Discard changes")).toBeUndefined();
  await click("Country");
  expect(search).toHaveBeenCalledWith({ by: "country" });
});

it("offers the level as a By select for phones, beside Year and Grain", async () => {
  seed(2027, []);
  const search = vi.fn();
  await show({ year: 2027 }, {}, search);
  const by = select("By");
  // Shown below 768 in place of the segments, which run past a phone's edge.
  expect(by?.closest("label")?.className).toContain("md:hidden");
  expect(
    container.querySelector("#budget-by")?.parentElement?.className,
  ).toContain("hidden");
  expect([...(by?.options ?? [])].map((option) => option.text)).toEqual([
    "Total",
    "Country",
  ]);
  expect(by?.value).toBe("total");
  await act(async () => {
    if (by) {
      by.value = "country";
      by.dispatchEvent(new Event("change", { bubbles: true }));
    }
    await Promise.resolve();
  });
  expect(search).toHaveBeenCalledWith({ by: "country" });
});

it("says only admins can set a budget whose metric has no budget tag", async () => {
  const original = [...metric.tags];
  Object.assign(metric, { tags: ["direction:higher_is_better"] });
  try {
    seed(2027, [record("2027-01-01", "100")]);
    await show({ year: 2027 }, { budget: { ...BUDGET, can_set: false } });
    expect(container.querySelector("input")).toBeNull();
    expect(container.querySelector("[data-owner-only]")?.textContent).toBe(
      "Only admins can set this target.",
    );
  } finally {
    Object.assign(metric, { tags: original });
  }
});

it("names a budget's owning teams from the tag, sentence-cased", () => {
  expect(notOwnerReason(["budget:sales_ops"], ["budget"])).toBe(
    "Only Sales ops' target owners and admins can set this target.",
  );
  expect(
    notOwnerReason(["budget:", "budgetfinance", "owner:finance"], ["budget"]),
  ).toBe("Only admins can set this target.");
  expect(
    notOwnerReason(["budget:finance", "budget:marketing"], ["budget"]),
  ).toBe(
    "Only Finance's or Marketing's target owners and admins can set this target.",
  );
});

it("clamps a year in the address to the years on offer", async () => {
  seed(2028, []);
  await show({ year: 2099 });
  expect(select("Year")?.value).toBe("2028");
});

it("locks every budget cell for someone who does not set this budget", async () => {
  seed(2027, [record("2027-01-01", "100")]);
  await show({ year: 2027 }, { budget: { ...BUDGET, can_set: false } });
  expect(container.querySelector("input")).toBeNull();
  // The metric carries budget:finance: the tab names that team, never a person.
  expect(container.querySelector("[data-owner-only]")?.textContent).toBe(
    "Only Finance's target owners and admins can set this target.",
  );
  expect(container.textContent).toContain("100");
  expect(button("Review changes")).toBeUndefined();
});

it("shows a stored value in the metric's format until the cell is focused", async () => {
  seed(2027, [
    record("2027-01-01", "470000"),
    record("2027-02-01", "480000.50"),
  ]);
  await show({ year: 2027 });
  expect(input("Target Jan 2027")?.value).toBe("470,000");
  expect(input("Target Feb 2027")?.value).toBe("480,001");
  await act(async () => {
    input("Target Feb 2027")?.focus();
    await Promise.resolve();
  });
  // Editing shows the exact stored decimal string, never a float's rendering.
  expect(input("Target Feb 2027")?.value).toBe("480000.50");
  expect(input("Target Jan 2027")?.value).toBe("470,000");
  await act(async () => {
    input("Target Feb 2027")?.blur();
    await Promise.resolve();
  });
  expect(input("Target Feb 2027")?.value).toBe("480,001");
});

it("keeps a typed value exact while it is a draft", async () => {
  seed(2027, [record("2027-01-01", "470000")]);
  await show({ year: 2027 });
  await type("Target Jan 2027", "470000.125");
  expect(input("Target Jan 2027")?.value).toBe("470000.125");
});

const DAILY: BudgetBlock = {
  ...BUDGET,
  grains: ["day", "month", "quarter", "year"],
};

describe("a split value's variance", () => {
  const seen = (value: string, month: number) =>
    [
      ...(cellAt(value, month)?.closest("tr")?.querySelectorAll("td") ?? []),
    ].map((cell) => cell.textContent);
  it("compares with the target its cell shows, when that is set by day", async () => {
    seed(
      2026,
      Array.from({ length: 30 }, (_, day) =>
        record(
          `2026-11-${String(day + 1).padStart(2, "0")}`,
          "10",
          { country: "DK" },
          "day",
        ),
      ),
      actuals([["2026-11-01", 250]], [], { DK: [["2026-11-01", 250]] }),
      { member: "shop.country" },
    );
    await show({ year: 2026, by: "country" }, { budget: DAILY });
    const [target, actual, gap] = seen("DK", 11);
    expect(target).toContain("300");
    expect(actual).toContain("250");
    expect(gap).toContain("50 (-16.7%)");
  });

  it("is empty when the cell shows no target", async () => {
    seed(
      2026,
      [record("2026-10-01", "90")],
      actuals(
        [["2026-10-01", 90]],
        [["2026-10-01", 100]],
        {
          DK: [["2026-10-01", 90]],
        },
        { DK: [["2026-10-01", 100]] },
      ),
      { plan: true, planBy: true, member: "shop.country" },
    );
    await show(
      { year: 2026, by: "country" },
      { hasPlan: true, planBreakdowns: ["country"] },
    );
    const [target, , gap] = seen("DK", 10);
    expect(target).toContain("No target");
    expect(gap).toBe("");
  });
});

describe("the values a split can take a target for", () => {
  const ask = () =>
    valuesQuery({
      dataset: "shop",
      metric: "net_sales",
      date: "shop.order_date",
      member: "shop.country",
      from: "2025-01-01",
      to: "2026-11-30",
    });
  const page = (more: boolean) =>
    reply({
      result: {
        fields: ["member", "actual"],
        records: [
          ["DK", "1"],
          [null, "2"],
          ["SE", "3"],
        ],
      },
      has_more: more,
      next_cursor: null,
    });
  it("reads them between the two days, without the rows that name none", async () => {
    const post = vi.spyOn(api, "POST").mockResolvedValue(page(false));
    expect(await client.query(ask())).toEqual(["DK", "SE"]);
    expect(post.mock.calls[0]?.[1]).toMatchObject({
      body: {
        dataset: "shop",
        aql: "explore { dimensions { member: shop.country } measures { actual: net_sales } filters { shop.order_date >= @2025-01-01, shop.order_date <= @2026-11-30 } sorts { member asc } }",
      },
    });
  });
  it("refuses a list that is cut short", async () => {
    vi.spyOn(api, "POST").mockResolvedValue(page(true));
    await expect(client.query(ask())).rejects.toMatchObject({
      kind: "budget.actuals_too_many",
    });
  });
  it("says a list may be incomplete, and only where the list is used", async () => {
    const split = { member: "shop.country" };
    seed(2025, [], actuals([], [], { NO: [["2025-01-01", 1]] }), split);
    seed(2027, [], actuals(), split);
    client.removeQueries({ queryKey: ["budget", "values"] });
    vi.spyOn(api, "POST").mockRejectedValue(new Error("down"));
    await show({ year: 2027, by: "country" });
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Some values may be missing");
    });
    expect(container.textContent).not.toContain("actual values could not");
    await show({ year: 2025, by: "country" });
    expect(container.textContent).not.toContain("Some values may be missing");
  });
});

it("offers the values of the last years where a year has none of its own", async () => {
  const known = ["DK", "SE"];
  const split = { member: "shop.country", known };
  seed(2027, [], actuals(), split);
  await show({ year: 2027, by: "country" });
  expect(rowLabels().slice(0, 3)).toEqual(["DK", "SE", "DK"]);
  expect(input("SE Jan 2027")).not.toBeNull();
  // A closed year keeps to the values it had.
  seed(2025, [], actuals([], [], { NO: [["2025-01-01", 1]] }), split);
  await show({ year: 2025, by: "country" });
  expect(rowLabels().slice(0, 2)).toEqual(["NO", "NO"]);
});

it("pastes a row of months down the year", async () => {
  seed(2027, []);
  await show({ year: 2027 });
  await pasteInto("Target Jan 2027", "10\t20\t30\n");
  await click("Fill in");
  expect(
    ["Jan", "Feb", "Mar"].map((m) => input(`Target ${m} 2027`)?.value),
  ).toEqual(["10", "20", "30"]);
});

describe("the Total row in a split", () => {
  const split = (plan: [string, number][], records: BudgetRecord[] = []) => {
    seed(
      2026,
      records,
      actuals([["2026-10-01", 1000]], [], { DK: [["2026-10-01", 1000]] }),
      { plan: true, member: "shop.country", trend: actuals([], plan) },
    );
    return show({ year: 2026, by: "country" }, { hasPlan: true });
  };

  it("shows the source plan total, locked, with its note and the variance", async () => {
    await split([["2026-10-01", 900]]);
    expect(monthCell("Total", 10)).toContain("900");
    expect(monthCell("Total", 10)).toContain("From the plan data");
    expect(monthCell("Total", 10)).not.toContain("No target");
    expect(monthCell("Variance", 10)).toContain("100 (11.1%)");
    // Members have no plan of their own here.
    expect(monthCell("DK", 10)).toContain("No target");
  });

  it("says no budget only where neither a record nor a plan exists", async () => {
    await split([["2026-09-01", 800]]);
    expect(monthCell("Total", 10)).toContain("No target");
    expect(monthCell("Total", 10)).not.toContain("From the plan data");
    expect(monthCell("Variance", 10)).toBe("");
    expect(monthCell("Total", 9)).toContain("800");
  });

  it("shows a stored total record instead of the plan", async () => {
    await split([["2026-10-01", 900]], [record("2026-10-01", "950")]);
    expect(monthCell("Total", 10)).toContain("950");
    expect(monthCell("Total", 10)).not.toContain("From the plan data");
    expect(monthCell("Variance", 10)).toContain("50 (5.3%)");
  });

  it("says in the hint what the plan covers in each mode", async () => {
    await split([["2026-10-01", 900]]);
    expect(container.textContent).toContain(
      "only the total comes from the plan",
    );
    seed(2026, [], actuals([], [["2026-10-01", 900]]), { plan: true });
    await show({ year: 2026 }, { hasPlan: true });
    expect(container.textContent).toContain("the months show the plan data");
    expect(container.textContent).not.toContain("only the total comes");
  });
});

it("tells a setter which months take a number and how closed months change", async () => {
  seed(2026, [record("2026-10-01", "900")], actuals([["2026-10-01", 1000]]));
  await show({ year: 2026 });
  expect(container.textContent).toContain(
    "Open periods take a number: type it or paste a block from a spreadsheet.",
  );
  expect(container.textContent).toContain(
    "A target for a closed period changes through a pull request that says the number will change.",
  );
});

it("does not tell a reader who cannot set the budget how to set it", async () => {
  seed(2026, [record("2026-10-01", "900")], actuals([["2026-10-01", 1000]]));
  await show({ year: 2026 }, { budget: { ...BUDGET, can_set: false } });
  expect(container.textContent).not.toContain("Open periods take a number");
});

describe("a locked cell's reason", () => {
  const lockedCell = () => {
    const cell = cellAt("Target", 10)?.querySelector<HTMLElement>(
      "[data-locked]",
    );
    if (cell === null || cell === undefined) throw new Error("no locked cell");
    return cell;
  };
  const shown = () => container.querySelector("[data-reason]");

  it("is focusable, shows on focus and click, and hides on Escape", async () => {
    seed(2026, [record("2026-10-01", "900")], actuals([["2026-10-01", 1000]]));
    await show({ year: 2026 });
    const cell = lockedCell();
    expect(cell.tabIndex).toBe(0);
    expect(shown()).toBeNull();
    // The screen-reader text is there before anything opens.
    expect(cell.querySelector(".sr-only")?.textContent).toContain("Closed:");
    await act(async () => {
      cell.focus();
      await Promise.resolve();
    });
    expect(shown()?.textContent).toContain("Closed: this period starts before");
    expect(cell.contains(shown())).toBe(true);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      await Promise.resolve();
    });
    expect(shown()).toBeNull();
    await act(async () => {
      cell.click();
      await Promise.resolve();
    });
    expect(shown()).not.toBeNull();
    await act(async () => {
      document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      await Promise.resolve();
    });
    expect(shown()).toBeNull();
  });

  it("shows the not-owner reason to a reader", async () => {
    seed(2026, [record("2026-10-01", "900")], actuals([["2026-10-01", 1000]]));
    await show({ year: 2026 }, { budget: { ...BUDGET, can_set: false } });
    await act(async () => {
      lockedCell().click();
      await Promise.resolve();
    });
    expect(shown()?.textContent).toBe(
      "Only Finance's target owners and admins can set this target.",
    );
  });
});

it("leaves the actual and variance out where every period is ahead", async () => {
  seed(2027, [record("2027-01-01", "900")]);
  await show({ year: 2027 });
  expect(heads()).toEqual(["Month", "Target"]);
});

it("shows a difference that rounds to zero without a sign or a verdict", async () => {
  seed(
    2026,
    [record("2026-10-01", "1000000")],
    actuals([["2026-10-01", 999999.7]]),
  );
  await show({ year: 2026 });
  expect(monthCell("Variance", 10)).toBe("0 (0.0%)");
  expect(cellAt("Variance", 10)?.innerHTML).not.toMatch(/text-(better|worse)/u);
});

it("offers no level where the metric has no split", async () => {
  seed(2027, []);
  await show({ year: 2027 }, { budget: { ...BUDGET, split_by: [] } });
  expect(select("By")).toBeNull();
  expect(container.querySelector("#budget-by")).toBeNull();
});

it("says Not yet for actual and variance after the latest actual", async () => {
  seed(2026, [record("2026-10-01", "900")], actuals([["2026-10-01", 1000]]));
  await show({ year: 2026 });
  expect(monthCell("Actual", 11)).toBe("Not yet");
  expect(monthCell("Variance", 12)).toBe("Not yet");
  expect(monthCell("Actual", 10)).toContain("1,000");
  // Before the latest actual, a month without one stays blank.
  expect(monthCell("Actual", 3)).toBe("");
});

describe("a month's days", () => {
  const JUNE = { year: 2027, grain: "day", month: 6 };
  const days = (
    value: (day: number) => string,
    narrow: Record<string, string> = {},
  ) =>
    Array.from({ length: 30 }, (_, index) =>
      record(
        `2027-06-${String(index + 1).padStart(2, "0")}`,
        value(index + 1),
        narrow,
        "day",
      ),
    );
  const seedJune = (records: BudgetRecord[], grid = actuals()) => {
    seed(2027, records, grid, { grain: "day", month: 6, trend: grid });
  };
  const missing = () => container.querySelector("[data-missing]")?.textContent;
  const daysTotal = () =>
    container.querySelector("[data-days-total]")?.textContent;
  const bodyOf = (call: unknown[] | undefined) =>
    (
      call?.[1] as {
        body: {
          items: {
            attach_grain: string;
            attach_from: string;
            narrow?: Record<string, string>;
            fields: { value: string };
          }[];
          replace?: boolean;
        };
      }
    ).body;
  const answer = (total: number, replaced: unknown[] = []) =>
    reply({
      status: "dry_run",
      record: null,
      changes: [],
      counts: { new: total, changed: 0, unchanged: 0, total },
      replaced,
    });
  async function fill(from: string, to: string, value: string) {
    await act(async () => {
      for (const [label, text] of [
        ["Fill from", from],
        ["to", to],
      ] as const) {
        const field = select(label);
        if (field === null) throw new Error(`No select ${label}`);
        field.value = text;
        field.dispatchEvent(new Event("change", { bubbles: true }));
        await Promise.resolve();
      }
    });
    await type("Value for each day", value);
    await act(async () => {
      container
        .querySelector("form")
        ?.dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true }),
        );
      await Promise.resolve();
    });
  }

  it("opens on the month grain and offers days with a month to pick", async () => {
    seed(2027, []);
    const search = vi.fn();
    await show({ year: 2027 }, { budget: DAILY }, search);
    expect(select("Grain")?.value).toBe("month");
    expect([...(select("Grain")?.options ?? [])].map((o) => o.text)).toEqual([
      "Day",
      "Month",
      "Quarter",
      "Year",
    ]);
    expect(select("Month")).toBeNull();
    seedJune([]);
    await show(JUNE, { budget: DAILY }, search);
    expect(select("Month")?.value).toBe("6");
    // The days run down, one row each, under their weeks.
    expect(rowsShown()).toHaveLength(30);
    expect(groupLabels()).toEqual([
      "1 Jun to 6 Jun",
      "7 Jun to 13 Jun",
      "14 Jun to 20 Jun",
      "21 Jun to 27 Jun",
      "28 Jun to 30 Jun",
    ]);
    expect(input("Target Tue 1 Jun")).not.toBeNull();
    expect(select("Fill from")).not.toBeNull();
  });

  it("reads the days of the month alone", async () => {
    const post = vi.spyOn(api, "POST").mockResolvedValue(
      reply({
        result: { fields: ["period", "actual"], records: [] },
        has_more: false,
        next_cursor: null,
      }),
    );
    await client.query(actualsQuery(request(2027, { grain: "day", month: 6 })));
    expect(post.mock.calls[0]?.[1]).toMatchObject({
      body: {
        aql: "explore { dimensions { period: shop.order_date | day() } measures { actual: net_sales } filters { shop.order_date >= @2027-06-01, shop.order_date <= @2027-06-30 } sorts { period asc } }",
      },
    });
  });

  it("shares a month to the cent, whatever decimals a target may hold", async () => {
    seedJune([record("2027-06-01", "100")]);
    await show(JUNE, { budget: { ...DAILY, scale: 4 } });
    await click("Set Jun 2027 by day");
    expect(input("Target Tue 1 Jun")?.value).toBe("3.33");
    expect(input("Target Wed 30 Jun")?.value).toBe("3.43");
    expect(daysTotal()).toBe("Jun 2027: 100, was 100");
  });

  it("writes a month's target out over its days, and replaces it in one write", async () => {
    seedJune([record("2027-06-01", "900000")]);
    await show(JUNE, { budget: DAILY });
    // The month holds its days: none takes a number until it is written out.
    expect(input("Target Tue 1 Jun")).toBeNull();
    expect(container.textContent).toContain("Part of the target for Jun 2027.");
    expect(
      container.querySelector("[data-longer-target]")?.textContent,
    ).toContain("Jun 2027 has one target: 900,000.");
    await click("Set Jun 2027 by day");
    expect(input("Target Tue 1 Jun")?.value).toBe("30000");
    expect(daysTotal()).toBe("Jun 2027: 900,000, was 900,000");
    await type("Target Tue 1 Jun", "50000");
    expect(daysTotal()).toBe("Jun 2027: 920,000, was 900,000");
    const post = vi
      .spyOn(api, "POST")
      .mockResolvedValue(
        answer(30, [
          { id: "m", attach_grain: "month", attach_from: "2027-06-01" },
        ]),
      );
    await click("Review changes");
    expect(container.querySelector("[data-review]")?.textContent).toBe(
      "30 targets change, in place of the target for Jun 2027",
    );
    vi.spyOn(api, "GET").mockResolvedValue(
      reply({ records: days((day) => (day === 1 ? "50000" : "30000")) }),
    );
    await click("Save 30 targets");
    const body = bodyOf(post.mock.calls[1]);
    expect(body.replace).toBe(true);
    expect(body.items).toHaveLength(30);
    expect(body.items[0]).toMatchObject({
      attach_grain: "day",
      attach_from: "2027-06-01",
      fields: { value: "50000" },
    });
  });

  it("keeps the month's target when the change is discarded", async () => {
    seedJune([record("2027-06-01", "900000")]);
    await show(JUNE, { budget: DAILY });
    await click("Set Jun 2027 by day");
    await click("Discard changes");
    expect(input("Target Tue 1 Jun")).toBeNull();
    expect(button("Set Jun 2027 by day")).toBeDefined();
    expect(button("Review changes")?.disabled).toBe(true);
  });

  it("asks for every day of the month, naming those without a target", async () => {
    seedJune([]);
    await show(JUNE, { budget: DAILY });
    expect(missing()).toBeUndefined();
    await fill("2027-06-10", "2027-06-19", "75000");
    expect(input("Target Thu 10 Jun")?.value).toBe("75000");
    expect(input("Target Sun 20 Jun")?.value).toBe("");
    expect(missing()).toBe(
      "Jun 2027: 1 Jun to 9 Jun, 20 Jun to 30 Jun have no target.",
    );
    expect(button("Review changes")?.disabled).toBe(true);
    await fill("2027-06-01", "2027-06-09", "25000");
    await fill("2027-06-20", "2027-06-30", "25000");
    expect(missing()).toBeUndefined();
    expect(daysTotal()).toBe("Jun 2027: 1,250,000");
    expect(button("Review changes")?.disabled).toBe(false);
    const post = vi.spyOn(api, "POST").mockResolvedValue(answer(30));
    await click("Review changes");
    // Nothing is replaced, so the write does not say it may.
    expect(bodyOf(post.mock.calls[0]).replace).toBeUndefined();
  });

  it("pastes a spreadsheet column down the days", async () => {
    seedJune([]);
    await show(JUNE, { budget: DAILY });
    await pasteInto("Target Tue 1 Jun", "10\n20\n30\n");
    await click("Fill in");
    expect(
      ["Tue 1", "Wed 2", "Thu 3"].map(
        (day) => input(`Target ${day} Jun`)?.value,
      ),
    ).toEqual(["10", "20", "30"]);
  });

  it("starts on this week, or a month's first", async () => {
    const unfolded = () =>
      groupRows()
        .filter((row) => row.querySelector("[aria-expanded=true]"))
        .map((row) => row.parentElement?.dataset["group"]);
    seedJune([]);
    await showFolded(JUNE, { budget: DAILY });
    expect(unfolded()).toEqual(["1 Jun to 6 Jun"]);
    seed(2026, [], actuals(), { grain: "day", month: 11 });
    await showFolded(
      { year: 2026, grain: "day", month: 11 },
      { budget: DAILY },
    );
    // The clock stands at Monday 30 November.
    expect(unfolded()).toEqual(["30 Nov"]);
  });

  it("compares the last week of a past month that ends without sales", async () => {
    const sold = actuals(
      Array.from({ length: 30 }, (_, at): [string, number] => [
        `2026-05-${String(at + 1).padStart(2, "0")}`,
        12,
      ]),
    );
    seed(
      2026,
      Array.from({ length: 31 }, (_, at) =>
        record(`2026-05-${String(at + 1).padStart(2, "0")}`, "10", {}, "day"),
      ),
      sold,
      { grain: "day", month: 5, trend: sold },
    );
    const last = async (updated: string, complete = true) => {
      Object.assign(metric, {
        data_freshness: {
          complete,
          inputs: [{ loaded_at: updated, source_updated_at: updated }],
        },
      });
      await show({ year: 2026, grain: "day", month: 5 }, { budget: DAILY });
      return [...(groupRows().at(-1)?.querySelectorAll("td") ?? [])].map(
        (cell) => cell.textContent,
      );
    };
    try {
      const [target, actual, gap] = await last("2026-11-30T04:00:00Z");
      expect(target).toContain("70");
      expect(actual).toContain("72");
      expect(gap).toContain("2");
      // An input that is not traced, such as a dbt seed, does not decide it.
      expect((await last("2026-11-30T04:00:00Z", false))[2]).toContain("2");
      // A late load leaves the last day unknown, which is no day without sales.
      went(null, "2026-11-30", { "": "2026-05-01" });
      expect((await last("2026-05-31T04:00:00Z"))[2]).toBe("Through 31 May");
      // Sales in June show that the source had nothing for that day.
      went(null, "2026-11-30", { "": "2026-06-01" });
      expect((await last("2026-05-31T04:00:00Z"))[2]).toContain("2");
      // A source can run a day or two behind the load that reads it.
      went(null, "2026-11-30", { "": "2026-05-01" });
      expect((await last("2026-06-02T04:00:00Z"))[2]).toBe("Not yet");
    } finally {
      Reflect.deleteProperty(metric, "data_freshness");
    }
  });

  it("shows a month set by day as their sum, and puts it back to one target", async () => {
    const records = days(() => "30000.5");
    seed(2027, records);
    await show({ year: 2027 }, { budget: DAILY });
    expect(input("Target Jun 2027")).toBeNull();
    expect(monthCell("Target", 6)).toContain("900,015");
    expect(monthCell("Target", 6)).toContain("Set by day");
    expect(input("Target Jul 2027")).not.toBeNull();
    await click("Use one target");
    expect(input("Target Jun 2027")?.value).toBe("900015.0");
    const post = vi.spyOn(api, "POST").mockResolvedValue(
      answer(
        1,
        records.map(({ id, from }) => ({
          id,
          attach_grain: "day",
          attach_from: from,
        })),
      ),
    );
    await click("Review changes");
    expect(bodyOf(post.mock.calls[0])).toMatchObject({
      replace: true,
      items: [{ attach_grain: "month", attach_from: "2027-06-01" }],
    });
    expect(container.querySelector("[data-review]")?.textContent).toBe(
      "1 target changes, in place of 30 daily targets",
    );
  });

  it("writes each value of a split out over the days", async () => {
    seed(
      2027,
      [
        record("2027-06-01", "300", { country: "DK" }),
        record("2027-06-01", "600", { country: "SE" }),
      ],
      actuals(),
      { grain: "day", month: 6, member: "shop.country" },
    );
    await show(JUNE, { budget: DAILY });
    expect(
      container.querySelector("[data-longer-target]")?.textContent,
    ).toContain("Jun 2027 has one target per country.");
    await click("Set Jun 2027 by day");
    expect(input("DK Tue 1 Jun")?.value).toBe("10");
    expect(input("SE Wed 30 Jun")?.value).toBe("20");
    expect(daysTotal()).toBe("Jun 2027: 900, was 900");
  });

  it("does not write out a quarter over one month's days, or a closed month", async () => {
    seedJune([record("2027-04-01", "900", {}, "quarter")]);
    await show(JUNE, { budget: DAILY });
    expect(
      container.querySelector("[data-longer-target]")?.textContent,
    ).toContain("Set it by month first, then by day.");
    expect(button("Set Q2 2027 by day")).toBeUndefined();
    seed(2026, [record("2026-10-01", "900")], actuals(), {
      grain: "day",
      month: 10,
    });
    await show({ year: 2026, grain: "day", month: 10 }, { budget: DAILY });
    expect(
      container.querySelector("[data-longer-target]")?.textContent,
    ).toContain("It started before this month, so it is closed.");
    expect(button("Set Oct 2026 by day")).toBeUndefined();
    expect(select("Fill from")).toBeNull();
  });

  it("writes a quarter out over its months", async () => {
    seed(2027, [record("2027-04-01", "900", {}, "quarter")]);
    await show({ year: 2027 }, { budget: DAILY });
    await click("Set Q2 2027 by month");
    expect(
      ["Apr", "May", "Jun"].map((m) => input(`Target ${m} 2027`)?.value),
    ).toEqual(["300", "300", "300"]);
    await type("Target May 2027", "");
    expect(missing()).toBe("Q2 2027: May 2027 has no target.");
    expect(button("Review changes")?.disabled).toBe(true);
  });

  it("keeps a draft in the view it was typed in", async () => {
    seedJune([]);
    seed(2027, []);
    await show(JUNE, { budget: DAILY });
    await type("Target Tue 1 Jun", "30000");
    // The browser's Back changes the grain under the draft.
    await show({ year: 2027 }, { budget: DAILY });
    expect(input("Target Jun 2027")?.value).toBe("");
    expect(button("Review changes")?.disabled).toBe(true);
    await show(JUNE, { budget: DAILY });
    expect(input("Target Tue 1 Jun")?.value).toBe("30000");
  });

  it("takes no target over at another level while there are drafts", async () => {
    const records = [record("2027-01-01", "900", {}, "quarter")];
    seed(2027, records, actuals([], [], { DK: [["2027-01-01", 1]] }), {
      member: "shop.country",
    });
    seed(2027, records);
    const search = vi.fn();
    await show({ year: 2027, by: "country" }, { budget: DAILY }, search);
    expect(button("Set Q1 2027 by month")?.disabled).toBe(false);
    await type("DK Jun 2027", "100");
    expect(button("Set Q1 2027 by month")?.disabled).toBe(true);
    await click("Discard changes");
    await click("Set Q1 2027 by month");
    // The page follows the target's own level, where the drafts are.
    expect(search).toHaveBeenLastCalledWith({ by: "total" });
    await show({ year: 2027, by: "total" }, { budget: DAILY }, search);
    expect(input("Target Jan 2027")?.value).toBe("300");
    expect(input("Target Jun 2027")?.value).toBe("");
  });

  it("adds up a number typed with a space", async () => {
    seedJune([]);
    await show(JUNE, { budget: DAILY });
    await type("Target Tue 1 Jun", "30 000");
    expect(daysTotal()).toBe("Jun 2027: 30,000");
  });

  it("fills only the values of the split shown", async () => {
    const grid = actuals([], [], { DK: [["2027-06-01", 1]] });
    for (const member of ["shop.country", "shop.channel"])
      seed(
        2027,
        [],
        member === "shop.country"
          ? grid
          : actuals([], [], { Web: [["2027-06-01", 1]] }),
        { grain: "day", month: 6, member },
      );
    const budget = { ...DAILY, split_by: ["country", "channel"] };
    await show({ ...JUNE, by: "country" }, { budget });
    await act(async () => {
      const field = select("for");
      if (field === null) throw new Error("No select");
      field.value = "DK";
      field.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });
    await show({ ...JUNE, by: "channel" }, { budget });
    expect(select("for")?.value).toBe("");
    await fill("2027-06-01", "2027-06-30", "5");
    expect(input("Web Tue 1 Jun")?.value).toBe("5");
    const post = vi.spyOn(api, "POST").mockResolvedValue(answer(30));
    await click("Review changes");
    expect(
      new Set(
        bodyOf(post.mock.calls[0]).items.map((item) =>
          JSON.stringify(item.narrow),
        ),
      ),
    ).toEqual(new Set(['{"channel":"Web"}']));
  });

  it("offers no switch that one save cannot hold", async () => {
    const values = Array.from({ length: 14 }, (_, n) => `M${String(n)}`);
    seed(
      2027,
      values.map((country) => record("2027-06-01", "30", { country })),
      actuals(),
      { grain: "day", month: 6, member: "shop.country" },
    );
    await show(JUNE, { budget: DAILY });
    expect(
      container.querySelector("[data-longer-target]")?.textContent,
    ).toContain("By day it needs 420 targets, and one save takes 400.");
    expect(button("Set Jun 2027 by day")).toBeUndefined();
    // Days of a quarter for five values, put together at once.
    const quarter = values
      .slice(0, 5)
      .flatMap((country) =>
        ["04", "05", "06"].flatMap((month) =>
          Array.from({ length: month === "05" ? 31 : 30 }, (_, day) =>
            record(
              `2027-${month}-${String(day + 1).padStart(2, "0")}`,
              "1",
              { country },
              "day",
            ),
          ),
        ),
      );
    seed(2027, quarter, actuals(), {
      grain: "quarter",
      member: "shop.country",
    });
    await show({ year: 2027, grain: "quarter" }, { budget: DAILY });
    expect(button("Use one target")).toBeUndefined();
    expect(container.textContent).toContain(
      "use one target for each month first",
    );
    // A month is the longest step down, so it has no such advice.
    const june = Array.from({ length: 14 }, (_, n) => `M${String(n)}`).flatMap(
      (country) => days(() => "1", { country }),
    );
    seed(2027, june, actuals(), { member: "shop.country" });
    await show({ year: 2027 }, { budget: DAILY });
    expect(button("Use one target")).toBeUndefined();
    expect(container.textContent).toContain(
      "one target cannot take their place here",
    );
    expect(container.textContent).not.toContain("for each month first");
  });

  it("offers one target only over parts that lie inside the period", async () => {
    const week = (from: string, to: string) => ({
      ...record(from, "10", {}, "day"),
      attach_grain: "week" as const,
      to,
    });
    seed(2027, [
      week("2027-03-01", "2027-03-07"),
      week("2027-03-29", "2027-04-04"),
    ]);
    await show({ year: 2027 }, { budget: DAILY });
    expect(input("Target Mar 2027")).toBeNull();
    expect(button("Use one target")).toBeUndefined();
  });

  it("offers no one target in place of days set at different levels", async () => {
    const mixed = [
      ...days(() => "10").slice(0, 10),
      ...days(() => "10", { country: "DK" }).slice(10),
    ];
    seed(2027, mixed, actuals(), { member: "shop.country" });
    await show({ year: 2027, by: "total" }, { budget: DAILY });
    expect(button("Use one target")).toBeUndefined();
    expect(container.textContent).toContain("set at more than one level");
  });

  it("names the longer target once in a day it holds", async () => {
    seedJune([record("2027-06-01", "900000")]);
    await show(JUNE, { budget: DAILY });
    expect(monthCell("Target", 1)).toContain("In Jun 2027");
    expect(container.textContent).not.toContain("No single target");
  });

  it("says how many days a fill sets", async () => {
    seedJune([]);
    await show(JUNE, { budget: DAILY });
    expect(button("Fill 30 days")).toBeDefined();
    await fill("2027-06-30", "2027-06-30", "5");
    expect(button("Fill 1 day")).toBeDefined();
  });

  it("keeps the total and the save in view while there are changes", async () => {
    seedJune([]);
    await show(JUNE, { budget: DAILY });
    const bar = () => container.querySelector("[data-save-bar]");
    expect(bar()?.className).not.toContain("sticky");
    await fill("2027-06-01", "2027-06-30", "10");
    expect(bar()?.className).toContain("sticky");
    expect(bar()?.textContent).toContain("Jun 2027: 300");
  });

  it("holds the fields still until the answer is in", async () => {
    seed(2027, []);
    await show({ year: 2027 });
    let finish: (value: Awaited<ReturnType<typeof answer>>) => void = () =>
      undefined;
    vi.spyOn(api, "POST").mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }) as ReturnType<typeof api.POST>,
    );
    await type("Target Jan 2027", "100");
    const held = () => input("Target Feb 2027")?.closest("[inert]") !== null;
    expect(held()).toBe(false);
    // Chrome can give the table no size inside a fieldset.
    expect(container.querySelector("table")?.closest("fieldset")).toBeNull();
    await click("Review changes");
    expect(held()).toBe(true);
    await act(async () => {
      finish(answer(1));
      await Promise.resolve();
    });
    expect(held()).toBe(false);
    expect(button("Save 1 target")).toBeDefined();
  });

  it("drops a review that arrives after the view has changed", async () => {
    seed(2027, []);
    await show({ year: 2027 });
    let finish: (value: Awaited<ReturnType<typeof answer>>) => void = () =>
      undefined;
    vi.spyOn(api, "POST").mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }) as ReturnType<typeof api.POST>,
    );
    await type("Target Jan 2027", "100");
    await click("Review changes");
    // The browser's Back, while the review is on its way.
    await show({ year: 2027, grain: "quarter" });
    await act(async () => {
      finish(answer(1));
      await Promise.resolve();
    });
    expect(button("Save 1 target")).toBeUndefined();
    expect(container.querySelector("[data-review]")).toBeNull();
  });

  it.each([
    [new Error("The server did not answer."), "may have been saved."],
    [new ApiError(502, "unknown", "No answer."), "may have been saved."],
    [
      new ApiError(500, "actions.outcome_unknown", "Look at the row."),
      "may have been saved.",
    ],
    [new ApiError(409, "records.refused", "Refused."), "are not saved."],
    [new ApiError(503, "unavailable", "Retry."), "are not saved."],
  ])(
    "says what became of a save that failed after the view changed: %s",
    async (error, said) => {
      seed(2027, []);
      await show({ year: 2027 });
      const post = vi.spyOn(api, "POST").mockResolvedValue(answer(1));
      await type("Target Jan 2027", "100");
      await click("Review changes");
      let fail: (reason: Error) => void = () => undefined;
      post.mockReturnValue(
        new Promise((_, reject) => {
          fail = reject;
        }) as ReturnType<typeof api.POST>,
      );
      await click("Save 1 target");
      await show({ year: 2027, grain: "quarter" });
      await act(async () => {
        fail(error);
        await Promise.resolve();
      });
      // Between them stands the refusal's code, where it has one.
      expect(container.textContent).toContain(`left their view ${said}`);
      expect(container.textContent).toContain(error.message);
    },
  );

  it("says when a saved target waits for the next good run", async () => {
    const waiting = { ...BUDGET, waits_for_run: true };
    seed(2027, [record("2027-01-01", "120000.25")], actuals([]));
    await show({ year: 2027 }, { budget: waiting, hasPlan: true });
    expect(container.textContent).not.toContain("two minutes");
    expect(container.textContent).toContain("after the next good run");
    await show({ year: 2027 }, { hasPlan: true });
    expect(container.textContent).toContain("two minutes");
    expect(container.textContent).not.toContain("the next good run");
  });

  it("tells an owner the action is kept for others", async () => {
    seed(2027, []);
    await show(
      { year: 2027 },
      { budget: { ...BUDGET, can_set: false, owner_closed: true } },
    );
    expect(container.textContent).toContain(
      "this project has not opened target setting to it",
    );
    expect(container.textContent).not.toContain("target owners and admins");
  });

  it("offers a reader no way to change the grain", async () => {
    seedJune([record("2027-06-01", "900")]);
    await show(JUNE, { budget: { ...DAILY, can_set: false } });
    expect(container.querySelector("[data-longer-target]")).toBeNull();
    expect(select("Fill from")).toBeNull();
    expect(container.querySelector("[data-hint]")).toBeNull();
    seed(
      2027,
      days(() => "30"),
    );
    await show({ year: 2027 }, { budget: { ...DAILY, can_set: false } });
    expect(button("Use one target")).toBeUndefined();
  });

  describe("of a level", () => {
    const LEVEL: BudgetBlock = { ...DAILY, kind: "level" };

    describe("that is a percentage", () => {
      const original = metric.format;
      beforeEach(() => {
        Object.assign(metric, { format: "0.0%" });
      });
      afterEach(() => {
        Object.assign(metric, { format: original });
      });

      it("takes the percent a person reads and sends the fraction", async () => {
        seed(2027, [record("2027-01-01", "0.625")]);
        await show({ year: 2027 }, { budget: { ...LEVEL, scale: 4 } });
        expect(input("Target Jan 2027")?.value).toBe("62.5");
        const post = vi.spyOn(api, "POST").mockResolvedValue(answer(3));
        await type("Target Feb 2027", "62");
        await type("Target Mar 2027", "7.25%");
        await type("Target Apr 2027", "100");
        // What is stored already is no change.
        await type("Target Jan 2027", "62.5");
        await click("Review changes");
        expect(
          bodyOf(post.mock.calls[0]).items.map((item) => item.fields.value),
        ).toEqual(["0.62", "0.0725", "1"]);
      });

      it("leaves out the sign when it fills the days", async () => {
        seedJune([]);
        await show(JUNE, { budget: LEVEL });
        await fill("2027-06-01", "2027-06-02", "62%");
        expect(input("Target Tue 1 Jun")?.value).toBe("62");
      });

      it("leaves out the sign a spreadsheet copies, which the field shows", async () => {
        seed(2027, []);
        await show({ year: 2027 }, { budget: LEVEL });
        await pasteInto("Target Jan 2027", "11%\n12.5 %\n");
        await click("Fill in");
        expect(input("Target Jan 2027")?.value).toBe("11");
        expect(input("Target Feb 2027")?.value).toBe("12.5");
      });

      it("writes a month's percentage out over its days", async () => {
        seedJune([record("2027-06-01", "0.62")]);
        await show(JUNE, { budget: LEVEL });
        await click("Set Jun 2027 by day");
        expect(input("Target Tue 1 Jun")?.value).toBe("62");
        await fill("2027-06-01", "2027-06-01", "70");
        expect(input("Target Tue 1 Jun")?.value).toBe("70");
      });

      it.each(["+0.0%;-0.0%", '0.0% "of sales"', '"Rate "0.0%'])(
        "is read from the format %s, whatever stands around the number",
        async (format) => {
          Object.assign(metric, { format });
          seed(2027, [record("2027-01-01", "0.625")]);
          await show({ year: 2027 }, { budget: LEVEL });
          expect(input("Target Jan 2027")?.value).toBe("62.5");
          const post = vi.spyOn(api, "POST").mockResolvedValue(answer(1));
          await type("Target Feb 2027", "62");
          await click("Review changes");
          expect(bodyOf(post.mock.calls[0]).items[0]?.fields.value).toBe(
            "0.62",
          );
        },
      );

      it("says its unit in the field's name", async () => {
        seed(2027, []);
        await show({ year: 2027 }, { budget: LEVEL });
        expect(input("Target Jan 2027")?.getAttribute("aria-label")).toBe(
          "Target Jan 2027 (%)",
        );
      });

      it("counts the decimals a person types, not the fraction's", async () => {
        seed(2027, []);
        await show({ year: 2027 }, { budget: { ...LEVEL, scale: 2 } });
        await type("Target Jan 2027", "62.5");
        await leave("Target Jan 2027");
        expect(container.textContent).toContain("Use a whole percentage.");
        expect(button("Review changes")?.disabled).toBe(true);
      });

      it("keeps the format's own decimals in the variance", async () => {
        Object.assign(metric, { format: "0.00%" });
        seed(
          2026,
          [record("2026-10-01", "0.012")],
          actuals([["2026-10-01", 0.0124]]),
        );
        await show({ year: 2026 }, { budget: LEVEL });
        expect(monthCell("Variance", 10)).toBe("+0.04 points");
      });

      it("gives the variance in points", async () => {
        seed(
          2026,
          [record("2026-09-01", "0.62"), record("2026-10-01", "0.62")],
          actuals([
            ["2026-09-01", 0.6199],
            ["2026-10-01", 0.598],
          ]),
        );
        await show({ year: 2026 }, { budget: LEVEL });
        expect(monthCell("Variance", 10)).toBe("−2.2 points");
        expect(monthCell("Variance", 9)).toBe("0.0 points");
        expect(cellAt("Variance", 9)?.innerHTML).not.toContain("text-worse");
      });
    });

    it("repeats the month's level on each day and never adds it up", async () => {
      seedJune([record("2027-06-01", "45.5")]);
      await show(JUNE, { budget: LEVEL });
      // The month's level holds on each of its days.
      expect(monthCell("Target", 1)).toContain("46");
      await click("Set Jun 2027 by day");
      expect(input("Target Tue 1 Jun")?.value).toBe("45.5");
      expect(input("Target Wed 30 Jun")?.value).toBe("45.5");
      expect(daysTotal()).toBeUndefined();
    });

    it("has no single target for a month whose days differ", async () => {
      seed(
        2027,
        days((day) => (day < 10 ? "40" : "50")),
      );
      await show({ year: 2027 }, { budget: LEVEL });
      expect(monthCell("Target", 6)).toContain("No single target");
      await click("Use one target");
      // There is no one value to start from.
      expect(input("Target Jun 2027")?.value).toBe("");
      expect(missing()).toBe("Jun 2027 has no target.");
      expect(button("Review changes")?.disabled).toBe(true);
    });

    it("leaves the total out of a split", async () => {
      seed(
        2027,
        [record("2027-01-01", "45", { country: "DK" })],
        actuals([["2027-01-01", 44]], [], { DK: [["2027-01-01", 44]] }),
        { member: "shop.country" },
      );
      await show({ year: 2027 }, { budget: LEVEL });
      expect(rowLabels()).toEqual(Array(12).fill("DK"));
    });
  });
});

it("explains how targets are entered behind a question mark", async () => {
  seed(2027, []);
  await show({ year: 2027 });
  expect(container.querySelector("[data-hint-text]")).toBeNull();
  await act(async () => {
    container.querySelector<HTMLElement>("[data-hint]")?.focus();
    await Promise.resolve();
  });
  expect(container.querySelector("[data-hint-text]")?.textContent).toContain(
    "A target for a closed period changes through a pull request",
  );
});

it("names the folder whose owners set the target", () => {
  expect(notOwnerReason(["domain:sales.orders.returns"], ["domain"])).toBe(
    "Only the target owners of Sales / Orders / Returns, or of a folder above it, and admins can set this target.",
  );
});
