import { DEFAULT_NUMBER_BRAND } from "@metrics-book/charts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { brandQuery, parseBrand } from "../shell/brand";
import { DEFAULT_LOOK } from "../shell/brand-look.fixture";
import { pageQuery, type Page } from "../pages/data";
import { entityQuery } from "../pages/entity";
import { useDialogs } from "../shell/dialog-test";
import type { RowsAnswer, RowsTarget } from "./open";
import RowsPanel from "./panel";

const served = vi.hoisted(() => ({
  answer: undefined as ((request: Request) => Promise<Response>) | undefined,
}));
vi.mock("../api/client", async (importOriginal) => {
  type ClientModule = typeof import("../api/client");
  const original = await importOriginal<ClientModule>();
  return {
    ...original,
    api: original.createApi({
      baseUrl: "http://api.test",
      fetch: (request) => {
        if (served.answer === undefined) throw new Error("no answer set");
        return served.answer(request);
      },
    }),
  };
});
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
useDialogs();
const TARGET: RowsTarget = {
  dataset: "shop",
  metric: "sales",
  label: "Sales",
  range: { start: "2026-11-09", end: "2026-11-15" },
  filters: [{ field: "orders.channel", operator: "is", values: ["Web"] }],
};
const column = (
  name: string,
  role: "key" | "date" | "value" | "other",
  rest: Partial<NonNullable<RowsAnswer["rows"]>["columns"][number]> = {},
) => ({
  name,
  label: name,
  field: `orders.${name}`,
  type: "text",
  role,
  mask: null,
  shown: true,
  link: null,
  ...rest,
});
const ROWS: NonNullable<RowsAnswer["rows"]> = {
  total: 2,
  listed: 2,
  left_out: 0,
  sum: "1200",
  share: null,
  columns: [column("Order", "key"), column("Sales", "value")],
  hidden_columns: [],
  dropped_columns: [],
  unchecked_columns: [],
  records: [
    ["A-1", "800"],
    ["A-2", "400"],
  ],
  result_id: "r1",
  next_cursor: null,
  csv_url: "/api/v1/query-results/r1.csv",
  csv_expires_at: "2026-11-25T12:00:00Z",
  aql: "explore {}",
};
const ANSWER: RowsAnswer = {
  metric: {
    id: "metric:shop.sales",
    name: "sales",
    label: "Sales",
    dataset: "shop",
    format: "#,###0",
  },
  value: "1200",
  parts: [{ name: "sales", label: "Sales", listed: true }],
  part: {
    name: "sales",
    label: "Sales",
    format: "#,###0",
    value: "1200",
    how: "sum",
  },
  status: "adds_up",
  reason: null,
  held_to: null,
  rows: ROWS,
};

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
  served.answer = undefined;
});

/** The panel over a stand-in for the API, and the bodies it was sent. */
async function panel(
  answer: (body: { part?: string }) => RowsAnswer,
  /** What the tab holds, and the address it is at. */
  {
    at = "/",
    seed,
    target = TARGET,
  }: {
    at?: string;
    seed?: (client: QueryClient) => void;
    target?: RowsTarget;
  } = {},
) {
  const sent: { url: string; body: { part?: string } }[] = [];
  served.answer = async (request) => {
    const body = (await request.json()) as { part?: string };
    sent.push({ url: new URL(request.url).pathname, body });
    return Response.json(answer(body));
  };
  const client = new QueryClient();
  client.setQueryData(
    brandQuery.queryKey,
    parseBrand({
      name: "Acme",
      paths: {},
      ...DEFAULT_NUMBER_BRAND,
      ...DEFAULT_LOOK,
    }),
  );
  seed?.(client);
  const router = createRouter({
    routeTree: createRootRoute({
      notFoundComponent: () => null,
      component: () => (
        <RowsPanel target={target} opener={null} close={() => undefined} />
      ),
    }),
    history: createMemoryHistory({ initialEntries: [at] }),
  });
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    await router.load();
  });
  const shown = () => document.querySelector("[data-rows-panel]");
  await vi.waitFor(async () => {
    await act(async () => Promise.resolve());
    expect(shown()?.hasAttribute("data-status")).toBe(true);
  });
  return { sent, text: () => shown()?.textContent ?? "", shown };
}

it("asks for the number's own period and filters, and shows its count and CSV", async () => {
  const { sent, text, shown } = await panel(() => ANSWER);
  expect(sent).toEqual([
    {
      url: "/api/v1/metrics/shop.sales/rows",
      body: {
        filters: TARGET.filters,
        from: "2026-11-09",
        to: "2026-11-15",
        page_size: 100,
      },
    },
  ]);
  expect(text()).toContain("Channel: Web · 2 rows");
  expect(text()).toContain("A-1");
  expect(text()).not.toContain("do not add up");
  expect(shown()?.querySelector("[data-rows-part]")).toBeNull();
  expect(shown()?.querySelector("a[download]")?.getAttribute("href")).toBe(
    ROWS.csv_url,
  );
});

