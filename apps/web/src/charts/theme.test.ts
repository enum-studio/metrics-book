import { describe, expect, it, vi } from "vitest";
import { type ChartTheme, readChartTheme, sharedChartTheme } from "./theme";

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

  it("draws a raised tooltip when look.css has no tooltip tokens, with its shadow in both modes", () => {
    const light = readChartTheme(painted());
    expect(light.tooltip).toEqual({
      ground: "value-of-surface-raised",
      ink: "value-of-ink",
      border: "value-of-border",
    });
    expect(light.echarts.tooltip).not.toHaveProperty("shadowBlur");
    const element = painted();
    element.classList.add("dark");
    // Unset, a chart draws as before the look had a tooltip style.
    expect(readChartTheme(element).echarts.tooltip).not.toHaveProperty(
      "shadowBlur",
    );
  });

  it("follows the look's inverse tooltip, its own edge", () => {
    const element = painted();
    element.setAttribute("data-tooltip", "inverse");
    element.style.setProperty("--mb-tooltip-ground", "value-of-ink");
    element.style.setProperty("--mb-tooltip-ink", "value-of-surface");
    const theme = readChartTheme(element);
    expect(theme.tooltip).toEqual({
      ground: "value-of-ink",
      ink: "value-of-surface",
      border: "value-of-ink",
    });
    expect(theme.echarts.tooltip).toMatchObject({
      backgroundColor: "value-of-ink",
      borderColor: "value-of-ink",
      textStyle: { color: "value-of-surface" },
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

  it("draws the brand's dark tooltip dark in both modes, whatever the look's is", () => {
    const element = painted();
    element.setAttribute("data-chart-tooltip", "dark");
    element.setAttribute("data-tooltip", "inverse");
    element.style.setProperty("--mb-tooltip-ground", "value-of-ink");
    element.style.setProperty("--mb-tooltip-ink", "value-of-surface");
    // In light mode the ink is the dark colour, in dark mode the raised surface.
    expect(readChartTheme(element).tooltip).toEqual({
      ground: "value-of-ink",
      ink: "value-of-surface",
      border: "value-of-ink",
    });
    element.classList.add("dark");
    expect(readChartTheme(element).tooltip).toEqual({
      ground: "value-of-surface-raised",
      ink: "value-of-ink",
      border: "value-of-border",
    });
  });

  it("is read once for every chart, and again when the root changes", () => {
    const element = painted();
    document.body.append(element);
    const looked = vi.spyOn(window, "getComputedStyle");
    try {
      const first = sharedChartTheme(element);
      for (let chart = 0; chart < 20; chart++)
        expect(sharedChartTheme(element)).toBe(first);
      expect(looked).toHaveBeenCalledTimes(1);
      element.setAttribute("data-theme", "dark");
      expect(sharedChartTheme(element)).not.toBe(first);
      expect(looked).toHaveBeenCalledTimes(2);
    } finally {
      looked.mockRestore();
      element.remove();
    }
  });

  it("refuses to draw when the palette did not load, naming the missing property", () => {
    expect(() => readChartTheme(painted("cat-3"))).toThrow(
      "--mb-cat-3 is not set",
    );
  });
});
