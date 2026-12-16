import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { ChartOption } from "./echarts";
import { publishHover, useHoveredPoint } from "./hover-sync";
import { LineView } from "./line";
import type { ToDate } from "./to-date";

const chart = vi.hoisted(() => ({
  setOption: vi.fn<(option: ChartOption) => void>(),
  resize: vi.fn(),
  getWidth: () => 0,
  getHeight: () => 0,
  dispose: vi.fn(),
  on: vi.fn<(name: string, handler: (event: unknown) => void) => void>(),
  dispatchAction: vi.fn<(action: Record<string, unknown>) => void>(),
  getOption: vi.fn<() => unknown>(() => ({ dataZoom: [] })),
}));
vi.mock("./echarts", () => ({
  echarts: {
    init: () => chart,
    // Every letter 7 wide, so a legend's rows can be counted by hand.
    format: {
      getTextRect: (text: string, font: string) => ({
        width: font === "12px theme-font" ? text.length * 7 : Number.NaN,
      }),
    },
  },
}));
// One theme object, as useChartTheme memoises it: a new one redraws the chart.
const theme = vi.hoisted(() => ({
  roles: {
    current: "current-role",
    previous: "previous-role",
    plan: "plan-role",
    ink: "ink-role",
  },
  lines: { current: 2, previous: 1 },
  font: "theme-font",
  echarts: {},
}));
vi.mock("./theme", () => ({ useChartTheme: () => theme }));

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function renderedAxis(format: string, dateGrain?: "day" | "week" | "month") {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      disconnect = vi.fn();
    },
  );
  act(() => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <LineView
        categories={["2026-09-07"]}
        dateGrain={dateGrain}
        lines={[{ name: "Sales", values: [14000] }]}
        markers={[{ category: "2026-09-07", text: "Campaign" }]}
        format={format}
        brand={{ locale: "en-US", currency: "GBP" }}
        label="Sales trend"
      />,
    );
  });
  const option = chart.setOption.mock.calls[0]?.[0];
  const axis = option?.yAxis;
  if (
    Array.isArray(axis) ||
    axis === undefined ||
    axis.type !== "value" ||
    typeof axis.axisLabel?.formatter !== "function"
  )
    throw new Error("No numeric axis formatter");
  return { format: axis.axisLabel.formatter, option };
}

it.each([
  ["[$€]#,##0.00", "€14K"],
  ["[$$]#,##0.00", "$14K"],
])(
  "compacts %s axis ticks without cents, keeping the metric currency",
  (format, expected) => {
    const { format: tick, option } = renderedAxis(format);
    expect(tick(14000, 0, undefined)).toBe(expected);
    expect(option?.series).toMatchObject([
      {
        markPoint: {
          data: [{ name: "Campaign", coord: ["2026-09-07", 14000] }],
        },
      },
    ]);
  },
);

it.each([
  ["0.0%", 0.012, 0.014, "1.2%", "1.4%"],
  ["0.00", 0.0012, 0.0014, "0.0012", "0.0014"],
] as const)(
  "keeps distinct fractional ticks for %s",
  (format, first, second, firstLabel, secondLabel) => {
    const { format: tick } = renderedAxis(format);
    expect(tick(first, 0, undefined)).toBe(firstLabel);
    expect(tick(second, 1, undefined)).toBe(secondLabel);
  },
);

