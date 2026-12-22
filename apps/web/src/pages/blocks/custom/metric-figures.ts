import { numberKind } from "@metrics-book/charts/page-queries";
import { drawnRefsOf, type DrawnRef } from "@metrics-book/charts/drawn-refs";
import {
  changeText,
  formatDifference,
  isDecimal,
  percentFormat,
  pointsText,
  relativeChange,
  type NumberBrand,
} from "@metrics-book/charts";
import {
  changeArrow,
  judgeChange,
  type Direction,
} from "../../../charts/change";
import { readable } from "../../../shell/text";
import type { PageDrawnMetrics } from "../../data";
import { directionOfTag } from "../data";
import type { DrawnFigures, MetricChange, MetricFigure } from "../drawn-marks";

/**
 * What a drawing may read of a metric the semantic layer already defines: its
 * name (in full, and short where there is a short name), first sentence,
 * number format, and what kind of number it is (unit, rollup, direction,
 * whether groups add up), in the words a table column reads. Nothing is
 * declared again in a page file: a block names a metric and this follows.
 *
 * It comes with the page read, for every block kind, a custom block's own
 * datasets included, and for every reader and place (the screen, an export, a
 * stored preview). A metric this reader may not see has no entry, so a
 * drawing's question answers undefined. Never given: the formula, the AQL,
 * the metric's owners or its policy tags. A frame is untrusted code.
 */

/**
 * Which of the metrics a block holds a name means: the key (`dataset.metric`)
 * of the one, undefined for a name that is not a plain metric name or that no
 * metric answers to, and an error for a bare name that two datasets share.
 * The one rule. The frame runs this function's own source, so it names
 * nothing from outside it.
 */
export function resolveMetricKey(
  keys: readonly string[],
  name: unknown,
): string | undefined {
  const asked = typeof name === "string" ? name : "";
  if (
    asked.length > 120 ||
    !/^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)?$/u.test(asked)
  )
    return undefined;
  if (asked.includes(".")) return keys.includes(asked) ? asked : undefined;
  const found = keys.filter((key) => key.slice(key.indexOf(".") + 1) === asked);
  if (found.length > 1)
    throw new Error(
      `${asked} is in more than one dataset: ask for ${found.join(" or ")}`,
    );
  return found[0];
}

/** The rule's source, for the frame to run. */
export const resolveMetricSource = () => resolveMetricKey.toString();

/**
 * What a block's drawing is told, from the page's drawn metrics: the metrics
 * the block names (`refs`). Each is under its
 * `dataset.metric` key; a name that only one of them answers to is under its
 * bare name too, so `mb.format` and `mb.meaning` read it as the data names it.
 */
export function figuresOfDrawn(
  items: PageDrawnMetrics | undefined,
  refs: readonly DrawnRef[],
): { formats: Record<string, string | null> } & Required<
  Omit<DrawnFigures, "formats">
> {
  const formats: Record<string, string | null> = {};
  const meanings: Record<string, { name: string; text: string }> = {};
  const metrics: Record<string, MetricFigure> = {};
  if (items === undefined) return { formats, meanings, metrics };
  const keys = new Set<string>();
  for (const { dataset, metric } of refs) {
    const key = `${dataset}.${metric}`;
    if (Object.hasOwn(items, key)) keys.add(key);
  }
  const bare = new Map<string, number>();
  for (const key of keys) {
    const name = key.slice(key.indexOf(".") + 1);
    bare.set(name, (bare.get(name) ?? 0) + 1);
  }
  for (const key of keys) {
    const item = items[key];
    if (item === undefined) continue;
    const dot = key.indexOf(".");
    const dataset = key.slice(0, dot);
    const metric = key.slice(dot + 1);
    const name = item.label ?? readable(metric);
    metrics[key] = {
      name,
      short_name: item.short_name ?? null,
      dataset,
      text: item.text,
      format: item.format,
      ...numberKind(item.tags),
    };
    for (const as of bare.get(metric) === 1 ? [key, metric] : [key]) {
      formats[as] = item.format;
      if (item.text !== "") meanings[as] = { name, text: item.text };
    }
  }
  return { formats, meanings, metrics };
}

