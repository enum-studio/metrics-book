import * as echarts from "echarts";
import { describe, expect, it, vi } from "vitest";
import {
  BOTTLE_ROLES as roles,
  changeRoundsToZero,
  changeText,
  differenceRoundsToZero,
  formatDifference,
  roundsToZero,
  DEFAULT_NUMBER_BRAND,
  formatValue,
  memberLabel,
  relativeChange,
  formatIsTextOnly,
  statusChangeText,
  valuesOption,
  type ValuesAnswer,
} from "./index.js";

const point = (start: string, value: string | null, partial = false) => ({
  start,
  value,
  partial,
});
const answer: ValuesAnswer = {
  metric: "sales.net",
  through: "2026-10-20",
  period: "12m",
  from: "2025-11-01",
  to: "2026-10-20",
  grain: "month",
  compare: "last_year",
  headline: { value: "30", comparison: "20", change: 0.5, verdict: "better" },
  series: [
    {
      name: "current",
      points: [point("2026-09-01", "10"), point("2026-10-01", "20", true)],
    },
    {
      name: "comparison",
      points: [point("2025-09-01", "8"), point("2025-10-01", "12")],
    },
  ],
  breakdown: null,
  aql: "explore { measures { net } }",
  aql_exact: true,
  csv_url: "https://mb.example/values.csv",
};
const SIZE = {
  brand: DEFAULT_NUMBER_BRAND,
  width: 960,
  height: 480,
  breakdownLines: false,
};

it("carries the EUR metric format into Values labels", () => {
  expect(formatValue("21320.8563", "[$€]#,##0.00", DEFAULT_NUMBER_BRAND)).toBe(
    "€21,320.86",
  );
});

it("formats branded decimals without losing integer precision", () => {
  const brand = { locale: "da-DK", currency: "DKK" };
  expect(formatValue("12345.67", "#,##0.00", brand)).toBe("12.345,67");
  expect(formatValue("9007199254740993.25", "[$€]#,##0.00", brand)).toBe(
    "9.007.199.254.740.993,25\u00a0€",
  );
  expect(formatValue("12345.67", "[$$]#,##0.00", DEFAULT_NUMBER_BRAND)).toBe(
    "US$12,345.67",
  );
});

it.each([
  ["[$€]#,##0.00", "1.000,00\u00a0€"],
  ["[$USD]#,##0.00", "1.000,00\u00a0US$"],
  ["$#,##0.00", "1.000,00\u00a0US$"],
  ["USD #,##0.00", "1.000,00\u00a0US$"],
  ["[$]#,##0.00", "1.000,00\u00a0kr."],
  ["[$£]#,##0.00", "1.000,00\u00a0£"],
  ["[$kr]#,##0.00", "1.000,00 kr"],
  ["[$$-409]#,##0.00", "1.000,00 $-409"],
  ["[$ZZZ]#,##0.00", "1.000,00 ZZZ"],
  ["[$constructor]#,##0.00", "1.000,00 constructor"],
  ["A$#,##0.00", "1.000,00 A$"],
  ["R$#,##0.00", "1.000,00 R$"],
  ["C$#,##0.00", "1.000,00 C$"],
  ["HK$#,##0.00", "1.000,00 HK$"],
  ["#,##0.00;(#,##0.00)", "1.000,00"],
  ["($#,##0.00)", "1.000,00\u00a0US$"],
  ["_($* #,##0.00_)", "1.000,00\u00a0US$"],
  ["0.00E+00", "1.000,00"],
  ['#,##0.00 ";";($#,##0.00)', "1.000,00 ;"],
])("preserves a definition's currency in %s", (format, expected) => {
  expect(
    formatValue("1000", format, { locale: "da-DK", currency: "DKK" }),
  ).toBe(expected);
});

it("keeps a quoted suffix on a percentage", () => {
  expect(
    formatValue("0.125", '0.0% "YOY"', { locale: "da-DK", currency: "DKK" }),
  ).toBe("12,5\u00a0% YOY");
});

it("bounds precision in arbitrary formats", () => {
  expect(formatValue("1", "0." + "0".repeat(101), DEFAULT_NUMBER_BRAND)).toBe(
    "1." + "0".repeat(100),
  );
});