it("names the entity its page is for, never its key, and asks by the key", async () => {
  const parameter = {
    name: "customer",
    dimension: "customers.customer_id",
    value: "C-17",
    choices: { dataset: "shop", label: "customers.name" },
  };
  const filters: RowsTarget["filters"] = [
    { field: "customers.customer_id", operator: "is", values: ["C-17"] },
    ...TARGET.filters,
  ];
  const { sent, text } = await panel(() => ANSWER, {
    at: "/pages/shop/C-17",
    target: { ...TARGET, filters },
    seed: (client) => {
      client.setQueryData(pageQuery("shop/C-17").queryKey, {
        parameter,
      } as Page);
      client.setQueryData(entityQuery(parameter, "C-17").queryKey, {
        entities: [{ key: "C-17", name: "Nordlys" }],
        cut: false,
        masked: false,
        by: [],
      });
    },
  });
  expect(sent[0]?.body).toMatchObject({ filters });
  expect(text()).toContain("Customer: Nordlys · Channel: Web");
  expect(text()).not.toContain("C-17");
});

it("says so above the rows when they do not come to the number", async () => {
  const { text } = await panel(() => ({
    ...ANSWER,
    status: "differs",
    rows: { ...ROWS, sum: "1600" },
    reason: {
      code: "rows_repeat",
      message: "A row is counted once for each of its matches.",
      suggestion: null,
      tag: null,
    },
  }));
  expect(text()).toContain("These rows do not add up to the number.");
  expect(text()).toContain("The rows come to 1,600, the number is 1,200.");
});

it("compares no two figures that are the same", async () => {
  // Rows that add nothing are listed beside a sum that is right.
  const { text } = await panel(() => ({
    ...ANSWER,
    status: "differs",
    rows: { ...ROWS, sum: ANSWER.part.value },
    reason: {
      code: "rows_repeat",
      message: "Some rows are listed more than once.",
      suggestion: null,
      tag: null,
    },
  }));
  expect(text()).toContain("Some rows are listed more than once.");
  expect(text()).not.toContain("The rows come to");
  expect(text()).not.toContain("do not add up");
});

it("says how many rows of how many it shows, and what became of the others", async () => {
  const some = { ...ANSWER, rows: { ...ROWS, total: 1242, left_out: 1240 } };
  const sum = await panel(() => some);
  expect(sum.text()).toContain(
    "2 of 1,242 rows · 1,240 add nothing and are left out",
  );
  act(() => root?.unmount());
  const average = await panel(() => ({
    ...some,
    status: "summary",
    part: { ...some.part, how: "average" as const },
    rows: { ...some.rows, total: 3, left_out: 1 },
  }));
  expect(average.text()).toContain(
    "2 of 3 rows · 1 has no value and is left out",
  );
  act(() => root?.unmount());
  const none = await panel(() => ({
    ...some,
    rows: { ...some.rows, records: [], total: 1240, listed: 0 },
  }));
  expect(none.text()).toContain("No rows: 1,240 add nothing and are left out.");
});

it("says how much of a sum the largest rows cover, and nothing for a distinct count", async () => {
  const capped = {
    ...ANSWER,
    status: "capped" as const,
    rows: { ...ROWS, total: 80000, listed: 50000, share: 0.912 },
  };
  const sum = await panel(() => capped);
  expect(sum.text()).toContain(
    "These are the 50,000 largest of 80,000 rows, 91.2% of the number.",
  );
  act(() => root?.unmount());
  const distinct = await panel(() => ({
    ...capped,
    part: { ...capped.part, how: "distinct" as const },
    rows: { ...capped.rows, share: null },
  }));
  expect(distinct.text()).toContain("of 80,000 rows.");
  expect(distinct.text()).not.toContain("%");
});

it("shows no rows and no CSV where the reader may not see them, with what opens them", async () => {
  const { text, shown } = await panel(() => ({
    ...ANSWER,
    status: "none",
    rows: null,
    reason: {
      code: "masked_value",
      message: "This number is worked out from values you may not see.",
      suggestion: "Ask for a role that may see pii.",
      tag: { name: "pii", description: "Points to a person." },
    },
  }));
  expect(shown()?.querySelector("[data-rows-none]")).not.toBeNull();
  expect(text()).toContain("Ask for a role that may see pii.");
  expect(text()).toContain("Points to a person.");
  expect(shown()?.querySelector("a[download], table")).toBeNull();
});

