import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { pageQuery, type Page } from "./data";
import { close, openAt, PAGE } from "./test-open";

type Asked = {
  path: string;
  body: { filters?: Record<string, unknown>; blocks?: string[] };
};
const served = vi.hoisted(() => ({ asked: [] as Asked[] }));
vi.mock("../api/client", async (importOriginal) => {
  type ClientModule = typeof import("../api/client");
  const original = await importOriginal<ClientModule>();
  return {
    ...original,
    api: original.createApi({
      baseUrl: "http://api.test",
      fetch: async (request) => {
        const path = new URL(request.url).pathname;
        if (path === "/api/v1/me/recents")
          return new Response(null, { status: 204 });
        const body = (await request.json()) as Asked["body"];
        served.asked.push({ path, body });
        return new Response(answerTo(body), {
          headers: { "content-type": "application/x-ndjson" },
        });
      },
    }),
  };
});
vi.mock("../charts/line", () => ({
  LineView: (props: {
    categories: string[];
    dateGrain?: string;
    onSelect?: (category: string) => void;
  }) => (
    <div
      data-line
      onClick={() => props.onSelect?.(props.categories[0] ?? "")}
      data-grain={props.dateGrain}
      data-points={props.categories.join("|")}
    />
  ),
}));

const KEY = "trend.net_sales.grain";
const MONTHS = ["2026-10-01", "2026-11-01"];
const POINTS: Record<string, string[]> = {
  week: ["2026-11-16", "2026-11-23"],
  quarter: ["2026-07-01", "2026-10-01"],
};
/** A read of the page at the step its filters name, else at the author's month, as the api answers one it does not offer. */
function answerTo({ filters }: Asked["body"]) {
  const points = POINTS[String(filters?.[KEY])] ?? MONTHS;
  const answer = {
    columns: [],
    result: {
      fields: ["bucket", "value"],
      records: points.map((date) => [date, 1]),
    },
    result_id: "result",
    next_cursor: null,
    has_more: false,
    total_rows: points.length,
  };
  return [
    { block: "0.0", part: "trend:0:current", answer },
    { block: "0.0", part: "trend:0:comparison", answer },
    { done: true, queries: 1 },
  ]
    .map((line) => `${JSON.stringify(line)}\n`)
    .join("");
}

afterEach(() => {
  close();
  served.asked.length = 0;
});

const SALES = { dataset: "shop", metric: "net_sales" };
const open = async (
  search = "",
  trend: Record<string, unknown> = {},
  page: Partial<Page> = {},
) => {
  const opened = await openAt(`/pages/sales/overview${search}`, (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      metric_descriptors: {
        viewer: "person:viewer",
        items: {
          "shop.net_sales": {
            label: "Net sales",
            format: "#,##0",
            tags: [],
            values: { date: "orders.ordered_at" },
          },
        },
      },
      sections: [
        {
          blocks: [
            {
              trend: {
                metrics: [SALES],
                grain: "month",
                window: 13,
                annotations: false,
                ...trend,
              },
            },
          ],
        },
      ],
      ...page,
    });
    for (const name of ["read", "trend"])
      client.setQueryDefaults(["pages", name], { enabled: true });
    client.setQueryDefaults(["rows"], { enabled: true });
  });
  await settle();
  return opened;
};
const settle = () =>
  act(async () => {
    for (let turn = 0; turn < 8; turn += 1)
      await new Promise((resolve) => setTimeout(resolve, 0));
  });
const select = () =>
  document.querySelector<HTMLSelectElement>("[aria-label='Show by']");
const offered = () =>
  [...(select()?.options ?? [])].map((option) => option.textContent);
const line = () => document.querySelector<HTMLElement>("[data-line]")?.dataset;
const choose = async (step: string) => {
  const menu = select();
  if (menu === null) throw new Error("no steps offered");
  act(() => {
    menu.value = step;
    menu.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle();
};

it("opens on the author's step and asks nothing for the others", async () => {
  await open();
  expect(select()?.value).toBe("month");
  expect(offered()).toEqual(["Week", "Month", "Quarter"]);
  expect(line()).toMatchObject({
    grain: "month",
    points: "2026-10-01|2026-11-01",
  });
  expect(served.asked).toHaveLength(1);
  expect(served.asked[0]?.body.filters).toBeUndefined();
});

it("reads a chosen step for its own chart alone, and puts it in the address", async () => {
  const { router } = await open();
  await choose("week");
  expect(served.asked.slice(1)).toEqual([
    {
      path: "/api/v1/pages/sales%2Foverview/read",
      body: expect.objectContaining({
        filters: { [KEY]: "week" },
        blocks: ["0.0"],
      }) as unknown,
    },
  ]);
  expect(line()).toMatchObject({
    grain: "week",
    points: "2026-11-16|2026-11-23",
  });
  expect(router.state.location.search).toMatchObject({ [KEY]: "week" });

  // Back to the author's step: kept, so nothing is read, and the address is
  // the page's own again.
  await choose("month");
  expect(served.asked).toHaveLength(2);
  expect(line()).toMatchObject({ grain: "month" });
  expect(router.state.location.search).not.toHaveProperty(KEY);
});

it("reads a shared address at its step at once", async () => {
  await open(`?${KEY}=quarter`);
  expect(served.asked).toHaveLength(1);
  expect(served.asked[0]?.body).toMatchObject({
    filters: { [KEY]: "quarter" },
  });
  expect(served.asked[0]?.body).not.toHaveProperty("blocks");
  expect(select()?.value).toBe("quarter");
  expect(line()).toMatchObject({ grain: "quarter" });
});

it("draws the author's step for one the chart does not offer", async () => {
  await open(`?${KEY}=day`);
  expect(select()?.value).toBe("month");
  expect(line()).toMatchObject({ grain: "month" });
  expect(served.asked).toHaveLength(1);
});

it.each([
  ["the author turned it off", { grain_switch: false }],
  ["the project's script draws it", { draw: "own_chart" }],
])("offers no step where %s", async (_why, trend) => {
  await open("", trend);
  expect(select()).toBeNull();
});

it("chooses the metric in a menu where its buttons do not fit on one row", async () => {
  const metrics = [SALES, { dataset: "shop", metric: "plan" }];
  const menu = () =>
    [...document.querySelectorAll("label")].find((each) =>
      each.textContent.startsWith("Metric"),
    );
  await open("", { metrics });
  expect(document.querySelectorAll("[role=tab]")).toHaveLength(2);
  expect(menu()).toBeUndefined();
  close();
  const wide = vi
    .spyOn(HTMLElement.prototype, "scrollWidth", "get")
    .mockReturnValue(900);
  try {
    await open("", { metrics });
    expect(document.querySelector("[role=tab]")).toBeNull();
    expect(menu()?.querySelectorAll("option")).toHaveLength(2);
  } finally {
    wide.mockRestore();
  }
});

it("lists the rows of the step it shows, cut to the days the chart reads", async () => {
  // jsdom opens no dialog.
  HTMLDialogElement.prototype.showModal = vi.fn();
  HTMLDialogElement.prototype.close = vi.fn();
  await open();
  await choose("quarter");
  act(() => {
    document.querySelector<HTMLElement>("[data-line]")?.click();
  });
  await settle();
  await vi.waitFor(() => {
    expect(served.asked.at(-1)?.path).toContain("/rows");
  });
  expect(served.asked.at(-1)?.body).toMatchObject({
    from: "2026-07-01",
    to: "2026-09-30",
  });
});
