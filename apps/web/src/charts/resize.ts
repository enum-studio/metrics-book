import type { echarts } from "./echarts";

/**
 * Redraws `chart` when its element changes size. A ResizeObserver reports
 * the element's size once as it starts observing, which is the size the
 * chart was just drawn at; a resize then would redraw the whole chart for
 * nothing, so it waits for a size the chart does not have. `before` runs
 * ahead of each redraw, for what the chart's option takes from its size.
 */
export function redrawOnResize(
  chart: ReturnType<typeof echarts.init>,
  element: HTMLElement,
  before?: () => void,
): ResizeObserver {
  const observer = new ResizeObserver(() => {
    if (
      element.clientWidth === chart.getWidth() &&
      element.clientHeight === chart.getHeight()
    )
      return;
    before?.();
    chart.resize();
  });
  observer.observe(element);
  return observer;
}
