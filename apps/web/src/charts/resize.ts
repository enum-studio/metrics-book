import type { echarts } from "./echarts";

/**
 * Redraws `chart` when its element changes size. A ResizeObserver reports
 * the element's size once as it starts observing, which is the size the
 * chart was just drawn at; a resize then would redraw the whole chart for
 * nothing, so it waits for a size the chart does not have.
 */
export function redrawOnResize(
  chart: ReturnType<typeof echarts.init>,
  element: HTMLElement,
): ResizeObserver {
  const observer = new ResizeObserver(() => {
    if (
      element.clientWidth === chart.getWidth() &&
      element.clientHeight === chart.getHeight()
    )
      return;
    chart.resize();
  });
  observer.observe(element);
  return observer;
}