it("localises the chart axis, tooltip and crosshair", () => {
  const option = valuesOption(
    {
      ...answer,
      format: "#,##0.00",
      series: [
        { name: "current", points: [point("2026-10-01", "7416666.67")] },
      ],
    },
    roles,
    { ...SIZE, brand: { locale: "da-DK", currency: "DKK" } },
  );
  const axis = option.yAxis as {
    axisLabel: { formatter: (value: number) => string };
  };
  expect(axis.axisLabel.formatter(7416666.67)).toBe("7.416.666,67");
  const tooltip = option.tooltip as {
    formatter: (items: object[]) => string;
    axisPointer: {
      label: {
        formatter: (input: { value: number; axisDimension: string }) => string;
      };
    };
  };
  expect(
    tooltip.formatter([
      { seriesName: "This period", dataIndex: 0, value: 7416666.67 },
    ]),
  ).toContain("7.416.666,67");
  expect(
    tooltip.axisPointer.label.formatter({
      value: 7416666.67,
      axisDimension: "y",
    }),
  ).toBe("7.416.666,67");
});

type Line = {
  name: string;
  data: (number | null)[];
  lineStyle: { color: string; type: string };
  endLabel: { show: boolean };
};
const lines = (option: ReturnType<typeof valuesOption>) =>
  option.series as Line[];

function isTooltipFormatter(
  value: unknown,
): value is (
  items: unknown,
  ticket: string,
  callback: (ticket: string, html: string) => void,
) => unknown {
  return typeof value === "function";
}

describe("memberLabel", () => {
  it.each([
    ["no_tracked_visit", "No tracked visit"],
    ["direct", "Direct"],
    ["DE", "DE"],
    ["Online store", "Online store"],
    ["sku_a", "SKU a"],
  ])("reads %s as %s", (member, label) => {
    expect(memberLabel(member)).toBe(label);
  });
});