it.each([
  [
    "#,##0",
    [1000, 1500, 2000, 2500, 3000, 3500],
    ["1K", "1.5K", "2K", "2.5K", "3K", "3.5K"],
  ],
  ["[$€]#,##0.00", [12_250, 12_500, 12_750], ["€12.25K", "€12.5K", "€12.75K"]],
  ["#,##0", [1_000_500, 1_001_000], ["1.0005M", "1.001M"]],
  // Below zero, the sign and the same precision as above it.
  [
    "#,##0",
    [-3500, -3000, -2500, 0, 2500],
    ["-3.5K", "-3K", "-2.5K", "0", "2.5K"],
  ],
  // A percentage axis steps in half points.
  [
    "0.0%",
    [-0.05, -0.025, 0, 0.025, 0.05, 0.075],
    ["-5%", "-2.5%", "0%", "2.5%", "5%", "7.5%"],
  ],
  // Ticks below one keep their fraction, never rounding to 0 or 1.
  [
    "0.00",
    [0.05, 0.1, 0.15, 0.2, 0.25],
    ["0.05", "0.1", "0.15", "0.2", "0.25"],
  ],
  ["#,##0.00", [0.2, 0.4, 0.6, 0.8, 1], ["0.2", "0.4", "0.6", "0.8", "1"]],
] as const)(
  "gives each compact %s tick its own label, as precise as the tick is",
  (format, ticks, labels) => {
    const { format: tick } = renderedAxis(format);
    expect(ticks.map((value, index) => tick(value, index, undefined))).toEqual(
      labels,
    );
  },
);

it.each([
  ["day", "29 Dec 2025"],
  ["week", "29 Dec 2025"],
  ["month", "Dec 2025"],
] as const)(
  "formats date axis ticks at %s grain without changing annotation categories",
  (grain, expected) => {
    const { option } = renderedAxis("#,##0", grain);
    const axis = option?.xAxis;
    if (
      !axis ||
      Array.isArray(axis) ||
      axis.type !== "category" ||
      typeof axis.axisLabel?.formatter !== "function"
    )
      throw new Error("No calendar axis formatter");
    expect(axis.axisLabel.formatter("2025-12-29", 0, undefined)).toBe(expected);
    expect(axis.data).toEqual(["2026-09-07"]);
  },
);

const WEEKS = [
  "2026-11-02",
  "2026-11-09",
  "2026-11-16",
  "2026-11-23",
  "2026-11-30",
];
const SCOPE = {
  grain: "week" as const,
  range: { start: "2026-11-01", end: "2026-11-30" },
};

function renderTrend(markers: { category: string; text: string }[] = []) {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      disconnect = vi.fn();
    },
  );
  act(() => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <LineView
        categories={WEEKS}
        dateGrain="week"
        lines={[
          { name: "Net sales", values: [1200, 1300, 1100, 900, 1000] },
          {
            name: "Comparison period",
            previous: true,
            values: [1000, 1000, 1000, 1000, 1000],
          },
        ]}
        markers={markers}
        format="[$€]#,##0"
        brand={{ locale: "en-GB", currency: "EUR" }}
        label="Net sales trend"
        comparisonLabel="Last year"
        better="higher"
        scope={SCOPE}
        zoom
      />,
    );
  });
  const option = chart.setOption.mock.calls[0]?.[0];
  if (option === undefined) throw new Error("No chart option");
  const handler = (name: string) => {
    const found = chart.on.mock.calls.find(([event]) => event === name)?.[1];
    if (found === undefined) throw new Error(`No ${name} handler`);
    return found;
  };
  return { option, handler };
}

it("shows a point's value, last year and the change with its verdict in the trend's tooltip", () => {
  const { option } = renderTrend();
  const tooltip = option.tooltip;
  if (
    tooltip === undefined ||
    Array.isArray(tooltip) ||
    typeof tooltip.formatter !== "function"
  )
    throw new Error("No tooltip formatter");
  const text = tooltip.formatter(
    [{ dataIndex: 1 }] as Parameters<typeof tooltip.formatter>[0],
    "",
    () => undefined,
  );
  expect(text).toBe(
    "9 Nov 2026\nNet sales: €1,300\nLast year: €1,000\nChange: +30.0%, better",
  );
});

