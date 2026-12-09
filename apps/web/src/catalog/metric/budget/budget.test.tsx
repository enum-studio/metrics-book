import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../../api/client";
import { brandQuery, parseBrand } from "../../../shell/brand";
import { DEFAULT_LOOK } from "../../../shell/brand-look.fixture";
import type { Metric } from "../queries";
import { BudgetView, type BudgetBlock } from "./page";
import {
  actualsQuery,
  budgetRecordsQuery,
  type Actuals,
  type ActualsRequest,
  type BudgetRecord,
} from "./queries";
import { notOwnerReason } from "./model";
import type { BudgetState } from "./search";

// The chart is drawn by the shared LineView, which has its own tests; here it
// reports the lines it was given.
vi.mock("../../../charts/line", () => ({
  LineView: ({ lines }: { lines: unknown[] }) => (
    <div data-plan-chart data-lines={JSON.stringify(lines)} />
  ),
}));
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
} as unknown as Pick<Metric, "name" | "format" | "values" | "tags">;
const BUDGET: BudgetBlock = {
  record_type: "budget",
  grains: ["month", "quarter", "year"],
  split_by: ["country"],
  can_set: true,
};

const record = (
  from: string,
  value: string,
  narrow: Record<string, string> = {},
  grain = "month",
): BudgetRecord => ({
  id: `${from}-${JSON.stringify(narrow)}`,
  key: null,
  fields: { value },
  author: "ada",
  version: 1,
  hidden: false,
  metric: "net_sales",
  from,
  to: from,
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

/** The reads a year's page makes: the records, the grid's answer and the month trend. */
function seed(
  year: number,
  records: BudgetRecord[],
  grid: Actuals = actuals(),
  options: {
    grain?: "month" | "quarter" | "year";
    member?: string | null;
    trend?: Actuals;
    plan?: boolean;
    /** The plan breaks down by the split's dimension. */
    planBy?: boolean;
  } = {},
) {
  client.setQueryData(
    budgetRecordsQuery(
      "net_sales",
      `${String(year)}-01-01`,
      `${String(year)}-12-31`,
    ).queryKey,
    records,
  );
  const plan = options.plan ?? false;
  // Set first: at the month grain with no split the grid reads the same key.
  client.setQueryData(
    actualsQuery(request(year, { plan })).queryKey,
    options.trend ?? actuals(),
  );
  client.setQueryData(
    actualsQuery(
      request(year, {
        grain: options.grain ?? "month",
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
  } = {},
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
          now={NOW}
        />
      </QueryClientProvider>,
    );
    await Promise.resolve();
  });
}
const input = (label: string) =>
  container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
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
const rowLabels = () =>
  [...container.querySelectorAll("tr th[scope=row]")].map(
    (th) => th.textContent,
  );
const pasteInto = (label: string, text: string) =>
  act(async () => {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: { getData: () => text },
    });
    input(label)?.dispatchEvent(event);
    await Promise.resolve();
  });