it("shows the one part a metric is worked out from, with the value its rows come to", async () => {
  const label = "Average of Discount";
  const worked = {
    ...ANSWER,
    value: "0.85",
    metric: { ...ANSWER.metric, name: "kept", format: "0.00" },
    parts: [{ name: "discount", label, listed: true }],
    part: {
      ...ANSWER.part,
      name: "discount",
      label,
      format: "0.00",
      value: "0.15",
      how: "average" as const,
    },
    status: "summary" as const,
  };
  const average = await panel(() => worked);
  expect(average.text()).toContain("0.85");
  expect(average.text()).toContain(`${label}0.15 · 2 rows`);
  expect(average.text()).toContain(`${label} is the average of these rows.`);
  expect(average.text()).not.toContain("The number");
  expect(average.shown()?.querySelector("[role=tablist], select")).toBeNull();
  act(() => root?.unmount());
  const differs = await panel(() => ({
    ...worked,
    status: "differs",
    reason: {
      code: "does_not_add_up",
      message: "Why.",
      suggestion: null,
      tag: null,
    },
  }));
  expect(differs.text()).toContain(`These rows do not add up to ${label}.`);
  expect(differs.text()).toContain(`${label} is 0.15.`);
});

it("lists one part of a ratio at a time", async () => {
  const parts = ["Sales", "Orders"].map((label) => ({
    name: label.toLowerCase(),
    label,
    listed: true,
  }));
  const { sent, shown, text } = await panel((body) => ({
    ...ANSWER,
    parts,
    part: {
      ...ANSWER.part,
      name: body.part ?? "sales",
      value: body.part === "orders" ? "2" : "1200",
      how: body.part === "orders" ? "count" : "sum",
    },
    rows: {
      ...ROWS,
      columns: ROWS.columns.map((each) => ({
        ...each,
        // Each row of a count adds 1, so the API does not show that column.
        shown: each.role === "key" || body.part !== "orders",
      })),
      result_id: body.part ?? "sales",
    },
  }));
  const orders = [...(shown()?.querySelectorAll("[role=tab]") ?? [])].find(
    (tab) => tab.textContent === "Orders",
  );
  if (!(orders instanceof HTMLElement)) throw new Error("No part switch");
  act(() => {
    orders.click();
  });
  await vi.waitFor(async () => {
    await act(async () => Promise.resolve());
    expect(text()).toContain("2 · 2 rows");
  });
  expect(sent.at(-1)?.body.part).toBe("orders");
  expect(
    [...(shown()?.querySelectorAll("thead th") ?? [])].map(
      (th) => th.textContent,
    ),
  ).toEqual(["Order"]);
});

it("shows the chosen columns, and links a name to its page by the key beside it", async () => {
  const page = { page: "products/[product]", key: "product_id" };
  const { shown, text } = await panel(() => ({
    ...ANSWER,
    rows: {
      ...ROWS,
      columns: [
        column("Product", "other", { link: page }),
        column("Sales", "value"),
        column("Order", "key", { shown: false }),
        column("product_id", "other", { shown: false }),
      ],
      records: [
        ["Wool hat", "800", "A-1", "p1"],
        [null, "400", "A-2", "p2"],
        [null, "0", "A-3", null],
      ],
    },
  }));
  const links = [...(shown()?.querySelectorAll("tbody a") ?? [])];
  expect(
    links.map((link) => [link.textContent, link.getAttribute("href")]),
  ).toEqual([
    ["Wool hat", "/pages/products/p1"],
    // A product without a name is known by its key.
    ["p2", "/pages/products/p2"],
  ]);
  expect(text()).not.toContain("A-1");
  expect(text()).toContain("2 of 4 columns, all in the CSV");
});

it("writes a number as its field's format says, and without one as it is", async () => {
  const number = (name: string, format: string | null) =>
    column(name, "other", { type: "number", format });
  const { shown } = await panel(() => ({
    ...ANSWER,
    rows: {
      ...ROWS,
      columns: [
        number("Quantity", "#,##0"),
        number("Price", "[$€]#,##0.00"),
        number("Weight", null),
        column("Code", "other"),
      ],
      records: [
        ["40.0000", "12.5000", "40.0000", "40.0000"],
        ["1200.0000", "1200.0000", "12.5000", "7"],
        [null, null, "2026", "7.50"],
        ["0.0000", "-3.0000", "0.0000", "7"],
      ],
    },
  }));
  const rows = [...(shown()?.querySelectorAll("tbody tr") ?? [])].map((row) =>
    [...row.querySelectorAll("th, td")].map((cell) => cell.textContent),
  );
  expect(rows).toEqual([
    ["40", "€12.50", "40", "40.0000"],
    ["1,200", "€1,200.00", "12.5", "7"],
    ["", "", "2026", "7.50"],
    ["0", "-€3.00", "0", "7"],
  ]);
});

it("names the columns that would lose rows, and those that may have", async () => {
  const { text } = await panel(() => ({
    ...ANSWER,
    rows: {
      ...ROWS,
      dropped_columns: ["City"],
      unchecked_columns: ["Store"],
    },
  }));
  expect(text()).toContain("City left out: some rows have none");
  expect(text()).toContain("rows without Store may be missing");
});
