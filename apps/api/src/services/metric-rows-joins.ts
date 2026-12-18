import type { RowSchema } from "./catalog.js";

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
   */
  way: (from: string, to: string) => { steps: Step[]; only: boolean } | null;
  /** The one join each field of a model is the key of. */
  from: (field: string) => Step[];
};

export function joinsOf(relationships: RowSchema["relationships"]): Joins {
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
  return {
    from: (field) =>
      steps.filter(({ from }) => `${from.model}.${from.field}` === field),
    way(from, to) {
      const found = new Set<Step>();
      let ways = 0;
      const walk = (model: string, taken: readonly Step[]) => {
        if (model === to) {
          ways++;
          for (const step of taken) found.add(step);
          return;
        }
        const seen = new Set([from, ...taken.map((step) => step.to.model)]);
        for (const step of bySource.get(model) ?? [])
          if (!seen.has(step.to.model)) walk(step.to.model, [...taken, step]);
      };
      walk(from, []);
      return ways === 0 ? null : { steps: [...found], only: ways === 1 };
    },
  };
}
