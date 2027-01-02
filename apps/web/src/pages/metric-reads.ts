import type { PageMetricDescriptors } from "./data";

const known = new WeakMap<PageMetricDescriptors, PageMetricDescriptors>();

/**
 * What a block reads its numbers by: a page's metrics without what a row's menu
 * may lead to. That can come later than the rest (`row_unread`), and a block
 * whose query it keyed would then read its numbers again.
 */
export function readBy(metrics: PageMetricDescriptors): PageMetricDescriptors {
  const kept = known.get(metrics);
  if (kept !== undefined) return kept;
  const read = Object.fromEntries(
    Object.entries(metrics).map(([name, described]) => {
      const metric = { ...described };
      delete metric.row;
      delete metric.row_unread;
      return [name, metric];
    }),
  );
  known.set(metrics, read);
  return read;
}