it("lists the notes of the hovered point in the tooltip, as plain text", () => {
  const { option } = renderTrend([
    { category: WEEKS[1] ?? "", text: "Price {b|change} (market: AE)" },
  ]);
  const tooltip = option.tooltip;
  if (
    tooltip === undefined ||
    Array.isArray(tooltip) ||
    typeof tooltip.formatter !== "function"
  )
    throw new Error("No tooltip formatter");
  const { formatter } = tooltip;
  const at = (dataIndex: number) =>
    formatter(
      [{ dataIndex }] as Parameters<typeof formatter>[0],
      "",
      () => undefined,
    );
  expect(at(1)).toBe(
    "9 Nov 2026\nNet sales: €1,300\nLast year: €1,000\nChange: +30.0%, better\nNote: Price b|change (market: AE)",
  );
  expect(at(0)).not.toContain("Note:");
});

it("zooms on a mouse drag only and offers Reset zoom while zoomed", () => {
  const { option, handler } = renderTrend();
  // Nothing of the zoom is drawn or armed as the chart draws: a touch adds
  // nothing either, and a mouse arriving adds the toolbox once and arms it.
  expect(option.toolbox).toBeUndefined();
  expect(chart.dispatchAction).not.toHaveBeenCalled();
  const element = document.querySelector("[data-line-chart]");
  if (element === null) throw new Error("No chart element");
  for (const type of ["pointerenter", "pointerdown"])
    element.dispatchEvent(
      Object.assign(new Event(type), { pointerType: "touch" }),
    );
  expect(chart.setOption).toHaveBeenCalledTimes(1);
  expect(chart.dispatchAction).not.toHaveBeenCalled();
  for (let visit = 0; visit < 2; visit++)
    element.dispatchEvent(
      Object.assign(new Event("pointerenter"), { pointerType: "mouse" }),
    );
  expect(chart.setOption).toHaveBeenCalledTimes(2);
  const added = chart.setOption.mock.calls[1]?.[0];
  expect(Object.keys(added ?? {})).toEqual(["toolbox"]);
  expect(added?.toolbox).toMatchObject({
    show: true,
    itemSize: 0,
    feature: { dataZoom: { yAxisIndex: "none" } },
  });
  expect(chart.dispatchAction).toHaveBeenCalledWith({
    type: "takeGlobalCursor",
    key: "dataZoomSelect",
    dataZoomSelectActive: true,
  });
  chart.dispatchAction.mockClear();
  element.dispatchEvent(
    Object.assign(new Event("pointerdown"), { pointerType: "touch" }),
  );
  expect(chart.dispatchAction).toHaveBeenCalledWith(
    expect.objectContaining({ dataZoomSelectActive: false }),
  );
  expect(document.querySelector("[data-zoom-reset]")).toBeNull();
  // A drag, as ECharts' toolbox sends it: the window's first and last point.
  act(() => {
    handler("datazoom")({
      type: "datazoom",
      batch: [{ dataZoomId: "toolbox", startValue: 1, endValue: 3 }],
    });
  });
  const reset = document.querySelector("[data-zoom-reset]");
  if (!(reset instanceof HTMLButtonElement)) throw new Error("No Reset zoom");
  expect(reset.textContent).toBe("Reset zoom");
  act(() => {
    reset.click();
  });
  expect(chart.dispatchAction).toHaveBeenCalledWith({
    type: "dataZoom",
    start: 0,
    end: 100,
  });
  act(() => {
    handler("datazoom")({ type: "datazoom", start: 0, end: 100 });
  });
  expect(document.querySelector("[data-zoom-reset]")).toBeNull();
  // A drag over every point is no zoom.
  act(() => {
    handler("datazoom")({
      type: "datazoom",
      batch: [{ startValue: 0, endValue: WEEKS.length - 1 }],
    });
  });
  expect(document.querySelector("[data-zoom-reset]")).toBeNull();
});

