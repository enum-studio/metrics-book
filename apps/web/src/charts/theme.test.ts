import { describe, expect, it } from "vitest";
import { type ChartTheme, readChartTheme } from "./theme";

const ROLES: readonly (keyof ChartTheme["roles"])[] = [
  "chart-text",
  "chart-grid",
  "chart-axis",
  "current",
  "previous",
  "plan",
  "better",
  "worse",
  "surface-raised",
  "surface",
  "ink",
  "border",
];
const NUMBERED = Array.from({ length: 8 }, (_, i) => `cat-${String(i + 1)}`);

/** An element carrying every role as palette.css sets it; each value names its role, so a mix-up shows. */
function painted(except?: string): HTMLElement {
  const element = document.createElement("div");
  for (const role of [...ROLES, ...NUMBERED])
    if (role !== except)
      element.style.setProperty(`--mb-${role}`, `value-of-${role}`);
  element.style.setProperty("--font-text", "Inter Variable");
  return element;
}

describe("the chart theme", () => {
  it("reads each role and the categorical list in order from the palette's properties", () => {
    const theme = readChartTheme(painted());
    expect(theme.roles).toEqual(
      Object.fromEntries(ROLES.map((role) => [role, `value-of-${role}`])),
    );
    expect(theme.categorical).toEqual(
      NUMBERED.slice(0, 8).map((role) => `value-of-${role}`),
    );
    expect(theme.echarts).toMatchObject({
      color: theme.categorical,
      tooltip: {
        backgroundColor: "value-of-surface-raised",
        renderMode: "richText",
      },
    });
  });

  it("draws regular lines and a raised tooltip unless the brand asks otherwise", () => {
    const theme = readChartTheme(painted());
    expect(theme.lines).toEqual({ current: 2, previous: 1 });

    const element = painted();
    element.setAttribute("data-chart-line", "bold");
    element.setAttribute("data-chart-tooltip", "inverse");
    const house = readChartTheme(element);
    expect(house.lines).toEqual({ current: 2.5, previous: 1.5 });
    expect(house.echarts).toMatchObject({
      tooltip: {
        backgroundColor: "value-of-ink",
        textStyle: { color: "value-of-surface" },
      },
    });
  });

  it("refuses to draw when the palette did not load, naming the missing property", () => {
    expect(() => readChartTheme(painted("cat-3"))).toThrow(
      "--mb-cat-3 is not set",
    );
  });
});