/** A number as a query answers it: a number, or the decimal text of one (`"120.50"`, `"8.5e-05"`). */
const numeric = (value: unknown): number | undefined => {
  const number =
    typeof value === "number"
      ? value
      : typeof value === "string" && isDecimal(value.trim())
        ? Number(value)
        : Number.NaN;
  return Number.isFinite(number) ? number : undefined;
};

/**
 * A change as a table writes it, for a drawing: a rate changes in points,
 * anything else in a share of the comparison (or, asked `as: "number"`, in its
 * own unit); a change that rounds to zero at the shown precision is flat; and
 * better or worse follows the metric's direction. The same calls as the
 * table's Change, so a drawing and a table never disagree.
 */
export function changeOf(
  figure: Pick<MetricFigure, "format" | "direction">,
  value: unknown,
  base: unknown,
  as: "percent" | "number",
  brand: NumberBrand,
): MetricChange | undefined {
  const [now, before] = [numeric(value), numeric(base)];
  if (now === undefined || before === undefined) return undefined;
  const points = percentFormat(figure.format);
  const change =
    points || as === "number" ? now - before : relativeChange(now, before);
  if (change === null) return undefined;
  return describeChange(
    { format: figure.format, direction: directionOfTag(figure.direction) },
    change,
    as,
    brand,
  );
}

/**
 * A change already worked out, as the table writes it: what `changeOf` ends
 * with, and what a table gives each row so a drawing never judges one cell by
 * cell. `change` is a share of the comparison, a difference, or points of a
 * rate, as the table's change column holds it.
 */
export function describeChange(
  figure: { format: string | null; direction: Direction },
  change: number,
  as: "percent" | "number",
  brand: NumberBrand,
): MetricChange {
  const points = percentFormat(figure.format);
  const relative = !points && as === "percent" ? change : null;
  const result = judgeChange({
    change,
    relative,
    points,
    format: figure.format,
    direction: figure.direction,
    brand,
  });
  const signed = { ...brand, signDisplay: "exceptZero" } as const;
  return {
    change,
    text: points
      ? pointsText(change, figure.format, signed)
      : relative !== null
        ? changeText(change, brand)
        : formatDifference(change, figure.format, signed),
    arrow: changeArrow(change, result).trim(),
    tone: result === "better" || result === "worse" ? result : "neither",
    flat: result === "flat",
  };
}

/**
 * The figures a block's drawing is handed, from what the page read described:
 * the metrics the block itself names, chosen by the one function the server
 * selected them with (`drawnRefsOf`). A block that names none is told of none,
 * and a metric another block named is not given to this one.
 */
export function figuresOfBlock(
  kind: string,
  inputs: Readonly<Record<string, unknown>>,
  drawn: PageDrawnMetrics | undefined,
): ReturnType<typeof figuresOfDrawn> {
  return figuresOfDrawn(drawn, drawnRefsOf(kind, inputs));
}

/**
 * Whether the host can name exactly the number a drawing shows for a metric,
 * to open the rows behind it: the number of the page's own filters and period.
 * Undefined when the block limits that figure itself (a `where` on its metric
 * entry, as `drawnRefsOf` reads it), so the rows would be those of another
 * number. `period: false` says the drawing sets its own days, so the number is
 * only named by the days the script gives. Wrong rows are worse than none.
 */
export function rowsScopeOf(
  kind: string,
  inputs: Readonly<Record<string, unknown>>,
  key: string,
): { period: boolean } | undefined {
  const ref = drawnRefsOf(kind, inputs).find(
    ({ dataset, metric }) => `${dataset}.${metric}` === key,
  );
  if (ref?.limited === true) return undefined;
  return { period: inputs.period !== false };
}
