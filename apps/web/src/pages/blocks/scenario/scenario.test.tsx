import { scenarioModel, type Value } from "@metrics-book/charts/scenario";
import type { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { ApiError } from "../../../api/client";
import { meQuery } from "../../../shell/theme";
import { pageQuery } from "../../data";
import { pageFilters } from "../../filters";
import { close, openAt, PAGE, SHELL, TODAY, seedRead } from "../../test-open";
import { scenarioDataQuery, scenarioDrawing, type ScenarioData } from "./data";
import { scenarioEdits } from "./index";

vi.mock("./chart", () => ({
  ScenarioChart: ({ scenarios }: { scenarios: { name: string }[] }) => (
    <div data-chart={scenarios.map((line) => line.name).join("|")} />
  ),
}));
afterEach(close);

const FILTERS = pageFilters(
  SHELL.filters,
  {},
  { today: TODAY, weekStarts: "monday" },
);
const INPUTS = {
  series: {
    by: "shop.day",
    dataset: "shop",
    metrics: [{ metric: "sales", dataset: "shop" }],
  },
  inputs: [
    {
      name: "share",
      label: "Share kept",
      format: "0%",
      default: 0.5,
      min: 0,
      max: 1,
      step: 0.05,
    },
    {
      name: "fee",
      label: "Fee",
      format: "currency",
      default: { metric: { metric: "fee", dataset: "shop" } },
    },
  ],
  scenarios: [
    { name: "low", label: "Low", inputs: { share: 0.25 } },
    { name: "base", label: "Base" },
  ],
  rows: { kept: "sales * share" },
  outputs: [
    { name: "kept_sales", label: "Kept sales", formula: "sum(kept)" },
    { name: "cost", label: "Cost", format: "0", formula: "kept_sales / fee" },
  ],
  chart: { lines: ["sales"], scenario_line: "kept" },
};
const data = (overCap = false, rowCap = 5000): ScenarioData => ({
  model: scenarioModel(INPUTS),
  rows: [100, 300].map((sales, index) => ({
    by: `2026-11-0${String(index + 1)}`,
    values: new Map<string, Value>([["sales", sales]]),
  })),
  defaults: new Map<string, Value>([["fee", 0]]),
  rowCap,
  overCap,
});

const show = (
  search = "",
  answer = data(),
  more: (client: QueryClient) => void = () => undefined,
) =>
  openAt(`/pages/sales/overview${search}`, (client) => {
    client.setQueryData(pageQuery(PAGE.path).queryKey, {
      ...PAGE,
      sections: [{ blocks: [{ scenario: INPUTS }] }],
    });
    const part = seedRead(client)("0.0", "scenario");
    client.setQueryData(
      scenarioDataQuery(
        { inputs: INPUTS, filters: FILTERS, parameter: null },
        part,
        false,
      ).queryKey,
      answer,
    );
    more(client);
  });

const cells = (output: string) =>
  [...document.querySelectorAll(`[data-output="${output}"]`)].map(
    (cell) => cell.textContent,
  );

it("shows each scenario's inputs and its modelled outputs, with each formula on demand", async () => {
  await show();
  const block = document.querySelector("[data-scenario]");
  expect(block?.textContent).toContain("Modelled");
  expect(
    [...document.querySelectorAll(".mb-scenario-card legend")].map(
      (legend) => legend.textContent,
    ),
  ).toEqual(["Low", "Base"]);
  expect(
    [
      ...document.querySelectorAll<HTMLInputElement>(".mb-scenario-card input"),
    ].map((input) => input.value),
  ).toEqual(["0.25", "0", "0.5", "0"]);
  expect(block?.textContent).toContain("25%");
  expect(cells("kept_sales")).toEqual(["100", "200"]);
  // A fee of zero leaves the cost without an answer, never Infinity.
  expect(cells("cost")).toEqual(["No value", "No value"]);
  expect(document.querySelector(".mb-scenario-formula code")?.textContent).toBe(
    "sum(kept)",
  );
  expect(
    document.querySelector("[data-chart]")?.getAttribute("data-chart"),
  ).toBe("Low: kept|Base: kept");
});

it("keeps a reader's edit in the address under the block's key and works it out again", async () => {
  const { router } = await show("?scenario.0.0.base.share=1");
  expect(cells("kept_sales")).toEqual(["100", "400"]);
  const reset = document.querySelector<HTMLButtonElement>(".mb-scenario-reset");
  expect(reset?.disabled).toBe(false);
  await act(async () => {
    reset?.click();
    await router.invalidate();
  });
  expect(router.state.location.search).not.toHaveProperty(
    "scenario.0.0.base.share",
  );
  expect(cells("kept_sales")).toEqual(["100", "200"]);
});

it("draws nothing over its row cap and says what fits", async () => {
  await show("", data(true));
  expect(document.querySelector("[data-scenario]")?.textContent).toContain(
    "The page range holds more than 5,000 rows by shop.day, the most this block works out. A shorter range or a coarser by fits.",
  );
  expect(cells("kept_sales")).toEqual([]);
});

it("says the public demo works out fewer rows when its cap is the anonymous one", async () => {
  await show("", data(true, 2000));
  expect(document.querySelector("[data-scenario]")?.textContent).toContain(
    "The page range holds more than 2,000 rows by shop.day, the most the public demo works out.",
  );
});

it("says the profile could not load rather than work rows out as a signed-in reader", async () => {
  await show("", data(), (client) => {
    client.removeQueries({ queryKey: meQuery.queryKey });
    client.setQueryDefaults(meQuery.queryKey, { retry: false });
    void client
      .query({
        queryKey: meQuery.queryKey,
        queryFn: () =>
          Promise.reject(
            new ApiError(429, "demo_rate_limited", "The public demo is busy."),
          ),
        retry: false,
      })
      .catch(() => undefined);
  });
  await vi.waitFor(() => {
    expect(document.querySelector("[data-block-unavailable]")).not.toBeNull();
  });
  expect(document.querySelector("[data-scenario]")).toBeNull();
});

/** Types into a field as a reader does, then lets the address settle. */
const typeInto = async (
  router: { invalidate: () => Promise<void> },
  field: HTMLInputElement,
  text: string,
) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )?.set?.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    await router.invalidate();
  });
};
const leave = async (
  router: { invalidate: () => Promise<void> },
  field: HTMLInputElement,
) => {
  await act(async () => {
    field.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    await router.invalidate();
  });
};

