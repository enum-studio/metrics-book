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
  getHeight: vi.fn<() => number>(() => 0),
  dispose: vi.fn(),
  on: vi.fn<(name: string, handler: (event: unknown) => void) => void>(),
  dispatchAction: vi.fn<(action: Record<string, unknown>) => void>(),
  getOption: vi.fn<() => unknown>(() => ({ dataZoom: [] })),
  convertToPixel: vi.fn<(finder: unknown, value: unknown) => unknown>(),
  getModel: vi.fn<() => unknown>(),
}));
vi.mock("./echarts", () => ({
  echarts: {
    init: () => chart,
    // Every letter 7 wide, so a legend's rows can be counted by hand.
    format: {
      getTextRect: (text: string, font: string) => ({
        width: font.endsWith("12px theme-font") ? text.length * 7 : Number.NaN,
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
    surface: "surface-role",
    "chart-text": "text-role",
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
  vi.restoreAllMocks();
  chart.getHeight.mockReturnValue(0);
  chart.getModel.mockReturnValue(undefined);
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
    // A note's dot takes its line's colour, ringed in the surface.
    expect(option?.series).toMatchObject([
      {
        markPoint: {
          data: [{ name: "Campaign", coord: ["2026-09-07", 14000] }],
          itemStyle: {
            color: "current-role",
            borderColor: "surface-role",
            borderWidth: 2,
          },
          symbolSize: 10,
        },
      },
      { id: "end-0" },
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

it("draws a plan line dotted in the plan role, keyed by dots, and adds the variance to the tooltip", () => {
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
    series
      .filter((each) => !(each as { id: string }).id.startsWith("end-"))
      .map((each) => (each as { lineStyle: unknown }).lineStyle),
  ).toEqual([
    { width: 2, type: "solid", color: "current-role" },
    { width: 2, type: "dotted", color: "plan-role" },
  ]);
  // The legend's swatch is dotted too, so the plan reads apart from the
  // dashed partial-period key by pattern and not by colour alone.
  const keyed = (
    option?.legend as { data?: { name: string; icon: string }[] }[]
  )
    .flatMap((each) => each.data ?? [])
    .map((each) => [each.name, each.icon.split("M").length - 1]);
  expect(keyed).toEqual([
    ["Actual", 1],
    ["Plan", 4],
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
  expect(both?.legend).toMatchObject([
    { data: [{ name: "Actual" }, { name: "Plan" }] },
  ]);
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
  // The last values, 1 and 2, are one letter each: 4 + 6 + 11 + 7 px of labels.
  expect(last()).toEqual({ top: 40, right: 32 });
  width = 368;
  act(resized);
  expect(last()).toEqual({ top: 72, right: 32 });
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
    { id: "end-0" },
    { id: "end-1" },
  ]);
  const usual = render(false);
  expect(usual?.yAxis).toMatchObject({ scale: true });
  // The two lines and the ends of both.
  expect(usual?.series).toHaveLength(4);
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
    "to 30 Nov 2026 (to date), from €1,200 to €1,000",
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

/** An end label's text as the chart writes it: a marker, a gap, the words. */
const marked = (words: string) => `{m| }{g| }{t|${words}}`;

type EndSeries = {
  id: string;
  data: (number | null)[];
  itemStyle: Record<string, unknown>;
  label: {
    show: boolean;
    formatter: string;
    color: string;
    fontWeight: number;
    offset: [number, number];
    rich: { m: Record<string, unknown>; t: { color: string } };
  };
};

/** A full chart; `dots` gives each end its height, by the series id. */
function renderEnds(
  lines: React.ComponentProps<typeof LineView>["lines"],
  dots: Record<string, number>,
  options: {
    width?: number;
    format?: string;
    categories?: string[];
    /** Where each end is across, by series id; a line's own points sit 100 px apart. */
    xs?: Record<string, number>;
    toDate?: ToDate;
    /** The plot's rectangle, as ECharts' grid reports it. */
    plot?: { x: number; y: number; width: number; height: number };
  } = {},
) {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      disconnect = vi.fn();
    },
  );
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(
    options.width ?? 600,
  );
  chart.getHeight.mockReturnValue(288);
  chart.convertToPixel.mockImplementation((finder, value) => {
    const id = (finder as { seriesId: string }).seriesId;
    const [at = 0, height = 0] = value as number[];
    return id.startsWith("end-")
      ? [options.xs?.[id] ?? 0, dots[id] ?? height]
      : [at * 100, height];
  });
  const plot = options.plot;
  if (plot !== undefined)
    chart.getModel.mockReturnValue({
      getComponent: () => ({ coordinateSystem: { getRect: () => plot } }),
    });
  act(() => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <LineView
        categories={options.categories ?? ["Jan", "Feb", "Mar"]}
        lines={lines}
        zoom
        format={options.format ?? "#,##0"}
        brand={{ locale: "en-US", currency: "GBP" }}
        label="Lines"
        toDate={options.toDate}
      />,
    );
  });
  const first = chart.setOption.mock.calls[0]?.[0];
  const handler = (name: string) => {
    const found = chart.on.mock.calls
      .filter(([each]) => each === name)
      .at(-1)?.[1];
    if (found === undefined) throw new Error(`No ${name} handler`);
    return found;
  };
  const drawn = () => {
    const series = chart.setOption.mock.calls.at(-1)?.[0].series;
    return (Array.isArray(series) ? series : []) as unknown as EndSeries[];
  };
  const finish = async () => {
    await act(async () => {
      handler("finished")(undefined);
      await Promise.resolve();
    });
    return drawn();
  };
  const ends = (series: unknown) =>
    (Array.isArray(series) ? (series as EndSeries[]) : []).filter((each) =>
      each.id.startsWith("end-"),
    );
  return { first, finish, handler, ends };
}

it("ends a line in a dot of its colour and writes its value beside it, in the chart's format", async () => {
  const { first, finish, ends } = renderEnds(
    [{ name: "Sales", values: [10, 20, 3238] }],
    { "end-0": 100 },
    { format: "[$€]#,##0" },
  );
  // Drawn before the plot says where the dot is, with no label yet.
  expect(ends(first?.series)).toMatchObject([
    {
      id: "end-0",
      data: [null, null, 3238],
      itemStyle: { color: "current-role" },
      label: { show: false },
    },
  ]);
  expect(ends(await finish())).toMatchObject([
    {
      label: {
        show: true,
        formatter: marked("€3,238"),
        color: "ink-role",
        fontWeight: 500,
        offset: [0, 0],
      },
    },
  ]);
  // The room is the dot's half, the gap, the marker and its gap, and the label:
  // 4 + 6 + 11 + 6 * 7, plus 4.
  expect(first?.grid).toMatchObject({ right: 67 });
});

it("ends a comparison or a plan in a ring of its colour and a quieter label", async () => {
  const { finish, ends } = renderEnds(
    [
      { name: "Sales", values: [10, 20, 30] },
      { name: "Last year", values: [8, 9, 25], previous: true },
      { name: "Target", values: [9, 9, 9], plan: true },
    ],
    { "end-0": 40, "end-1": 120, "end-2": 200 },
  );
  expect(ends(await finish())).toMatchObject([
    { itemStyle: { color: "current-role" } },
    {
      itemStyle: {
        color: "surface-role",
        borderColor: "previous-role",
        borderWidth: 2,
      },
      label: {
        show: true,
        formatter: marked("25"),
        color: "text-role",
        fontWeight: 400,
      },
    },
    {
      itemStyle: { color: "surface-role", borderColor: "plan-role" },
      label: { show: true, formatter: marked("9"), color: "text-role" },
    },
  ]);
});

it("marks every end label with its line's colour, filled when finished and hollow when not, so a displaced label keeps its line", async () => {
  // Two ends one pixel apart: the labels stack, and each carries its marker.
  const { finish, ends } = renderEnds(
    [
      { name: "Sales", values: [10, 20, 29_739.5] },
      { name: "Last year", values: [8, 9, 29_401.51], previous: true },
    ],
    { "end-0": 100, "end-1": 101 },
  );
  const [current, last] = ends(await finish());
  // The words a KPI tile shows, not the cents.
  expect(current?.label.formatter).toBe(marked("29.7K"));
  expect(last?.label.formatter).toBe(marked("29.4K"));
  expect(current?.label.rich.m).toMatchObject({
    backgroundColor: "current-role",
    borderColor: "current-role",
    borderWidth: 0,
  });
  expect(last?.label.rich.m).toMatchObject({
    backgroundColor: "surface-role",
    borderColor: "previous-role",
    borderWidth: 1.5,
  });
  // Spread apart in the order of their values, current above.
  expect(current?.label.offset[1]).toBeLessThan(0);
  expect(last?.label.offset[1]).toBeGreaterThan(0);
  // The words keep their text colour; only the marker is coloured.
  expect(current?.label.rich.t.color).toBe("ink-role");
  expect(last?.label.rich.t.color).toBe("text-role");
});

it("writes two ends that would read alike with more digits, in full where that is no longer", async () => {
  const { finish, ends } = renderEnds(
    [
      { name: "Sales", values: [1, 2, 29_740] },
      { name: "Last year", values: [1, 2, 29_710], previous: true },
    ],
    { "end-0": 100, "end-1": 200 },
  );
  expect(ends(await finish()).map((each) => each.label.formatter)).toEqual([
    marked("29,740"),
    marked("29,710"),
  ]);
});

it("ends a line that stops early, or has gaps, on its last value", () => {
  const { first, ends } = renderEnds(
    [
      { name: "Sales", values: [1, null, 3, 4] },
      { name: "Last year", values: [5, 6, null, null], previous: true },
      { name: "Nothing", values: [null, null, null, null] },
    ],
    {},
    { categories: ["a", "b", "c", "d"] },
  );
  expect(ends(first?.series)).toMatchObject([
    { id: "end-0", data: [null, null, null, 4] },
    { id: "end-1", data: [null, 6, null, null] },
  ]);
});

it("draws a chart of one point as a dot with its value", async () => {
  const { finish, ends } = renderEnds(
    [{ name: "Sales", values: [14] }],
    {},
    { categories: ["Jan"] },
  );
  expect(ends(await finish())).toMatchObject([
    { data: [14], label: { show: true, formatter: marked("14") } },
  ]);
});

it("negative values keep their sign in the label", async () => {
  const { finish, ends } = renderEnds(
    [{ name: "Margin", values: [3, -1, -250] }],
    {},
  );
  expect(ends(await finish())).toMatchObject([
    { label: { show: true, formatter: marked("-250") } },
  ]);
});

it("moves close labels apart, and drops the quieter one that cannot stay near its dot", async () => {
  const lines = [
    { name: "A", values: [1, 2, 3] },
    { name: "B", values: [1, 2, 4] },
    { name: "Last year", values: [1, 2, 5], previous: true },
    { name: "C", values: [1, 2, 6] },
    { name: "D", values: [1, 2, 7] },
  ];
  // Two dots on the same height: each moves half a line away.
  const pair = renderEnds(lines.slice(0, 2), { "end-0": 100, "end-1": 100 });
  expect(
    pair.ends(await pair.finish()).map((each) => each.label.offset[1]),
  ).toEqual([-7.5, 7.5]);
  // Five on one height would move the outer two over a line: the comparison
  // goes first, then the last line, and the first line keeps its label.
  const five = renderEnds(lines, {
    "end-0": 100,
    "end-1": 100,
    "end-2": 100,
    "end-3": 100,
    "end-4": 100,
  });
  const kept = five.ends(await five.finish()).map((each) => each.label.show);
  expect(kept).toEqual([true, true, false, true, false]);
});

it("leaves the labels out of a chart too narrow for them, after trying compact numbers", async () => {
  const lines = [{ name: "Sales", values: [1, 2, 1_234_567] }];
  // 35% of 160 is 56: "1,234,567" needs 4 + 6 + 11 + 63, but the tile's
  // "1.2M" only 4 + 6 + 11 + 28.
  const compact = renderEnds(lines, {}, { width: 160 });
  expect(compact.ends(await compact.finish())[0]?.label.formatter).toBe(
    marked("1.2M"),
  );
  expect(compact.first?.grid).toMatchObject({ right: 53 });
  document.body.replaceChildren();
  chart.setOption.mockClear();
  const none = renderEnds(lines, {}, { width: 80 });
  expect(none.ends(await none.finish())[0]?.label.show).toBe(false);
  expect(none.first?.grid).toMatchObject({ right: 16 });
});

it("writes no label for a line the legend hides, or one a zoom cuts off before its end", async () => {
  const { finish, handler } = renderEnds(
    [
      { name: "Sales", values: [1, 2, 3, 4, 5, 6] },
      {
        name: "Last year",
        values: [1, 2, 3, null, null, null],
        previous: true,
      },
    ],
    { "end-0": 100, "end-1": 200 },
    { categories: ["a", "b", "c", "d", "e", "f"] },
  );
  const labelled = (series: EndSeries[]) =>
    series
      .filter((each) => each.id.startsWith("end-"))
      .map((each) => each.label.show);
  expect(labelled(await finish())).toEqual([true, true]);
  // Zoomed to the first four: the sales line goes on past the window.
  act(() => {
    handler("datazoom")({ batch: [{ startValue: 0, endValue: 3 }] });
  });
  expect(labelled(await finish())).toEqual([false, true]);
  // Reset zoom brings it back.
  act(() => {
    handler("datazoom")({ start: 0, end: 100 });
  });
  expect(labelled(await finish())).toEqual([true, true]);
  chart.getOption.mockReturnValueOnce({
    legend: [{ selected: { "Last year": false } }],
  });
  expect(labelled(await finish())).toEqual([true, false]);
});

it("draws a sparkline and a chart that is not drawn yet with no end", () => {
  const { option } = renderSparkline();
  expect(JSON.stringify(option.series)).not.toContain("end-");
});

it("ends a line that holds more values than the axis has categories on the last category", () => {
  const { first, ends } = renderEnds(
    [
      { name: "Sales", values: [1, 2, 3] },
      { name: "Last year", values: [4, 5, 6, 7, 8], previous: true },
    ],
    {},
  );
  expect(ends(first?.series)).toMatchObject([
    { id: "end-0" },
    { id: "end-1", data: [null, null, 6, null, null] },
  ]);
});

it("keys a dashed unfinished step beside the legend, on a chart with one line too, and the key toggles nothing", () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      disconnect = vi.fn();
    },
  );
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600);
  const render = (
    lines: { name: string; values: number[]; previous?: true; plan?: true }[],
    toDate?: ToDate,
  ) => {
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
          label="Actual"
          toDate={toDate}
        />,
      );
    });
    return chart.setOption.mock.calls.at(-1)?.[0];
  };
  const unfinished = { category: "Feb", words: "to date" };
  const open = render(
    [
      { name: "Actual", values: [1, 2] },
      { name: "Last year", values: [1, 2], previous: true },
    ],
    unfinished,
  );
  // The legend keeps its lines; the key is a legend of its own that cannot be
  // chosen, after the last name: 24 + 5 + 6 * 7 and a gap of 20 for Actual
  // (91), 24 + 5 + 9 * 7 and a gap for Last year (112).
  expect(open?.legend).toMatchObject([
    { data: [{ name: "Actual" }, { name: "Last year" }] },
    {
      left: 8 + 91 + 112,
      top: 0,
      selectedMode: false,
      data: [{ name: "Partial period" }],
    },
  ]);
  const series = open?.series;
  if (!Array.isArray(series)) throw new Error("No series");
  expect(series.at(-1)).toMatchObject({
    id: "partial",
    name: "Partial period",
    data: [],
    lineStyle: { color: "current-role", type: "dashed" },
  });
  // Nothing re-selects the key: there is no handler to do it.
  expect(
    chart.on.mock.calls.filter(([name]) => name === "legendselectchanged"),
  ).toEqual([]);
  // One line has no legend, but its dashed step has its key all the same, at
  // the left of the first row, and the plot starts under it.
  const single = render([{ name: "Actual", values: [1, 2] }], unfinished);
  expect(single?.legend).toMatchObject([
    {
      left: 8,
      top: 0,
      selectedMode: false,
      data: [{ name: "Partial period" }],
    },
  ]);
  expect(single?.grid).toMatchObject({ top: 40 });
  // With no unfinished step there is no key and the plot starts high.
  const plain = render([{ name: "Actual", values: [1, 2] }]);
  expect(plain?.legend).toBeUndefined();
  expect(plain?.grid).toMatchObject({ top: 16 });
  // A plan keeps its own entry in the legend, a different name and colour.
  const withPlan = render(
    [
      { name: "Actual", values: [1, 2] },
      { name: "Plan", values: [1, 2], plan: true },
    ],
    unfinished,
  );
  expect(withPlan?.legend).toMatchObject([
    { data: [{ name: "Actual" }, { name: "Plan" }] },
    { data: [{ name: "Partial period" }] },
  ]);
});

