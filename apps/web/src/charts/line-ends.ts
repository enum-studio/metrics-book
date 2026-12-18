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
  // A copy: the event is ECharts', and the reading is from the last entry.
  const entries: unknown[] = Array.isArray(batch)
    ? [...(batch as unknown[])]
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
  /** Where the label's box starts and ends, in px from the chart's left edge. */
  left: number;
  right: number;
  /** The words beside it, for a comparison or a plan: the quieter ones. */
  quiet: boolean;
  /** Whether the line is shown: a line the legend hides takes no room. */
  shown: boolean;
  /** Whether the label would cover another line's stroke: the dot stays. */
  blocked?: boolean;
};

/** A piece of line as the plot draws it: its two points, in px. */
export type Segment = readonly [number, number, number, number];

/** Whether any of `segments` passes through the box, edges included. */
export function crossesBox(
  segments: readonly Segment[],
  box: { left: number; right: number; top: number; bottom: number },
): boolean {
  return segments.some(([x1, y1, x2, y2]) => {
    // Liang-Barsky: the part of the segment that is inside each side in turn.
    let from = 0;
    let to = 1;
    const dx = x2 - x1;
    const dy = y2 - y1;
    const sides: [number, number][] = [
      [-dx, x1 - box.left],
      [dx, box.right - x1],
      [-dy, y1 - box.top],
      [dy, box.bottom - y1],
    ];
    for (const [step, room] of sides) {
      if (step === 0) {
        if (room < 0) return false;
        continue;
      }
      const at = room / step;
      if (step < 0) from = Math.max(from, at);
      else to = Math.min(to, at);
      if (from > to) return false;
    }
    return true;
  });
}

/**
 * How far, in px, each end's label sits from its dot's height, or null where
 * the label is not written. A label is one `lineHeight` tall, and two labels
 * whose boxes overlap sideways must be at least that far apart; labels that
 * share no width never touch, whatever their heights. Labels that are too
 * close spread out from their mean, and a label moves at most `reach` from
 * its dot, so it still reads against it. When the spread would go further,
 * the quietest label of the group that is furthest out goes: the comparisons
 * and plans first, then the later lines; the first line is never dropped. A
 * label also stays inside the plot, between `top` and `bottom`.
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
    .filter(({ end }) => end.shown && end.blocked !== true)
    .sort(
      (a, b) =>
        Number(a.index !== 0) - Number(b.index !== 0) ||
        Number(a.end.quiet) - Number(b.end.quiet) ||
        a.index - b.index,
    )
    .map(({ index }) => index);
  // Labels that overlap in width share a group, whether directly or through
  // another label.
  const group = new Map<number, number>();
  const root = (index: number): number => {
    const parent = group.get(index) ?? index;
    return parent === index ? index : root(parent);
  };
  for (const a of keepOrder)
    for (const b of keepOrder) {
      const one = ends[a];
      const other = ends[b];
      if (
        a < b &&
        one !== undefined &&
        other !== undefined &&
        one.left < other.right &&
        other.left < one.right
      )
        group.set(root(b), root(a));
    }
  const result: (number | null)[] = ends.map(() => null);
  for (const head of new Set(keepOrder.map(root))) {
    const members = keepOrder.filter((index) => root(index) === head);
    const dropped = new Set<number>();
    for (;;) {
      const kept = members.filter((index) => !dropped.has(index));
      const { offsets, block } = spread(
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
      // The last of its block in the order kept, the first line apart.
      const lost = kept.findLast(
        (index, at) => block[at] === block[worst] && index !== 0,
      );
      if (Math.abs(offsets[worst] ?? 0) <= reach || lost === undefined) {
        kept.forEach((index, at) => {
          result[index] = offsets[at] ?? 0;
        });
        break;
      }
      dropped.add(lost);
    }
  }
  return result;
}

/**
 * The offsets that put labels at `ys` at least `gap` apart: clusters of
 * labels that are too close take the arrangement that keeps their mean, and a
 * cluster pushed against `low` or `high` stays inside them. `block` numbers
 * the cluster each label belongs to.
 */
function spread(
  ys: readonly number[],
  gap: number,
  low: number,
  high: number,
): { offsets: number[]; block: number[] } {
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
  const block = new Array<number>(ys.length).fill(0);
  blocks.forEach((each, number) => {
    for (let k = 0; k < each.count; k += 1) {
      const index = order[each.from + k];
      if (index !== undefined) {
        offsets[index] = each.at + k * gap - (ys[index] ?? 0);
        block[index] = number;
      }
    }
  });
  return { offsets, block };
}
