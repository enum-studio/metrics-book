import { echarts } from "./echarts";

/** A line chart's legend, as its option sets it and its rows are counted. */
export const LEGEND = { left: 8, padding: 5, itemWidth: 24, itemGap: 20 };

/** What ECharts leaves between a legend's swatch and its name. */
const SWATCH_GAP = 5;

/**
 * How many rows ECharts draws a legend of `names` in on a chart `width` wide.
 * It wraps a legend that does not fit but keeps the plot where the option
 * puts it, so the option has to know. The count follows its own layout: names
 * side by side until the next one passes the edge.
 */
export function legendRows(
  names: readonly string[],
  width: number,
  fontFamily = "sans-serif",
): number {
  const room = width - LEGEND.left - 2 * LEGEND.padding;
  let rows = 1;
  let x = 0;
  for (const name of names) {
    const item =
      LEGEND.itemWidth +
      SWATCH_GAP +
      echarts.format.getTextRect(name, `12px ${fontFamily}`).width;
    if (x > 0 && x + item > room) {
      rows += 1;
      x = 0;
    }
    x += item + LEGEND.itemGap;
  }
  return rows;
}
