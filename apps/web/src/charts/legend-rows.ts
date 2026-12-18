import { echarts } from "./echarts";

/** A line chart's legend, as its option sets it and its rows are counted. */
export const LEGEND = { left: 8, padding: 5, itemWidth: 24, itemGap: 20 };

/** What ECharts leaves between a legend's swatch and its name. */
const SWATCH_GAP = 5;

/**
 * Where ECharts draws a legend of `names` on a chart `width` wide, row by row:
 * names side by side until the next one passes the edge. `rows` counts them,
 * and `last` is where the last name starts: its row (from 1) and its px from
 * the legend's left. It wraps a legend that does not fit but keeps the plot
 * where the option puts it, so the option has to know.
 */
export function legendFlow(
  names: readonly string[],
  width: number,
  fontFamily: string,
): { rows: number; last: { row: number; x: number } } {
  const room = width - LEGEND.left - 2 * LEGEND.padding;
  let rows = 1;
  let x = 0;
  let last = { row: 1, x: 0 };
  for (const name of names) {
    const item =
      LEGEND.itemWidth +
      SWATCH_GAP +
      echarts.format.getTextRect(name, `12px ${fontFamily}`).width;
    if (x > 0 && x + item > room) {
      rows += 1;
      x = 0;
    }
    last = { row: rows, x };
    x += item + LEGEND.itemGap;
  }
  return { rows, last };
}