it("keeps a cleared or half-typed field as typed and writes the address only with a number", async () => {
  const { router } = await show("?scenario.0.0.base.share=1");
  const field = document.querySelectorAll<HTMLInputElement>(
    ".mb-scenario-card input",
  )[2];
  if (field === undefined) throw new Error("no share field");
  await typeInto(router, field, "");
  // Cleared, the field stays empty and the edit stays until the reader leaves.
  expect(field.value).toBe("");
  expect(router.state.location.search).toHaveProperty(
    "scenario.0.0.base.share",
  );
  expect(cells("kept_sales")).toEqual(["100", "400"]);
  await typeInto(router, field, "0.75");
  expect(cells("kept_sales")).toEqual(["100", "300"]);
  await typeInto(router, field, "");
  await leave(router, field);
  // Leaving an empty field drops the edit, so the default comes back.
  expect(router.state.location.search).not.toHaveProperty(
    "scenario.0.0.base.share",
  );
  expect(cells("kept_sales")).toEqual(["100", "200"]);
  expect(field.value).toBe("0.5");
  await typeInto(router, field, "3");
  // Out of bounds while typing writes nothing; leaving keeps the nearest allowed.
  expect(cells("kept_sales")).toEqual(["100", "200"]);
  await leave(router, field);
  expect(cells("kept_sales")).toEqual(["100", "400"]);
});

it("brings a link's values within each input's min, max and step", async () => {
  await show("?scenario.0.0.base.share=9&scenario.0.0.low.share=0.33");
  expect(cells("kept_sales")).toEqual(["140", "400"]);
});

it("reads only numeric edits of its own block from the address", () => {
  expect(
    scenarioEdits(
      {
        "scenario.0.0.low.share": "0.3",
        "scenario.0.0.base.fee": 12,
        "scenario.0.0.base.share": "lots",
        "scenario.0.0.base.unknown": "4",
        "scenario.0.1.low.share": "0.9",
        "scenario.0.0.low": "1",
        "scenario.0.0.calm.share": "-2",
        "scenario.0.0.rough.share": "0.33",
        period: "last_month",
      },
      "scenario.0.0.",
      scenarioModel(INPUTS).inputs,
    ),
  ).toEqual(
    new Map([
      ["low", { share: 0.3 }],
      ["base", { fee: 12 }],
      ["calm", { share: 0 }],
      ["rough", { share: 0.35 }],
    ]),
  );
});

it("gives a script the series and each scenario worked out at the defaults", () => {
  const drawing = scenarioDrawing(data());
  expect(drawing.rows).toEqual([
    { by: "2026-11-01", sales: 100 },
    { by: "2026-11-02", sales: 300 },
  ]);
  expect(drawing.scenarios.map((each) => each.outputs)).toEqual([
    { kept_sales: 100, cost: null },
    { kept_sales: 200, cost: null },
  ]);
  expect(structuredClone(drawing)).toEqual(drawing);
});
