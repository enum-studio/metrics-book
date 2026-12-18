import type { Goal, Goals, GoalsSearch } from "./data";

/**
 * The order of the Goals table's rows. The API orders the same rows the same
 * way for `mb goals show --sort` and MCP `get_goals`
 * (apps/api/src/services/goals-order.ts); change one and change the other.
 *
 * A sort applies within each level: sibling goals among themselves, the rows
 * of one split among themselves. A parent keeps its children. A level whose
 * numbers are not in one unit (a count beside a rate) keeps the plan's order
 * for a sort by a number; the name and the pace, which is a ratio, always
 * sort. A row with no value comes last in both directions, and ties keep the
 * order the plan gave. A goal the reader may not read numbers for counts as
 * having none, whatever its plan says. A split's rows sort by the name shown
 * for the value, as the API does.
 */
export type Sort = NonNullable<GoalsSearch["sort"]>;
export type Direction = NonNullable<GoalsSearch["direction"]>;
export type Gap = NonNullable<GoalsSearch["gap"]>;
export const SORTS: readonly Sort[] = [
  "name",
  "so_far",
  "target",
  "progress",
  "landing",
];
export type SplitSort = NonNullable<Goals["plan"]["split_sort"]>;

/** How rows are ordered: a column and a way, or "worst_first" for a plan's `gap`. */
export type Order = {
  by: Sort | "gap";
  direction: Direction | "worst_first";
  gap: Gap;
};

/** The numbers of one row, whether it is a goal or a split's value. */
type Row = Pick<Goal, "so_far" | "target_to_date" | "pace" | "gap" | "landing">;
type Item = {
  name: string;
  numbers: Row;
  /** A level goal's target shows as its level. */
  level: string | null;
  direction: Goal["metric"]["direction"];
  /** What the numbers are measured in; two items compare only when it is the same. */
  unit: string;
  /** The reader may not read this goal's numbers: it sorts as having none. */
  unavailable: boolean;
};

const number = (value: string | null | undefined) =>
  value === null || value === undefined ? null : Number(value);

/** How far behind its target a reading is: the larger, the worse. */
const behind = (direction: Item["direction"], off: number) =>
  direction === "higher_is_better"
    ? -off
    : direction === "lower_is_better"
      ? off
      : Math.abs(off);

function valueOf(item: Item, order: Order): number | null {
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
      if (reading === null) return null;
      if (order.by === "progress") return reading;
      return behind(
        item.direction,
        order.gap === "absolute" ? reading : reading - 1,
      );
    }
  }
}

/** Whether the rows of one level can be told apart by this order, like with like. */
function comparable(items: Item[], order: Order) {
  if (order.by === "name") return true;
  if (
    (order.by === "progress" || order.by === "gap") &&
    order.gap === "percent"
  )
    return true;
  return new Set(items.map((item) => item.unit)).size <= 1;
}

const describeGoal = (goal: Goal): Item => ({
  name: goal.metric.label ?? goal.metric.name,
  numbers: goal,
  level: goal.target.kind === "level" ? goal.target.level : null,
  direction: goal.metric.direction,
  unit: `${goal.metric.unit ?? ""}|${goal.metric.format ?? ""}`,
  unavailable: goal.unavailable,
});

function ordered<T>(
  rows: readonly T[],
  describe: (row: T) => Item,
  order: Order,
): readonly T[] {
  const items = rows.map((row, index) => ({
    row,
    index,
    item: describe(row),
  }));
  if (
    !comparable(
      items.map(({ item }) => item),
      order,
    )
  )
    return rows;
  const sign = order.direction === "desc" ? -1 : 1;
  return items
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
      return (
        (order.direction === "worst_first" ? y - x : sign * (x - y)) ||
        a.index - b.index
      );
    })
    .map(({ row }) => row);
}

/** Sibling goals in the order asked for; their children are ordered where they are drawn. */
export const orderGoals = (goals: readonly Goal[], order: Order | null) =>
  order === null ? goals : ordered(goals, describeGoal, order);

/** The rows of one goal's split, in the order asked for. */
export function orderSplit<T extends Row & { value: string }>(
  goal: Goal,
  rows: readonly T[],
  order: Order | null,
  name: (row: T) => string = (row) => row.value,
) {
  if (order === null) return rows;
  const parent = describeGoal(goal);
  return ordered(
    rows,
    (row) => ({ ...parent, name: name(row), numbers: row, level: null }),
    order,
  );
}

/**
 * The orders in force: the reader's own sort for every level, else the plan's
 * `split_sort` for the splits alone, else the order the plan lists.
 */
export function orders(
  search: Pick<GoalsSearch, "sort" | "direction">,
  split: SplitSort | null | undefined,
  gap: Gap,
): { goals: Order | null; splits: Order | null } {
  if (search.sort !== undefined) {
    const order: Order = {
      by: search.sort,
      direction: search.direction ?? "asc",
      gap,
    };
    return { goals: order, splits: order };
  }
  if (split === undefined || split === null)
    return { goals: null, splits: null };
  return {
    goals: null,
    splits: {
      by: split,
      direction:
        split === "name" ? "asc" : split === "so_far" ? "desc" : "worst_first",
      gap,
    },
  };
}

/** Whether a sort by a number leaves some level in the plan's order, as it mixes units. */
export function leavesALevel(
  goals: readonly Goal[],
  order: Order | null,
): boolean {
  if (order === null) return false;
  const unitless =
    order.by === "name" ||
    ((order.by === "progress" || order.by === "gap") &&
      order.gap === "percent");
  if (unitless) return false;
  const mixed = (level: readonly Goal[]): boolean =>
    new Set(level.map((goal) => describeGoal(goal).unit)).size > 1 ||
    level.some((goal) => mixed(goal.children));
  return mixed(goals);
}

/** The next click on a column: ascending, then descending, then the plan's order. */
export function clicked(
  column: Sort,
  search: Pick<GoalsSearch, "sort" | "direction">,
): Pick<GoalsSearch, "sort" | "direction"> {
  // Ascending is what the address leaves out.
  if (search.sort !== column) return { sort: column, direction: undefined };
  if ((search.direction ?? "asc") === "asc")
    return { sort: column, direction: "desc" };
  return { sort: undefined, direction: undefined };
}