it("starts the key on a new row where the legend leaves no room for it", () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      disconnect = vi.fn();
    },
  );
  // Room for 130 - 8 - 10 = 112: the first name fits, the second starts a row,
  // and the key, 24 + 5 + 14 * 7 wide, starts a third.
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(130);
  act(() => {
    root = createRoot(document.body.appendChild(document.createElement("div")));
    root.render(
      <LineView
        categories={["Jan", "Feb"]}
        lines={[
          { name: "Actual", values: [1, 2] },
          { name: "Last year", values: [1, 2], previous: true },
        ]}
        format="#,##0"
        brand={{ locale: "en-US", currency: "GBP" }}
        label="Actual"
        toDate={{ category: "Feb", words: "to date" }}
      />,
    );
  });
  const option = chart.setOption.mock.calls.at(-1)?.[0];
  expect(option?.legend).toMatchObject([
    {},
    { left: 8, top: 64, selectedMode: false },
  ]);
  // Three rows of legend: the plot starts under the last.
  expect(option?.grid).toMatchObject({ top: 40 + 2 * 32 });
});

it("ends an unfinished step in a ring and a quiet label, on the last point", async () => {
  const { finish, ends } = renderEnds(
    [{ name: "Sales", values: [10, 20, 30] }],
    { "end-0": 100 },
    { toDate: { category: "Mar", words: "to date" } },
  );
  expect(ends(await finish())).toMatchObject([
    {
      data: [null, null, 30],
      itemStyle: {
        color: "surface-role",
        borderColor: "current-role",
        borderWidth: 2,
      },
      label: {
        show: true,
        formatter: marked("30"),
        color: "text-role",
        fontWeight: 400,
      },
    },
  ]);
});

