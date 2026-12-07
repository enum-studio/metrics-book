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

  it("draws a raised tooltip when look.css has no tooltip tokens, with a shadow only in light", () => {
    const light = readChartTheme(painted());
    expect(light.tooltip).toEqual({
      ground: "value-of-surface-raised",
      ink: "value-of-ink",
      border: "value-of-border",
      shadow: true,
    });
    expect(light.echarts.tooltip).not.toHaveProperty("shadowBlur");
    const element = painted();
    element.classList.add("dark");
    expect(readChartTheme(element).tooltip.shadow).toBe(false);
    expect(readChartTheme(element).echarts.tooltip).toMatchObject({
      backgroundColor: "value-of-surface-raised",
      borderColor: "value-of-border",
      shadowBlur: 0,
    });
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
      shadow: true,
    });
    expect(theme.echarts.tooltip).toMatchObject({
      backgroundColor: "value-of-ink",
      borderColor: "value-of-ink",
      textStyle: { color: "value-of-surface" },
    });
  });

  it("refuses to draw when the palette did not load, naming the missing property", () => {
    expect(() => readChartTheme(painted("cat-3"))).toThrow(
      "--mb-cat-3 is not set",
    );
  });
});