describe("valuesOption", () => {
  it.each([
    ["day", "2026-08-03", "3 Aug", "3 Aug 2026"],
    ["week", "2026-08-03", "3 Aug", "Week of 3 Aug 2026"],
    ["month", "2026-08-01", "Aug 2026", "Aug 2026"],
  ] as const)(
    "writes a %s on the axis and in the tooltip",
    (grain, start, axis, tip) => {
      const option = valuesOption(
        {
          ...answer,
          grain,
          series: [{ name: "current", points: [point(start, "1")] }],
          compare: "none",
        },
        roles,
        SIZE,
      );
      const label = (
        option.xAxis as { axisLabel: { formatter: (value: string) => string } }
      ).axisLabel;
      expect(label.formatter(start)).toBe(axis);
      const tooltip = option.tooltip as {
        formatter: (items: {
          dataIndex: number;
          value: number;
          seriesName: string;
        }) => string;
      };
      expect(
        tooltip.formatter({
          dataIndex: 0,
          value: 1,
          seriesName: "This period",
        }),
      ).toContain(tip);
    },
  );
  it("reserves the top for a single scrolling legend and contains mobile end labels", () => {
    const option = valuesOption(answer, roles, { ...SIZE, width: 279 });
    expect(option.legend).toMatchObject({ top: 0, type: "scroll" });
    expect(lines(option)[0]).toMatchObject({
      endLabel: { overflow: "truncate" },
      labelLayout: { moveOverlap: "shiftY", hideOverlap: true },
    });
  });
  it.each([
    [4, 960, "1", true],
    [5, 960, "1", false],
    [4, 375, "1", false],
    [4, 960, null, false],
  ])(
    "labels %i members at %i px ending in %s: %s",
    (count, width, value, show) => {
      const members = Array.from(
        { length: count },
        (_, i) => `channel_${String(i)}`,
      );
      const option = valuesOption(
        {
          ...answer,
          series: [
            ...answer.series,
            ...members.map((name) => ({
              name,
              points: [point("2026-10-01", value)],
            })),
          ],
          breakdown: { field: "channel", members, rows: [] },
        },
        roles,
        { ...SIZE, width, breakdownLines: true },
      );
      expect(lines(option)).toHaveLength(count);
      expect(lines(option).every((line) => line.endLabel.show === show)).toBe(
        true,
      );
      expect(option.legend).toMatchObject({ data: members.map(memberLabel) });
    },
  );
  it("draws many lines without dots and gives the plot the width labels would have taken", () => {
    const members = ["online_store", "Online store", "a", "b", "c"];
    const option = valuesOption(
      {
        ...answer,
        format: "0.00",
        series: [
          ...answer.series,
          ...members.map((name, index) => ({
            name,
            points: [point("2026-10-01", String((index + 1) * 10))],
          })),
        ],
        breakdown: { field: "channel", members, rows: [] },
      },
      roles,
      {
        ...SIZE,
        breakdownLines: true,
        brand: { locale: "da-DK", currency: "DKK" },
      },
    );
    expect(lines(option)[0]).toMatchObject({
      showSymbol: false,
      lineStyle: { width: 1.5 },
    });
    expect(option.grid).toMatchObject({ right: 24 });
    const tooltip = option.tooltip as {
      formatter: (items: object[]) => string;
    };
    expect(
      tooltip.formatter(
        [0, 1].map((seriesIndex) => ({
          seriesIndex,
          seriesName: "Online store",
          dataIndex: 0,
          value: 999,
        })),
      ),
    ).toBe("Sept 2026<br/>Online store: 10,00<br/>Online store: 20,00");
  });
  it("keeps direct's colour when earlier members are absent from the range", () => {
    const option = valuesOption(
      {
        ...answer,
        series: [
          ...answer.series,
          { name: "direct", points: [point("2026-10-01", "3")] },
        ],
        breakdown: {
          field: "channel",
          members: ["affiliate", "direct", "email"],
          rows: [],
        },
      },
      roles,
      { ...SIZE, breakdownLines: true },
    );
    expect(lines(option)[0]?.lineStyle.color).toBe(roles["cat-2"]);
  });
  it("formats percentage axes with only the decimals their round ticks need", () => {
    const option = valuesOption({ ...answer, format: "0.0%" }, roles, SIZE);
    if (
      Array.isArray(option.yAxis) ||
      !option.yAxis ||
      option.yAxis.type !== "value" ||
      typeof option.yAxis.axisLabel?.formatter !== "function"
    )
      throw new Error("No numeric axis formatter");
    const format = option.yAxis.axisLabel.formatter;
    expect(
      [0, 0.1, 0.2, 0.015, 0.0005, 0.29].map((value, index) =>
        format(value, index, undefined),
      ),
    ).toEqual(["0%", "10%", "20%", "1.5%", "0.05%", "29%"]);
    const money = valuesOption({ ...answer, format: "#,##0.00" }, roles, SIZE);
    expect(money.yAxis).toMatchObject({
      axisLabel: { color: roles["chart-text"] },
    });
    if (
      Array.isArray(money.yAxis) ||
      !money.yAxis ||
      money.yAxis.type !== "value"
    )
      throw new Error("No money axis");
    const moneyFormat = money.yAxis.axisLabel?.formatter;
    if (typeof moneyFormat !== "function")
      throw new Error("No money formatter");
    expect(moneyFormat(12345.67, 0, undefined)).toBe("12,345.67");
  });
  it("draws the tooltip raised by default and in the look's tooltip when given", () => {
    expect(valuesOption(answer, roles, SIZE).tooltip).toMatchObject({
      backgroundColor: roles["surface-raised"],
      borderColor: roles.border,
      textStyle: { color: roles.ink },
    });
    expect(valuesOption(answer, roles, SIZE).tooltip).not.toHaveProperty(
      "shadowBlur",
    );
    const inverse = valuesOption(answer, roles, {
      ...SIZE,
      tooltip: {
        ground: roles.ink,
        ink: "#ffffff",
        border: roles.ink,
      },
    });
    expect(inverse.tooltip).toMatchObject({
      backgroundColor: roles.ink,
      borderColor: roles.ink,
      textStyle: { color: "#ffffff" },
    });
    expect(inverse.tooltip).not.toHaveProperty("shadowBlur");
  });
  it("formats the tooltip's numbers and takes crosshair badges from the palette", () => {
    const option = valuesOption(
      {
        ...answer,
        format: "#,##0.00",
        series: [
          { name: "current", points: [point("2026-09-01", "33679.90")] },
        ],
      },
      roles,
      SIZE,
    );
    expect(option.tooltip).toMatchObject({
      axisPointer: {
        label: {
          backgroundColor: roles["surface-raised"],
          color: roles.ink,
          borderColor: roles.border,
        },
      },
    });
    if (typeof option.tooltip !== "object" || !("formatter" in option.tooltip))
      throw new Error("No tooltip");
    const formatter: unknown = option.tooltip.formatter;
    if (!isTooltipFormatter(formatter)) throw new Error("No formatter");
    expect(
      formatter(
        {
          componentType: "series",
          componentSubType: "line",
          componentIndex: 0,
          seriesType: "line",
          seriesIndex: 0,
          seriesName: "This period",
          name: "",
          dataIndex: 0,
          data: 33679.9,
          value: 33679.9,
          $vars: [],
        },
        "ticket",
        () => {},
      ),
    ).toContain("33,679.90");
  });
  it("offers a CSP-compatible tooltip and readable end labels in the browser", () => {
    const option = valuesOption(answer, roles, {
      ...SIZE,
      tooltipMode: "richText",
    });
    expect(option.tooltip).toMatchObject({ renderMode: "richText" });
    expect(lines(option)[0]).toMatchObject({
      endLabel: { color: roles["chart-text"] },
    });
    if (typeof option.tooltip !== "object" || !("formatter" in option.tooltip))
      throw new Error("No tooltip");
    const formatter: unknown = option.tooltip.formatter;
    if (!isTooltipFormatter(formatter)) throw new Error("No formatter");
    expect(
      formatter(
        [
          {
            componentType: "series",
            componentSubType: "line",
            componentIndex: 0,
            seriesType: "line",
            seriesIndex: 0,
            seriesName: "Last <year>",
            name: "",
            dataIndex: 1,
            data: 20,
            value: 20,
            $vars: [],
          },
        ],
        "ticket",
        () => {},
      ),
    ).toBe("Oct 2026 (so far)\nLast <year>: 20");
  });
  it("draws this period solid and the comparison dashed, each named in the legend, on one axis", () => {
    const option = valuesOption(answer, roles, SIZE);
    const [current, comparison] = lines(option);
    expect(current).toMatchObject({
      data: [10, 20],
      lineStyle: { color: roles.current, type: "solid" },
      endLabel: { show: false },
    });
    expect(comparison).toMatchObject({
      data: [8, 12],
      lineStyle: { color: roles.previous, type: "dashed" },
      endLabel: { show: false },
    });
    expect(option.legend).toMatchObject({
      data: ["This period", "Last year"],
    });
    expect(option.xAxis).toMatchObject({
      data: ["2026-09-01", "2026-10-01"],
    });
    expect(Array.isArray(option.yAxis)).toBe(false);
  });

  it("gives a member its colour by position and never cycles the list", () => {
    const members = Array.from(
      { length: 9 },
      (_, index) => `member_${String(index)}`,
    );
    const option = valuesOption(
      {
        ...answer,
        series: [
          ...answer.series,
          ...members.map((name) => ({
            name,
            points: [point("2026-10-01", "1")],
          })),
        ],
        breakdown: {
          field: "channel",
          members,
          rows: members.map((member) => ({
            member,
            value: "1",
            share: null,
            comparison: null,
            change: null,
          })),
        },
      },
      roles,
      { ...SIZE, breakdownLines: true },
    );
    const colours = lines(option).map((line) => line.lineStyle.color);
    expect(lines(option).map((line) => line.name)).toEqual(
      members.map(memberLabel),
    );
    expect(colours.slice(0, 8)).toEqual([
      roles["cat-1"],
      roles["cat-2"],
      roles["cat-3"],
      roles["cat-4"],
      roles["cat-5"],
      roles["cat-6"],
      roles["cat-7"],
      roles["cat-8"],
    ]);
    expect(colours[8]).toBe(roles["chart-axis"]);
  });

  it("shows the period, both values, the change and (so far) in the tooltip, with text escaped", () => {
    const { tooltip } = valuesOption(answer, roles, SIZE);
    if (typeof tooltip !== "object" || !("formatter" in tooltip))
      throw new Error("the option has no tooltip formatter");
    const formatter = tooltip.formatter as (items: object[]) => string;
    expect(
      formatter([
        { dataIndex: 1, seriesName: "This period", value: 20 },
        { dataIndex: 1, seriesName: "Last <year>", value: 12 },
      ]),
    ).toBe(
      "Oct 2026 (so far)<br/>This period: 20<br/>Last &lt;year&gt;: 12<br/>Change: +66.7%",
    );
  });

  it("is an option ECharts draws on the server", () => {
    const chart = echarts.init(null, null, {
      renderer: "svg",
      ssr: true,
      width: 960,
      height: 480,
    });
    chart.setOption({ ...valuesOption(answer, roles, SIZE), animation: false });
    const svg = chart.renderToSVGString();
    chart.dispose();
    expect(svg).toContain(roles.current);
    expect(svg).toContain("stroke-dasharray");
    expect(svg).toContain("Last year");
  });
});