it("publishes the hovered point with the trend's grain and range, and clears it on leave", () => {
  const seen: (string | null)[] = [];
  function Reader() {
    seen.push(useHoveredPoint()?.date ?? null);
    return null;
  }
  const reader = createRoot(document.createElement("div"));
  act(() => {
    reader.render(<Reader />);
  });
  const { handler } = renderTrend();
  act(() => {
    handler("updateAxisPointer")({ axesInfo: [{ axisDim: "x", value: 3 }] });
  });
  expect(seen.at(-1)).toBe("2026-11-23");
  act(() => {
    handler("globalout")({});
  });
  expect(seen.at(-1)).toBeNull();
  act(() => {
    reader.unmount();
  });
  publishHover(null);
});

it("draws a chart of few points without zoom", () => {
  renderedAxis("#,##0");
  expect(chart.setOption.mock.calls[0]?.[0].toolbox).toBeUndefined();
  expect(document.querySelector("[data-zoom-reset]")).toBeNull();
});

it("draws a plan line dashed in the plan role and adds the variance to the tooltip", () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      disconnect = vi.fn();
    },
  );
  act(() => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <LineView
        categories={["Jan", "Feb"]}
        lines={[
          { name: "Actual", values: [1000, null] },
          { name: "Plan", values: [900, 900], plan: true },
        ]}
        format="#,##0"
        brand={{ locale: "en-US", currency: "GBP" }}
        label="Actual and plan"
        toDate={{ category: "Feb", words: "to date" }}
      />,
    );
  });
  const option = chart.setOption.mock.calls[0]?.[0];
  const series = option?.series;
  if (!Array.isArray(series)) throw new Error("No series");
  expect(
    series.map((each) => (each as { lineStyle: unknown }).lineStyle),
  ).toEqual([
    { width: 2, type: "solid", color: "current-role" },
    { width: 2, type: "dashed", color: "plan-role" },
  ]);
  const tooltip = option?.tooltip;
  if (Array.isArray(tooltip) || typeof tooltip?.formatter !== "function")
    throw new Error("No tooltip formatter");
  const text = (index: number) =>
    (tooltip.formatter as (raw: unknown) => string)([{ dataIndex: index }]);
  expect(text(0)).toBe("Jan\nActual: 1,000\nPlan: 900\nVariance: 100");
  // No actual in Feb, so there is no variance to show.
  expect(text(1)).toBe("Feb\nActual to date: No value\nPlan: 900");
});

it("names a chart's series in a legend, and a single line needs none", () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      disconnect = vi.fn();
    },
  );
  const render = (lines: { name: string; values: number[]; plan?: true }[]) => {
    act(() => {
      root = createRoot(
        document.body.appendChild(document.createElement("div")),
      );
      root.render(
        <LineView
          categories={["Jan", "Feb"]}
          lines={lines}
          format="#,##0"
          brand={{ locale: "en-US", currency: "GBP" }}
          label="Lines"
        />,
      );
    });
    return chart.setOption.mock.calls.at(-1)?.[0];
  };
  const both = render([
    { name: "Actual", values: [1, 2] },
    { name: "Plan", values: [1, 2], plan: true },
  ]);
  expect(both?.legend).toMatchObject({
    data: [{ name: "Actual" }, { name: "Plan" }],
  });
  expect(render([{ name: "Actual", values: [1, 2] }])?.legend).toBeUndefined();
});

it("starts the plot under every row of a legend that wraps, also after a resize", () => {
  let resized: () => void = () => undefined;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resized = callback;
      }
      observe = vi.fn();
      disconnect = vi.fn();
    },
  );
  let width = 280;
  const wide = vi
    .spyOn(HTMLElement.prototype, "clientWidth", "get")
    .mockImplementation(() => width);
  act(() => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <LineView
        categories={["Jan", "Feb"]}
        // 239 and 92 wide with their swatches, 20 apart: 351 in one row.
        lines={[
          { name: "Total net sales excluding VAT!", values: [1, 2] },
          { name: "Last year", values: [1, 2], previous: true },
        ]}
        format="#,##0"
        brand={{ locale: "en-US", currency: "GBP" }}
        label="Lines"
      />,
    );
  });
  const last = () => chart.setOption.mock.calls.at(-1)?.[0].grid;
  expect(last()).toMatchObject({ top: 72 });
  width = 369;
  act(resized);
  expect(last()).toEqual({ top: 40 });
  width = 368;
  act(resized);
  expect(last()).toEqual({ top: 72 });
  wide.mockRestore();
});