it("keeps the label of a line that ends mid-plot where it is, beside labels it is nowhere near", async () => {
  // The actual stops in Feb, the plan runs on to Mar, both at one height.
  const { finish, ends } = renderEnds(
    [
      { name: "Actual", values: [5, 6, null] },
      { name: "Plan", values: [5, 5, 5], plan: true },
    ],
    { "end-0": 100, "end-1": 100 },
    { xs: { "end-0": 100, "end-1": 200 } },
  );
  expect(ends(await finish())).toMatchObject([
    { label: { show: true, formatter: marked("6"), offset: [0, 0] } },
    { label: { show: true, formatter: marked("5"), offset: [0, 0] } },
  ]);
});

it("leaves out the label of an end that would sit on another line's stroke, and keeps its dot", async () => {
  // The plan runs level at height 100 across the plot, through the box where
  // the actual's label would go.
  const { finish, ends } = renderEnds(
    [
      { name: "Actual", values: [100, 100, null] },
      { name: "Plan", values: [100, 100, 100], plan: true },
    ],
    { "end-0": 100, "end-1": 100 },
    { xs: { "end-0": 100, "end-1": 200 } },
  );
  expect(ends(await finish())).toMatchObject([
    { data: [null, 100, null], label: { show: false } },
    { label: { show: true, formatter: marked("100") } },
  ]);
});

it("keeps a pushed label inside the plot, not over the legend rows or the axis", async () => {
  // The plot spans 40 to 240 px: a dot at 42 puts its label's middle 7.5 down
  // from the plot's top, and its offset is the difference.
  const { finish, ends } = renderEnds(
    [{ name: "Sales", values: [1, 2, 3] }],
    { "end-0": 42 },
    { plot: { x: 40, y: 40, width: 400, height: 200 } },
  );
  expect(ends(await finish())).toMatchObject([
    { label: { show: true, offset: [0, 5.5] } },
  ]);
});
