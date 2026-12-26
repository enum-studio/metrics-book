import { z } from "zod";
import { byUrgency, isSettled, upToDateAt } from "./catalog-data-freshness.js";
import { dataFreshness, type DataFreshness } from "./catalog-shapes.js";

/**
 * An input is behind when it has brought no rows in this many hours, and its
 * source has not answered in that time that it has none (upToDateAt). One constant
 * for every source until sources declare their own
 * (docs/specs/2026-11-30-web-polish-port.md, D4).
 */
export const INPUT_BEHIND_HOURS = 36;
const INPUT_LIMIT = 24;

/** get_metric's data_freshness, merged over a page's metrics, with `behind` per input. */
export const pageDataFreshness = dataFreshness.extend({
  inputs: z.array(
    dataFreshness.shape.inputs.element.extend({ behind: z.boolean() }),
  ),
});
export type PageDataFreshness = z.infer<typeof pageDataFreshness>;

const time = (value: string | null) =>
  value === null ? Number.NEGATIVE_INFINITY : Date.parse(value);

/**
 * Merges the freshness of each metric the viewer may see on a page. The page
 * runs through its oldest build, and an unknown build of any metric makes it
 * unknown. An input of unknown age counts as behind, and a frozen one
 * with a load date never does. Undefined when no metric has freshness evidence.
 */
export function mergePageFreshness(
  metrics: readonly string[],
  found: ReadonlyMap<string, DataFreshness>,
  now: number,
): PageDataFreshness | undefined {
  const known = metrics.flatMap((id) => {
    const evidence = found.get(id);
    return evidence === undefined ? [] : [evidence];
  });
  if (known.length === 0) return undefined;
  const inputs = new Map<string, DataFreshness["inputs"][number]>();
  for (const { inputs: each } of known)
    for (const input of each) {
      const seen = inputs.get(input.node_id);
      if (
        seen === undefined ||
        time(upToDateAt(input)) < time(upToDateAt(seen))
      )
        inputs.set(input.node_id, input);
    }
  const ordered = [...inputs.values()].sort(byUrgency);
  const builds = known.map(({ transformed_at }) => transformed_at);
  const behindBefore = now - INPUT_BEHIND_HOURS * 3_600_000;
  return pageDataFreshness.parse({
    transformed_at:
      known.length < metrics.length || builds.includes(null)
        ? null
        : (builds.sort((left, right) => time(left) - time(right))[0] ?? null),
    inputs: ordered.slice(0, INPUT_LIMIT).map((input) => ({
      ...input,
      behind: time(upToDateAt(input)) < behindBefore && !isSettled(input),
    })),
    complete:
      known.length === metrics.length &&
      known.every(({ complete }) => complete) &&
      ordered.length <= INPUT_LIMIT,
    ...(known.some(({ live_input_withheld }) => live_input_withheld) && {
      live_input_withheld: true,
    }),
  });
}