it("dots lone values and starts the axis at zero only where asked", () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      disconnect = vi.fn();
    },
  );
  const render = (asked: boolean) => {
    act(() => {
      root = createRoot(
        document.body.appendChild(document.createElement("div")),
      );
      root.render(
        <LineView
          categories={["Jan", "Feb", "Mar", "Apr"]}
          lines={[
            { name: "Actual", values: [1, 2, null, 3] },
            { name: "Target", values: [null, 5, null, null], plan: true },
          ]}
          format="#,##0"
          brand={{ locale: "en-US", currency: "GBP" }}
          label="Lines"
          dotLonePoints={asked}
          fromZero={asked}
        />,
      );
    });
    return chart.setOption.mock.calls.at(-1)?.[0];
  };
  const asked = render(true);
  expect(asked?.yAxis).toMatchObject({ scale: false });
  expect(asked?.series).toMatchObject([
    { name: "Actual", showSymbol: false },
    { name: "Target", showSymbol: false },
    {
      name: "Actual",
      data: [null, null, null, 3],
      showSymbol: true,
      itemStyle: { color: "current-role" },
    },
    {
      name: "Target",
      data: [null, 5, null, null],
      showSymbol: true,
      itemStyle: { color: "plan-role" },
    },
  ]);
  const usual = render(false);
  expect(usual?.yAxis).toMatchObject({ scale: true });
  expect(usual?.series).toHaveLength(2);
});

function renderSparkline(steppable = true, toDate?: ToDate) {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      disconnect = vi.fn();
    },
  );
  act(() => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <LineView
        sparkline
        steppable={steppable}
        toDate={toDate}
        categories={WEEKS}
        dateGrain="week"
        lines={[{ name: "Net sales", values: [1200, 1300, null, 900, 1000] }]}
        format="[$€]#,##0"
        brand={{ locale: "en-GB", currency: "EUR" }}
        label="Net sales over the period"
      />,
    );
  });
  const option = chart.setOption.mock.calls[0]?.[0];
  const tooltip = option?.tooltip;
  if (
    option === undefined ||
    tooltip === undefined ||
    Array.isArray(tooltip) ||
    typeof tooltip.formatter !== "function"
  )
    throw new Error("No sparkline tooltip");
  const element = document.querySelector<HTMLElement>("[data-line-chart]");
  if (element === null) throw new Error("No chart element");
  return { option, tooltip, formatter: tooltip.formatter, element };
}

it("shows the hovered point's period and formatted value in the sparkline's tooltip", () => {
  const { formatter } = renderSparkline();
  const shown = (dataIndex: number) => {
    const content = formatter(
      [{ dataIndex }] as Parameters<typeof formatter>[0],
      "",
      () => undefined,
    );
    if (!(content instanceof HTMLElement)) throw new Error("Not an element");
    return [...content.children].map((row) => row.textContent);
  };
  expect(shown(1)).toEqual(["9 Nov 2026", "Net sales: €1,300"]);
  expect(shown(3)).toEqual(["23 Nov 2026", "Net sales: €900"]);
});

it("draws the sparkline's tooltip outside the chart, ignoring the pointer, with a dot on the point", () => {
  const { option, tooltip } = renderSparkline();
  expect(tooltip).toMatchObject({
    trigger: "axis",
    renderMode: "html",
    appendToBody: true,
    enterable: false,
    axisPointer: { type: "none" },
  });
  expect(option.series).toMatchObject([
    { showSymbol: false, symbol: "circle", silent: false },
  ]);
});