it("renders the year's periods with budget, actual and variance rows", async () => {
  seed(2027, [record("2027-01-01", "120000.25")]);
  await show({ year: 2027 });
  const heads = [...container.querySelectorAll("th[scope=col]")].map(
    (th) => th.textContent,
  );
  expect(heads[1]).toBe("Jan 2027");
  expect(heads[12]).toBe("Dec 2027");
  expect(rowLabels()).toEqual(["Budget", "Actual", "Variance"]);
  // The record is attached to the bare metric name, so this read found it.
  expect(input("Budget Jan 2027")?.value).toBe("120,000");
  expect(container.textContent).toContain(
    "A saved budget is in the plan after the next run.",
  );
  expect(container.querySelector("[data-plan-chart]")).toBeNull();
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
  const actual = [...container.querySelectorAll("tr")].find(
    (row) => row.querySelector("th")?.textContent === "Actual",
  );
  expect(actual?.textContent).toContain("5,000");
  expect(
    [...container.querySelectorAll("th[scope=col]")].map(
      (th) => th.textContent,
    ),
  ).toEqual(["", "Q1 2025", "Q2 2025", "Q3 2025", "Q4 2025"]);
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

it("shows a closed period read only with a lock and its reason", async () => {
  seed(2026, [record("2026-10-01", "900")], actuals([["2026-10-01", 1000]]));
  await show({ year: 2026 });
  expect(input("Budget Oct 2026")).toBeNull();
  expect(input("Budget Nov 2026")).not.toBeNull();
  expect(input("Budget Dec 2026")).not.toBeNull();
  expect(container.textContent).toContain(
    "Closed: this period starts before the current month",
  );
  expect(container.textContent).toContain("900");
  // Actual 1000 against budget 900.
  expect(container.textContent).toContain("100 (11.1%)");
});

const cellsOf = (label: string) =>
  [...container.querySelectorAll("tr")]
    .find((row) => row.querySelector("th")?.textContent === label)
    ?.querySelectorAll("td");
/** The column of a month in a one-row-per-label grid: January is the first. */
const monthCell = (label: string, month: number) =>
  cellsOf(label)?.[month - 1]?.textContent ?? "";

it("shows the published plan where no budget is stored, locked in a closed month", async () => {
  seed(2026, [], actuals([["2026-10-01", 1000]], [["2026-10-01", 900]]), {
    plan: true,
  });
  await show({ year: 2026 }, { hasPlan: true });
  expect(input("Budget Oct 2026")).toBeNull();
  expect(monthCell("Budget", 10)).toContain("900");
  expect(monthCell("Budget", 10)).toContain("From the plan data");
  expect(monthCell("Budget", 10)).not.toContain("No budget");
  // Actual 1000 against the plan 900.
  expect(monthCell("Variance", 10)).toContain("100 (11.1%)");
});

it("keeps an open month with a source plan editable, and a typed value becomes a budget", async () => {
  seed(2026, [], actuals([], [["2026-11-01", 1200]]), { plan: true });
  await show({ year: 2026 }, { hasPlan: true });
  expect(input("Budget Nov 2026")?.value).toBe("");
  expect(input("Budget Nov 2026")?.placeholder).toBe("1,200");
  expect(monthCell("Budget", 11)).toContain("From the plan data");
  await type("Budget Nov 2026", "1500");
  expect(input("Budget Nov 2026")?.value).toBe("1500");
  expect(monthCell("Budget", 11)).not.toContain("From the plan data");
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
  expect(input("Budget Nov 2026")?.value).toBe("1,300");
  expect(input("Budget Nov 2026")?.placeholder).toBe("");
  expect(monthCell("Budget", 11)).not.toContain("From the plan data");
  // Against the record 1300, not the plan 1200.
  expect(monthCell("Variance", 11)).toContain("100 (7.7%)");
});

it("says no budget only where neither a record nor a plan exists", async () => {
  seed(2026, [], actuals([["2026-10-01", 1000]], [["2026-09-01", 900]]), {
    plan: true,
  });
  await show({ year: 2026 }, { hasPlan: true });
  expect(monthCell("Budget", 10)).toContain("No budget");
  expect(monthCell("Budget", 10)).not.toContain("From the plan data");
  expect(monthCell("Variance", 10)).toBe("");
  expect(monthCell("Budget", 9)).toContain("900");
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
  expect(monthCell("DK", 10)).toContain("No budget");
});

it("tones the variance by the metric's direction", async () => {
  const tone = async (tags: string[]) => {
    Object.assign(metric, { tags });
    await show({ year: 2026 });
    return [...container.querySelectorAll("tr")]
      .find((row) => row.querySelector("th")?.textContent === "Variance")
      ?.querySelector("span.tabular-nums:not(:empty)")?.className;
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
  expect(rowLabels()).toEqual([
    "DK",
    "NO",
    "SE",
    "Total",
    "Actual DK",
    "Actual NO",
    "Actual SE",
    "Actual",
    "Variance",
  ]);
  expect(input("Total Jan 2027")).toBeNull();
  const row = (label: string) =>
    [...container.querySelectorAll("tr")].find(
      (each) => each.querySelector("th")?.textContent === label,
    );
  expect(row("Total")?.textContent).toContain("151");
  expect(row("Actual DK")?.textContent).toContain("90");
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
  const total = [...container.querySelectorAll("tr")].find(
    (row) => row.querySelector("th")?.textContent === "Total",
  );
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
  expect(input("Budget Jan 2027")).toBeNull();
  expect(container.textContent).toContain("Entered by country");
  expect(input("Budget Feb 2027")).not.toBeNull();
});

it("pastes a 2x3 block from a spreadsheet at the focused cell", async () => {
  seed(2027, [], actuals([], [], { DK: [], SE: [] }), {
    member: "shop.country",
  });
  await show({ year: 2027, by: "country" });
  await pasteInto("DK Feb 2027", "10\t20\t30.5\n40\t50\t60\n");
  expect(
    ["Feb", "Mar", "Apr"].map((m) => input(`DK ${m} 2027`)?.value),
  ).toEqual(["10", "20", "30.5"]);
  expect(
    ["Feb", "Mar", "Apr"].map((m) => input(`SE ${m} 2027`)?.value),
  ).toEqual(["40", "50", "60"]);
  expect(input("DK Jan 2027")?.value).toBe("");
  expect(container.textContent).not.toContain("had no editable target");
});

it("says how many pasted cells fell off the grid or onto a cell that cannot be edited", async () => {
  seed(2027, [], actuals());
  await show({ year: 2027 });
  // Dec takes the first cell; the second runs off the right edge, and the
  // second row lands on the Actual row.
  await pasteInto("Budget Dec 2027", "1\t2\n3\t4\n");
  expect(input("Budget Dec 2027")?.value).toBe("1");
  expect(container.textContent).toContain(
    "3 pasted cells had no editable target.",
  );
});

it("rejects a malformed cell inline and will not review it", async () => {
  seed(2027, []);
  await show({ year: 2027 });
  await type("Budget Jan 2027", "12,5 abc");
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
  await type("Budget Jan 2027", "110.50");
  await type("Budget Feb 2027", "95");
  await click("Review changes");
  expect(post).toHaveBeenCalledTimes(1);
  expect(container.querySelector("[data-review]")?.textContent).toBe(
    "2 budgets change",
  );
  vi.spyOn(api, "GET").mockResolvedValue(
    reply({ records: [record("2027-01-01", "110.50")] }),
  );
  await click("Save 2 budgets");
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
  await click("Review changes");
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
  await type("Budget Jan 2027", "10");
  await click("Review changes");
  expect(container.querySelector("[role=alert]")?.textContent).toBe(
    "Network is down",
  );
});

it("holds the year, grain and level while changes are open, until they are discarded", async () => {
  seed(2027, []);
  const search = vi.fn();
  await show({ year: 2027 }, {}, search);
  await type("Budget Jan 2027", "10");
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
  expect(input("Budget Jan 2027")?.value).toBe("");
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
      "Only admins can set this budget.",
    );
  } finally {
    Object.assign(metric, { tags: original });
  }
});

it("names a budget's owning teams from the tag, sentence-cased", () => {
  expect(notOwnerReason(["budget:sales_ops"])).toBe(
    "Only Sales ops' budget owners and admins can set this budget.",
  );
  expect(notOwnerReason(["budget:", "budgetfinance", "owner:finance"])).toBe(
    "Only admins can set this budget.",
  );
  expect(notOwnerReason(["budget:finance", "budget:marketing"])).toBe(
    "Only Finance's or Marketing's budget owners and admins can set this budget.",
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
    "Only Finance's budget owners and admins can set this budget.",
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
  expect(input("Budget Jan 2027")?.value).toBe("470,000");
  expect(input("Budget Feb 2027")?.value).toBe("480,001");
  await act(async () => {
    input("Budget Feb 2027")?.focus();
    await Promise.resolve();
  });
  // Editing shows the exact stored decimal string, never a float's rendering.
  expect(input("Budget Feb 2027")?.value).toBe("480000.50");
  expect(input("Budget Jan 2027")?.value).toBe("470,000");
  await act(async () => {
    input("Budget Feb 2027")?.blur();
    await Promise.resolve();
  });
  expect(input("Budget Feb 2027")?.value).toBe("480,001");
});

it("keeps a typed value exact while it is a draft", async () => {
  seed(2027, [record("2027-01-01", "470000")]);
  await show({ year: 2027 });
  await type("Budget Jan 2027", "470000.125");
  expect(input("Budget Jan 2027")?.value).toBe("470000.125");
});

it("keeps the row labels in view and hints at months beyond the edge", async () => {
  seed(2027, []);
  await show({ year: 2027 });
  const label = container.querySelector("th[scope=row]");
  expect(label?.className).toContain("sticky");
  expect(container.querySelector("[data-scroll-more]")).toBeNull();
  const frame = container.querySelector(".table-frame");
  Object.defineProperty(frame, "scrollWidth", { value: 2000 });
  Object.defineProperty(frame, "clientWidth", { value: 800 });
  await act(async () => {
    frame?.dispatchEvent(new Event("scroll"));
    await Promise.resolve();
  });
  expect(container.querySelector("[data-scroll-more]")).not.toBeNull();
});

it("turns the grid into one card per period below 1024 px", async () => {
  media(true);
  seed(2027, []);
  await show({ year: 2027 });
  const heads = [...container.querySelectorAll("th[scope=col]")].map(
    (th) => th.textContent,
  );
  expect(heads).toEqual(["Period", "Budget", "Actual", "Variance"]);
  expect(container.querySelectorAll("tr th[scope=row]")).toHaveLength(12);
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
    expect(monthCell("Total", 10)).not.toContain("No budget");
    expect(monthCell("Variance", 10)).toContain("100 (11.1%)");
    // Members have no plan of their own here.
    expect(monthCell("DK", 10)).toContain("No budget");
  });

  it("says no budget only where neither a record nor a plan exists", async () => {
    await split([["2026-09-01", 800]]);
    expect(monthCell("Total", 10)).toContain("No budget");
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

  it("keeps every row label on one line", async () => {
    await split([]);
    for (const row of container.querySelectorAll("tbody tr th"))
      expect(row.querySelector("span.whitespace-nowrap")).not.toBeNull();
  });
});

it("tells a setter which months take a number and how closed months change", async () => {
  seed(2026, [record("2026-10-01", "900")], actuals([["2026-10-01", 1000]]));
  await show({ year: 2026 });
  expect(container.textContent).toContain(
    "Open months take a number: type it or paste a block from a spreadsheet.",
  );
  expect(container.textContent).toContain(
    "Closed months change through a pull request that names the metric in expected_changes.",
  );
});

it("does not tell a reader who cannot set the budget how to set it", async () => {
  seed(2026, [record("2026-10-01", "900")], actuals([["2026-10-01", 1000]]));
  await show({ year: 2026 }, { budget: { ...BUDGET, can_set: false } });
  expect(container.textContent).not.toContain("Open months take a number");
});

describe("a locked cell's reason", () => {
  const lockedCell = () => {
    const cell =
      cellsOf("Budget")?.[9]?.querySelector<HTMLElement>("[data-locked]");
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
      "Only Finance's budget owners and admins can set this budget.",
    );
  });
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
