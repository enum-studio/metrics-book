/**
 * The end of a line: its last point with a value carries a dot and the value
 * written beside it. Where a line has several, the labels must not overlap,
 * so this decides which are written and how far each moves from its dot.
 */

/** The last index of `values` that holds a value, or -1 where none does. */
export function lastValueAt(values: readonly (number | null)[]): number {
  for (let at = values.length - 1; at >= 0; at -= 1)
    if (values[at] != null) return at;
  return -1;
}

/** The categories a zoomed chart shows, first to last, as indexes. */
export type ZoomWindow = { first: number; last: number };

/**
 * The window a datazoom event leaves a chart of `points` categories showing.
 * A drag names the window's first and last point (startValue, endValue), and
 * Reset zoom percentages (start, end). Null when the event names neither.
 */
export function zoomWindow(event: unknown, points: number): ZoomWindow | null {
  const batch: unknown =
    typeof event === "object" && event !== null
      ? Reflect.get(event, "batch")
      : undefined;
  const entries: unknown[] = Array.isArray(batch)
    ? (batch as unknown[])
    : [event];
  const last = points - 1;
  for (const each of entries.reverse()) {
    if (typeof each !== "object" || each === null) continue;
    const number = (key: string) => {
      const value: unknown = Reflect.get(each, key);
      return typeof value === "number" && Number.isFinite(value) ? value : null;
    };
    const startValue = number("startValue");
    const endValue = number("endValue");
    if (startValue !== null && endValue !== null)
      return {
        first: Math.max(0, Math.ceil(startValue)),
        last: Math.min(last, Math.floor(endValue)),
      };
    const start = number("start");
    const end = number("end");
    if (start !== null && end !== null)
      return {
        first: Math.max(0, Math.ceil((start / 100) * last)),
        last: Math.min(last, Math.floor((end / 100) * last)),
      };
  }
  return null;
}

/** One line's end as the plot draws it. */
export type End = {
  /** The dot's height in px from the top of the chart. */
  y: number;
  /** The words beside it, for a comparison or a plan: the quieter ones. */
  quiet: boolean;
  /** Whether the line is shown: a line the legend hides takes no room. */
  shown: boolean;
};

/**
 * How far, in px, each end's label sits from its dot's height, or null where
 * the label is not written. A label is one `lineHeight` tall and two must be
 * at least that far apart. Labels that are too close spread out from their
 * mean, and a label moves at most `reach` from its dot, so it still reads
 * against it. When the spread would go further, the quietest label goes: the
 * comparisons and plans first, then the later lines; the first line is never
 * dropped. A label also stays inside the chart, between `top` and `bottom`.
 */
export function placeEnds(
  ends: readonly End[],
  lineHeight: number,
  reach: number,
  { top, bottom }: { top: number; bottom: number },
): (number | null)[] {
  // The order labels are kept in: the first line, then the lines, then the
  // quiet ones, each group in the order it was given.
  const keepOrder = ends
    .map((end, index) => ({ end, index }))
    .filter(({ end }) => end.shown)
    .sort(
      (a, b) =>
        Number(a.index !== 0) - Number(b.index !== 0) ||
        Number(a.end.quiet) - Number(b.end.quiet) ||
        a.index - b.index,
    )
    .map(({ index }) => index);
  const dropped = new Set<number>();
  for (;;) {
    const kept = keepOrder.filter((index) => !dropped.has(index));
    const offsets = spread(
      kept.map((index) => ends[index]?.y ?? 0),
      lineHeight,
      top + lineHeight / 2,
      bottom - lineHeight / 2,
    );
    const worst = offsets.reduce(
      (most, offset, at) =>
        Math.abs(offset) > Math.abs(offsets[most] ?? 0) ? at : most,
      0,
    );
    const lost = kept.length > 1 ? kept.at(-1) : undefined;
    if (Math.abs(offsets[worst] ?? 0) <= reach || lost === undefined)
      return ends.map((_, index) => {
        const at = kept.indexOf(index);
        return at < 0 ? null : (offsets[at] ?? 0);
      });
    dropped.add(lost);
  }
}

/**
 * The offsets that put labels at `ys` at least `gap` apart: clusters of
 * labels that are too close take the arrangement that keeps their mean, and a
 * cluster pushed against `low` or `high` stays inside them.
 */
function spread(
  ys: readonly number[],
  gap: number,
  low: number,
  high: number,
): number[] {
  const order = ys
    .map((_, index) => index)
    .sort((a, b) => (ys[a] ?? 0) - (ys[b] ?? 0));
  const sorted = order.map((index) => ys[index] ?? 0);
  // A block is a run of labels one `gap` apart, the first one at `at`.
  type Block = { from: number; count: number; at: number };
  const settle = (from: number, count: number): Block => {
    let sum = 0;
    for (let k = 0; k < count; k += 1) sum += (sorted[from + k] ?? 0) - k * gap;
    const most = high - (count - 1) * gap;
    return { from, count, at: Math.max(low, Math.min(sum / count, most)) };
  };
  const blocks: Block[] = [];
  for (let position = 0; position < sorted.length; position += 1) {
    blocks.push(settle(position, 1));
    for (;;) {
      const last = blocks.at(-1);
      const before = blocks.at(-2);
      if (last === undefined || before === undefined) break;
      if (before.at + before.count * gap <= last.at) break;
      blocks.length -= 2;
      blocks.push(settle(before.from, before.count + last.count));
    }
  }
  const offsets = new Array<number>(ys.length).fill(0);
  for (const block of blocks)
    for (let k = 0; k < block.count; k += 1) {
      const index = order[block.from + k];
      if (index !== undefined)
        offsets[index] = block.at + k * gap - (ys[index] ?? 0);
    }
  return offsets;
}