it("keeps the sparkline's tooltip inside the window", () => {
  const { tooltip, element } = renderSparkline();
  element.getBoundingClientRect = () =>
    ({ left: 0, top: 300, width: 80, height: 32 }) as DOMRect;
  if (typeof tooltip.position !== "function") throw new Error("No position");
  const [left] = tooltip.position(
    [2, 16],
    [],
    document.createElement("div"),
    null,
    { contentSize: [120, 40], viewSize: [80, 32] },
  ) as [number, number];
  expect(left).toBeGreaterThanOrEqual(4);
});

it("labels the sparkline with its range and steps through its points with the arrow keys", () => {
  const { element } = renderSparkline();
  expect(element.getAttribute("aria-label")).toMatch(
    /^Net sales over the period: .+ to .+, from €1,200 to €1,000, low €900, high €1,300$/,
  );
  expect(element.tabIndex).toBe(0);
  const press = (key: string) => {
    act(() => {
      element.dispatchEvent(
        new KeyboardEvent("keydown", { key, bubbles: true }),
      );
    });
  };
  press("ArrowRight");
  press("ArrowRight");
  expect(chart.dispatchAction).toHaveBeenLastCalledWith({
    type: "showTip",
    seriesIndex: 0,
    dataIndex: 1,
  });
  press("Escape");
  expect(chart.dispatchAction).toHaveBeenLastCalledWith({ type: "hideTip" });
});

it("dashes the piece that leads to a step still running, and says so in words", () => {
  const { option, formatter, element } = renderSparkline(true, {
    category: "2026-11-30",
    words: "to date",
  });
  expect(option.series).toMatchObject([
    {
      name: "Net sales",
      data: [1200, 1300, null, 900, null],
      lineStyle: { type: "solid", width: 2, color: "current-role" },
    },
    {
      name: "Net sales",
      data: [null, null, null, 900, 1000],
      lineStyle: { type: "dashed", width: 2, color: "current-role" },
    },
  ]);
  const content = formatter(
    [{ dataIndex: 4 }] as Parameters<typeof formatter>[0],
    "",
    () => undefined,
  );
  if (!(content instanceof HTMLElement)) throw new Error("Not an element");
  expect([...content.children].map((row) => row.textContent)).toEqual([
    "30 Nov 2026 to date",
    "Net sales: €1,000",
  ]);
  expect(element.getAttribute("aria-label")).toContain(
    "to 30 Nov 2026 to date, from €1,200 to €1,000",
  );
  // The last point sits on the dashed piece, so its tooltip opens there.
  act(() => {
    element.dispatchEvent(
      new KeyboardEvent("keydown", { key: "End", bubbles: true }),
    );
  });
  expect(chart.dispatchAction).toHaveBeenLastCalledWith({
    type: "showTip",
    seriesIndex: 1,
    dataIndex: 4,
  });
});

it("takes no tab stop when the sparkline sits inside a link", () => {
  const { element } = renderSparkline(false);
  expect(element.hasAttribute("tabindex")).toBe(false);
});

it("names a full chart and says what it shows in one line for screen readers only", () => {
  renderedAxis("#,##0");
  const chartElement = document.querySelector("[data-line-chart]");
  expect(chartElement?.getAttribute("role")).toBe("img");
  expect(chartElement?.getAttribute("aria-label")).toBe("Sales trend");
  const summary = document.querySelector("[data-mb-summary]");
  expect(summary?.textContent).toMatch(/^Sales: .+, from 14,000 to 14,000/u);
  expect(summary?.className).toBe("sr-only");
  if (summary === null || chartElement === null)
    throw new Error("No chart or summary");
  expect(
    summary.compareDocumentPosition(chartElement) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).not.toBe(0);
});

it("gives a sparkline no summary: its tile says it", () => {
  renderSparkline();
  expect(document.querySelector("[data-mb-summary]")).toBeNull();
});
