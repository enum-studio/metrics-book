import { scenarioModel, type Value } from "@metrics-book/charts/scenario";
import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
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
    { name: "share", label: "Share kept", format: "0%", default: 0.5 },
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
const data = (overCap = false): ScenarioData => ({
  model: scenarioModel(INPUTS),
  rows: [100, 300].map((sales, index) => ({
    by: `2026-11-0${String(index + 1)}`,
    values: new Map<string, Value>([["sales", sales]]),
  })),
  defaults: new Map<string, Value>([["fee", 0]]),
  totalRows: overCap ? 9000 : 2,
  overCap,
});

const show = (search = "", answer = data()) =>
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
      ).queryKey,
      answer,
    );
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
    "The page range holds 9000 rows by shop.day, more than this block's 5000. A shorter range or a coarser by fits.",
  );
  expect(cells("kept_sales")).toEqual([]);
});

it("reads only numeric edits of its own block from the address", () => {
  expect(
    scenarioEdits(
      {
        "scenario.0.0.low.share": "0.3",
        "scenario.0.0.base.fee": 12,
        "scenario.0.0.base.share": "lots",
        "scenario.0.1.low.share": "0.9",
        "scenario.0.0.low": "1",
        period: "last_month",
      },
      "scenario.0.0.",
    ),
  ).toEqual(
    new Map([
      ["low", { share: 0.3 }],
      ["base", { fee: 12 }],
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