it.each(["2026-09-01", "2026-09-01T00:00:00Z", "2026-09-01T00:00:00"])(
  "reads the calendar month of %s independently of the reader's zone",
  (start) => {
    vi.stubEnv("TZ", "Asia/Dubai");
    try {
      const option = valuesOption(
        {
          ...answer,
          grain: "month",
          series: [{ name: "current", points: [point(start, "1")] }],
          compare: "none",
        },
        roles,
        SIZE,
      );
      const axis = option.xAxis as {
        axisLabel: { formatter: (value: string) => string };
      };
      expect(axis.axisLabel.formatter(start)).toBe("Sept 2026");
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it.each([
  ["[$€]#,##0.00", 14000, "€14K"],
  ["#,##0", 14000, "14K"],
  ["0.0%", 0.012, "1.2%"],
  ["0.00", 0.0012, "0.0012"],
])(
  "formats compact %s without losing fractional ticks",
  (format, value, expected) => {
    expect(
      formatValue(value, format, {
        ...DEFAULT_NUMBER_BRAND,
        locale: "en-US",
        notation: "compact",
      }),
    ).toBe(expected);
  },
);

describe("relativeChange and changeText", () => {
  it("measures a value against its comparison and signs the change", () => {
    expect(relativeChange(1200, 1000)).toBeCloseTo(0.2);
    expect(relativeChange(800, -1000)).toBeCloseTo(1.8);
    expect(changeText(0.2, DEFAULT_NUMBER_BRAND)).toBe("+20.0%");
    expect(changeText(-0.2, DEFAULT_NUMBER_BRAND)).toBe("-20.0%");
  });

  it("signs a change in the locale's own way and shows none on zero", () => {
    const brand = { locale: "he-IL", currency: "ILS" };
    expect(changeText(0.2, brand)).toBe("\u200e+20.0%");
    expect(changeText(-0.2, brand)).toBe("\u200e-20.0%");
    expect(changeText(0.0004, DEFAULT_NUMBER_BRAND)).toBe("0.0%");
    expect(changeText(-0.0004, DEFAULT_NUMBER_BRAND)).toBe("0.0%");
    expect(changeText(0, DEFAULT_NUMBER_BRAND)).toBe("0.0%");
  });

  it("has no change without both values or against zero", () => {
    expect(relativeChange(null, 1000)).toBeNull();
    expect(relativeChange(1000, null)).toBeNull();
    expect(relativeChange(1000, 0)).toBeNull();
  });
});

describe("statusChangeText", () => {
  it("words how many levels a status moved, with no arrow or sign", () => {
    expect(statusChangeText("warning", "better", "last year")).toBe(
      "1 level worse than last year",
    );
    expect(statusChangeText("better", "worse", "the prior period")).toBe(
      "2 levels better than the prior period",
    );
    expect(statusChangeText("warning", "warning", "last year")).toBe(
      "Same level as last year",
    );
  });

  it("has no words when either value has no status", () => {
    expect(statusChangeText(null, "better", "last year")).toBeNull();
    expect(statusChangeText("worse", null, "last year")).toBeNull();
  });
});

describe("formatIsTextOnly", () => {
  const format = '[>=2][status:worse]"At risk";[<0][status:warning]0.0%;0.0%';

  it("is true for a section of words and false for one with a figure", () => {
    expect(formatIsTextOnly(3, format)).toBe(true);
    expect(formatIsTextOnly(-1, format)).toBe(false);
    expect(formatIsTextOnly(1, format)).toBe(false);
  });

  it("is false without a value or a readable format", () => {
    expect(formatIsTextOnly(null, format)).toBe(false);
    expect(formatIsTextOnly(1, null)).toBe(false);
  });
});

describe("differenceRoundsToZero", () => {
  const rounds = (difference: number, format: string | null) =>
    differenceRoundsToZero(difference, format, DEFAULT_NUMBER_BRAND);

  it.each([
    [0.0049, "[$€]#,##0.00", true],
    [-0.0049, "[$€]#,##0.00", true],
    [0.0051, "[$€]#,##0.00", false],
    [-0.0051, "[$€]#,##0.00", false],
    [0.49, "#,##0", true],
    [-0.49, "#,##0", true],
    [0.51, "#,##0", false],
    [-0.51, "#,##0", false],
    [0.04, "0.0", true],
    [0.06, "0.0", false],
    [0, "#,##0", true],
  ])("%s on %s is neutral: %s", (difference, format, neutral) => {
    expect(rounds(difference, format)).toBe(neutral);
  });

  it("agrees with the text formatDifference writes", () => {
    const shown = (difference: number) =>
      formatDifference(difference, "[$€]#,##0.00", {
        ...DEFAULT_NUMBER_BRAND,
        signDisplay: "never",
      });
    expect(shown(0.0049)).toBe("€0.00");
    expect(shown(0.0051)).toBe("€0.01");
  });

  it("reads the precision from the format, not the locale", () => {
    expect(
      differenceRoundsToZero(0.0049, "[$€]#,##0.00", {
        ...DEFAULT_NUMBER_BRAND,
        locale: "ar-EG",
      }),
    ).toBe(true);
    expect(
      differenceRoundsToZero(0.0051, "[$€]#,##0.00", {
        ...DEFAULT_NUMBER_BRAND,
        locale: "ar-EG",
      }),
    ).toBe(false);
  });

  it.each([
    [0.0049, '#,##0.00 "kg CO2"', true],
    [-0.0049, '#,##0.00 "kg CO2"', true],
    [0.0051, '#,##0.00 "kg CO2"', false],
    [-0.0051, '#,##0.00 "kg CO2"', false],
    [0.0049, '"Q1 "#,##0.00', true],
    [0.0051, '"Q1 "#,##0.00', false],
    [0.04, '#,##0.0 "per 1000"', true],
    [0.06, '#,##0.0 "per 1000"', false],
  ])(
    "%s on %s ignores the digits of a unit: %s",
    (difference, format, neutral) => {
      expect(rounds(difference, format)).toBe(neutral);
    },
  );

  it("gives a change with no relative one the amount's rule", () => {
    const brand = DEFAULT_NUMBER_BRAND;
    expect(changeRoundsToZero(0.0049, null, "#,##0.00", brand)).toBe(true);
    expect(changeRoundsToZero(0.0051, null, "#,##0.00", brand)).toBe(false);
    // With a relative change, that one decides: 0.04% is neutral whatever the amount.
    expect(changeRoundsToZero(500, 0.0004, "#,##0.00", brand)).toBe(true);
    expect(changeRoundsToZero(0.0049, 0.2, "#,##0.00", brand)).toBe(false);
  });
});

describe("roundsToZero", () => {
  it.each([
    [0.00049, true],
    [-0.00049, true],
    [0.00051, false],
    [-0.00051, false],
    [0, true],
  ])("%s is neutral: %s", (change, neutral) => {
    expect(roundsToZero(change)).toBe(neutral);
  });

  it("agrees with the text changeText writes", () => {
    expect(changeText(0.00049, DEFAULT_NUMBER_BRAND)).toBe("0.0%");
    expect(changeText(0.00051, DEFAULT_NUMBER_BRAND)).toBe("+0.1%");
  });
});
