import type {
  GoalDirection,
  GoalNode,
  GoalsAnswer,
  TargetGap,
} from "./goals-shapes.js";

/**
 * The order of the rows of a goals answer. The Goals page (apps/web/src/goals/
 * order.ts) applies the same rule to the same rows in the browser; change one
 * and change the other.
 *
 * A sort applies within each level: sibling goals among themselves, the rows
 * of one split among themselves. A parent keeps its children. A level whose
 * numbers are not in one unit (a count beside a rate) keeps its own order for
 * a sort by a number; the name and the pace, which is a ratio, always sort.
 * A row with no value comes last in both directions, and ties keep the order
 * the plan gave. A goal the reader may not read numbers for counts as having
 * none, whatever its plan says. A split's rows sort by the name the reader is
 * shown for the value, where the project names them.
 */
export const GOAL_SORTS = [
  "name",
  "so_far",
  "target",
  "progress",
  "landing",
] as const;
export type GoalSort = (typeof GOAL_SORTS)[number];
/** Where a plan opens its splits: by name, by size, or the furthest behind first. */
export const SPLIT_SORTS = ["name", "so_far", "gap"] as const;
export type SplitSort = (typeof SPLIT_SORTS)[number];
export type GoalOrder = {
  by: GoalSort | "gap";
  direction: "asc" | "desc" | "worst_first";
  /** What progress reads: the pace for percent, the gap in the metric's own unit for absolute. */
  gap: TargetGap;
  source: "request" | "plan";
};

type Numbers = Pick<
  GoalNode,
  "so_far" | "target_to_date" | "pace" | "gap" | "landing"
>;
type Item = {
  name: string;
  numbers: Numbers;
  /** A level goal's target shows as its level. */
  level: string | null;
  direction: GoalDirection;
  /** What the numbers are measured in; two items compare only when it is the same. */
  unit: string;
  /** The reader may not read this goal's numbers: it sorts as having none. */
  unavailable: boolean;
};

const number = (value: string | null | undefined) =>
  value === null || value === undefined ? null : Number(value);

function valueOf(item: Item, order: GoalOrder): number | null {
  const { numbers } = item;
  if (item.unavailable) return null;
  switch (order.by) {
    case "so_far":
      return number(numbers.so_far);
    case "target":
      return number(item.level ?? numbers.target_to_date);
    case "landing":
      return number(numbers.landing);
    case "name":
      return null;
    case "progress":
    case "gap": {
      const reading =
        order.gap === "absolute" ? number(numbers.gap) : number(numbers.pace);
      return reading === null
        ? null
        : order.by === "progress"
          ? reading
          : behind(
              item.direction,
              order.gap === "absolute" ? reading : reading - 1,
            );
    }
  }
}

/** How far behind its target a reading is: the larger, the worse. */
function behind(direction: GoalDirection, off: number) {
  return direction === "higher_is_better"
    ? -off
    : direction === "lower_is_better"
      ? off
      : Math.abs(off);
}

function comparable(items: Item[], order: GoalOrder) {
  if (order.by === "name") return true;
  if (
    (order.by === "progress" || order.by === "gap") &&
    order.gap === "percent"
  )
    return true;
  return new Set(items.map((item) => item.unit)).size <= 1;
}

function ordered<T>(
  rows: T[],
  describe: (row: T) => Item,
  order: GoalOrder,
): T[] {
  const items = rows.map((row) => ({ row, item: describe(row) }));
  if (
    !comparable(
      items.map(({ item }) => item),
      order,
    )
  )
    return rows;
  const sign = order.direction === "asc" ? 1 : -1;
  return items
    .map((entry, index) => ({ ...entry, index }))
    .sort((a, b) => {
      if (order.by === "name")
        return (
          sign * a.item.name.localeCompare(b.item.name, "en") ||
          a.index - b.index
        );
      const x = valueOf(a.item, order);
      const y = valueOf(b.item, order);
      if (x === null || y === null)
        return (x === null ? 1 : 0) - (y === null ? 1 : 0) || a.index - b.index;
      // Worst first is the largest "behind"; the rest read as the arrow does.
      return (
        (order.direction === "worst_first" ? y - x : sign * (x - y)) ||
        a.index - b.index
      );
    })
    .map(({ row }) => row);
}

const describeGoal = (goal: GoalNode): Item => ({
  name: goal.metric.label ?? goal.metric.name,
  numbers: goal,
  level: goal.target.kind === "level" ? goal.target.level : null,
  direction: goal.metric.direction,
  unit: `${goal.metric.unit ?? ""}|${goal.metric.format ?? ""}`,
  unavailable: goal.unavailable,
});

/**
 * The answer's rows in the order asked for; the rows themselves are not
 * changed. `shown` is the name the reader sees for a value of a split's field.
 */
export function orderGoals(
  answer: Pick<GoalsAnswer, "tree" | "guardrails" | "splits">,
  order: GoalOrder,
  shown: (value: string, field: string | undefined) => string = (value) =>
    value,
): Pick<GoalsAnswer, "tree" | "guardrails" | "splits"> {
  const byKey = new Map<string, GoalNode>();
  const level = (goals: GoalNode[]): GoalNode[] =>
    ordered(goals, describeGoal, order).map((goal) => {
      byKey.set(goal.metric.key, goal);
      return { ...goal, children: level(goal.children) };
    });
  // A plan's split_sort opens the splits only; goals keep the plan's order.
  const goals = order.source === "request";
  const tree = goals ? level(answer.tree) : answer.tree;
  const guardrails = goals ? level(answer.guardrails) : answer.guardrails;
  if (!goals) {
    const visit = (nodes: GoalNode[]) => {
      for (const node of nodes) {
        byKey.set(node.metric.key, node);
        visit(node.children);
      }
    };
    visit(tree);
    visit(guardrails);
  }
  return {
    tree,
    guardrails,
    splits: answer.splits.map((split) => {
      const parent = byKey.get(split.metric);
      if (parent === undefined) return split;
      const described = describeGoal(parent);
      return {
        ...split,
        rows: ordered(
          split.rows,
          (row) => ({
            ...described,
            name: shown(row.value, split.field),
            numbers: row,
            level: null,
          }),
          order,
        ),
      };
    }),
  };
}

/** What a plan's `split_sort` asks for, as an order. */
export function planOrder(sort: SplitSort, gap: TargetGap): GoalOrder {
  return {
    by: sort,
    direction:
      sort === "name" ? "asc" : sort === "so_far" ? "desc" : "worst_first",
    gap,
    source: "plan",
  };
}
