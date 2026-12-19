import type { RowSchema } from "./catalog.js";
import type { ModelPair } from "./metric-rows-plan.js";

/**
 * The joins a list of rows may take to another model
 * (docs/specs/2026-12-16-rows-behind-a-number.md, R11). Only a join that finds
 * at most one row each time is one, so none can repeat a row as declared.
 */

/** One join, from the rows' side to the one row it finds. */
export type Step = {
  from: { model: string; field: string };
  to: { model: string; field: string };
  /** A row that finds nothing is lost, as anfra joins a two-way relationship. */
  loses: boolean;
};

export type Joins = {
  /**
   * Every step on any way from one model to another, or null when there is no
   * way. anfra picks the way, so what holds for a list has to hold for all.
   * `only` is false too where a join of `unsure` may lead there, and where the
   * way is `beside` one of `intervals`, which joins the two models of a step.
   */
  way: (
    from: string,
    to: string,
  ) => { steps: Step[]; only: boolean; beside: boolean } | null;
  /** The one join each field of a model is the key of. */
  from: (field: string) => Step[];
};

/**
 * `unsure` are the models of joins anfra may take that the relationships do not
 * tell of, or not as this number takes them. Each may lead both ways.
 * `intervals` are those of interval joins (many_to_many). anfra ranks a way over
 * one below every way without, but takes the first written of one and a join of
 * the same two models. `mb check` decides by the same rule (row_columns.py), and
 * both are held to apps/cli/tests/metric_values/ways.json.
 */
export function joinsOf(
  relationships: RowSchema["relationships"],
  unsure: readonly ModelPair[] = [],
  intervals: readonly ModelPair[] = [],
): Joins {
  const steps = relationships.flatMap(
    ({ from, to, active, cardinality, direction }): Step[] => {
      if (!active) return [];
      const loses = direction !== "one_way";
      return [
        { from, to, loses },
        ...(cardinality === "one_to_one"
          ? [{ from: to, to: from, loses }]
          : []),
      ];
    },
  );
  const bySource = Map.groupBy(steps, (step) => step.from.model);
  const beside = Map.groupBy(
    unsure.flatMap(([a, b]) => [
      { from: a, to: b },
      { from: b, to: a },
    ]),
    (pair) => pair.from,
  );
  /** Whether a way over a join of `unsure` leads from one model to another. */
  const strays = (from: string, to: string): boolean => {
    if (unsure.length === 0) return false;
    const walk = (
      model: string,
      strayed: boolean,
      seen: ReadonlySet<string>,
    ): boolean => {
      if (model === to) return strayed;
      const on = (next: string, off: boolean) =>
        !seen.has(next) && walk(next, strayed || off, new Set([...seen, next]));
      return (
        (beside.get(model) ?? []).some((pair) => on(pair.to, true)) ||
        (bySource.get(model) ?? []).some((step) => on(step.to.model, false))
      );
    };
    return walk(from, false, new Set([from]));
  };
  const besideInterval = ({ from, to }: Step) =>
    intervals.some(
      (pair) => pair.includes(from.model) && pair.includes(to.model),
    );
  return {
    from: (field) =>
      steps.filter(({ from }) => `${from.model}.${from.field}` === field),
    way(from, to) {
      const found = new Set<Step>();
      let ways = 0;
      const walk = (
        model: string,
        taken: readonly Step[],
        seen: ReadonlySet<string>,
      ) => {
        if (model === to) {
          ways++;
          for (const step of taken) found.add(step);
          return;
        }
        for (const step of bySource.get(model) ?? [])
          if (!seen.has(step.to.model))
            walk(
              step.to.model,
              [...taken, step],
              new Set([...seen, step.to.model]),
            );
      };
      walk(from, [], new Set([from]));
      if (ways === 0) return null;
      const beside = [...found].some(besideInterval);
      return {
        steps: [...found],
        only: ways === 1 && !beside && !strays(from, to),
        beside,
      };
    },
  };
}
