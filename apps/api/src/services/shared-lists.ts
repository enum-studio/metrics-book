import { fieldFilters, type QueryTransforms } from "../semantic/query-input.js";
import type { UncataloguedJoinState } from "./catalog-shapes.js";
import type { JoinState } from "./dataset-joins.js";

// Two measures of one explore may count the same thing, such as days or shops,
// and reach it by different joins. anfra 0.28.0 works out once which of them a
// filter or a breakdown leaves, by the first measure's joins, and uses that for
// both, so the second answers a wrong number without a warning. It does so
// only where the filter goes back across a fact to get there: a filter that
// goes from the one side to the many is right for every measure
// (docs/decisions/semantic.md, "Measures that count the same thing by
// different joins"). These functions say which measures may share an explore.

/** A model a measure reads, and the joins that are on for it (`metricLeaves`). */
export type ListedModel = {
  model: string;
  relationships: readonly JoinState[];
  uncatalogued: readonly UncataloguedJoinState[];
  /** The fields whose filters and breakdowns do not reach it (`of_all`). */
  excluded: ReadonlySet<string>;
  /** The models whose fields conditions around it name, as in `metric | where(...)`. */
  narrowed?: ReadonlySet<string>;
};

/** The work left for one query's check: past it nobody can tell. */
export class WorkBudget {
  constructor(private left: number) {}
  spend(steps: number) {
    this.left -= steps;
    if (this.left < 0) throw new WorkSpent();
  }
}
export class WorkSpent extends Error {}

/**
 * How a measure reaches what it counts: for each model a filter or breakdown
 * names, each model anfra lists on the way, with the joins up to there. A
 * measure that needs no list has none, and stands beside any other. Undefined
 * for a measure whose definition cannot be read.
 */
export type ListWays = ReadonlyMap<string, ReadonlySet<string>> | undefined;

type Step = {
  from: string;
  to: string;
  join: string;
  back: boolean;
  /** Over a join of many rows to many, such as a rent in force on a day. */
  interval: boolean;
};

function stepsOf({ relationships, uncatalogued }: ListedModel): Step[] {
  const steps: Step[] = [];
  /** The models some join names as its one side, on or off. */
  const ones = new Set<string>();
  for (const { from, to, active, cardinality, direction } of relationships) {
    if (cardinality === "many_to_one") ones.add(to.model);
    if (!active) continue;
    const join = `${from.model}.${from.field}>${to.model}.${to.field}`;
    const step = { join, interval: false };
    steps.push({ from: to.model, to: from.model, ...step, back: false });
    if (direction === "two_way")
      steps.push({
        from: from.model,
        to: to.model,
        ...step,
        back: cardinality === "many_to_one",
      });
  }
  // A join the catalog has no relationship for, such as a rent in force on a
  // day, matches many rows on both sides. From the day to the rents it is
  // right for every measure; from the rents back to the days it lists. Which
  // side is written first says nothing, so the day is the side that other
  // joins name as their one; where that does not tell, both ways list.
  for (const { name, models, active } of uncatalogued) {
    if (!active) continue;
    const [a, b] = models;
    const step = { join: name ?? [a, b].sort().join("-"), interval: true };
    const [oneA, oneB] = [ones.has(a), ones.has(b)];
    steps.push({ from: a, to: b, ...step, back: oneB || !oneA });
    steps.push({ from: b, to: a, ...step, back: oneA || !oneB });
  }
  return steps;
}

type Cost = readonly [intervals: number, back: number, length: number];
const cheaper = (a: Cost, b: Cost) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

type Way = {
  cost: Cost;
  joins: ReadonlySet<string>;
  /** What anfra lists on this way: the model the last step back lands on, and the joins up to there. */
  lists: ReadonlyMap<string, ReadonlySet<string>>;
};

/** `a` with what it lacks of `b`; `a` itself where it lacks nothing. */
function union<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): ReadonlySet<T> {
  return [...b].every((each) => a.has(each)) ? a : new Set([...a, ...b]);
}

/**
 * The best way from `source` to each model it reaches. anfra ranks a way over
 * an interval join below every other, and one back across a fact below one that
 * is not; of equally good ways all count, since nothing here says which it takes.
 */
function waysFrom(source: string, steps: readonly Step[], budget: WorkBudget) {
  const best = new Map<string, Way>([
    [source, { cost: [0, 0, 0], joins: new Set(), lists: new Map() }],
  ]);
  // Settled once a round changes nothing: every step only adds to a cost.
  for (let changed = true; changed;) {
    changed = false;
    budget.spend(steps.length);
    for (const { from, to, join, back, interval } of steps) {
      const before = best.get(from);
      if (before === undefined) continue;
      const cost: Cost = [
        before.cost[0] + Number(interval),
        before.cost[1] + Number(back),
        before.cost[2] + 1,
      ];
      const known = best.get(to);
      const order = known === undefined ? -1 : cheaper(cost, known.cost);
      if (order > 0) continue;
      budget.spend(1 + before.joins.size);
      const joins = union(before.joins, new Set([join]));
      const lists = back ? new Map([[to, joins]]) : before.lists;
      if (order < 0 || known === undefined) {
        best.set(to, { cost, joins, lists });
        changed = true;
        continue;
      }
      budget.spend(known.joins.size);
      for (const each of [known.lists, lists])
        for (const path of each.values()) budget.spend(1 + path.size);
      const merged = new Map(known.lists);
      for (const [model, each] of lists)
        merged.set(model, union(merged.get(model) ?? new Set(), each));
      const all = union(known.joins, joins);
      if (
        all === known.joins &&
        [...merged].every(([model, each]) => known.lists.get(model) === each)
      )
        continue;
      best.set(to, { cost, joins: all, lists: merged });
      changed = true;
    }
  }
  return best;
}

/**
 * Reads the ways of one query's measures: `shared` are the fields that narrow
 * or break down all of them, `modelsBehind` the models each one reads. Measures
 * under the same joins are walked once.
 */
export function listReader(
  shared: ReadonlySet<string>,
  modelsBehind: (field: string) => ReadonlySet<string>,
  budget: WorkBudget,
) {
  type Joins = {
    steps: Step[];
    from: Map<string, ReturnType<typeof waysFrom>>;
  };
  budget.spend(4 * shared.size);
  const behind = [...shared].map(
    (field) => [field, modelsBehind(field)] as const,
  );
  let fields = 0;
  for (const [, models] of behind) fields += 1 + models.size;
  // `leafReader` gives leaves whose joins are in one state the same lists.
  const known = new WeakMap<object, WeakMap<object, Joins>>();
  const joinsOf = (leaf: ListedModel) => {
    let inner = known.get(leaf.relationships);
    if (!inner) known.set(leaf.relationships, (inner = new WeakMap()));
    let joins = inner.get(leaf.uncatalogued);
    if (!joins) {
      budget.spend(10 * (leaf.relationships.length + leaf.uncatalogued.length));
      joins = { steps: stepsOf(leaf), from: new Map() };
      inner.set(leaf.uncatalogued, joins);
    }
    return joins;
  };
  /** One text for each set of joins, so that two are compared at a glance. */
  const texts = new Map<string, string>();
  const written = new WeakMap<ReadonlySet<string>, string>();
  const textOf = (path: ReadonlySet<string>) => {
    let text = written.get(path);
    if (text === undefined) {
      budget.spend(10 * path.size);
      const own = [...path].sort().join(" ");
      text = texts.get(own) ?? own;
      texts.set(text, text);
      written.set(path, text);
    }
    return text;
  };
  return (leaves: readonly ListedModel[] | undefined): ListWays => {
    if (leaves === undefined) return undefined;
    const ways = new Map<string, Set<string>>();
    for (const leaf of leaves) {
      const joins = joinsOf(leaf);
      const sources = new Set(leaf.narrowed);
      budget.spend(fields + sources.size);
      for (const [field, models] of behind)
        if (!leaf.excluded.has(field))
          for (const model of models) sources.add(model);
      for (const source of sources) {
        let reached = joins.from.get(source);
        if (!reached) {
          reached = waysFrom(source, joins.steps, budget);
          joins.from.set(source, reached);
        }
        for (const [model, path] of reached.get(leaf.model)?.lists ?? []) {
          budget.spend(1);
          const key = `${source}\0${model}`;
          const found = ways.get(key) ?? new Set<string>();
          ways.set(key, found.add(textOf(path)));
        }
      }
    }
    return ways;
  };
}

/** Whether a measure counts something two ways of its own: no explore answers it right. */
export const mixedLists = (ways: ListWays): boolean =>
  [...(ways?.values() ?? [])].some((found) => found.size > 1);

/**
 * The measures in as few groups as go together, in their order, each group one
 * query. `unread` says what to do with a measure nobody could read: `apart`
 * gives it a query of its own, `together` leaves it where it is.
 */
export function listGroups<T>(
  measures: readonly T[],
  waysOf: (measure: T) => ListWays,
  unread: "apart" | "together",
  budget: WorkBudget,
): T[][] {
  // The members of a group agree on every list, so one entry each stands for all.
  const groups: { measures: T[]; lists: Map<string, string>; open: boolean }[] =
    [];
  for (const measure of measures) {
    const ways = waysOf(measure);
    const alone =
      mixedLists(ways) || (ways === undefined && unread === "apart");
    const lists = [...(ways ?? [])].flatMap(([key, found]) =>
      [...found].map((joins) => [key, joins] as const),
    );
    const group = alone
      ? undefined
      : groups.find((each) => {
          budget.spend(1 + lists.length);
          return (
            each.open &&
            lists.every(
              ([key, joins]) => (each.lists.get(key) ?? joins) === joins,
            )
          );
        });
    if (group) {
      group.measures.push(measure);
      for (const [key, joins] of lists) group.lists.set(key, joins);
    } else
      groups.push({ measures: [measure], lists: new Map(lists), open: !alone });
  }
  return groups.map((each) => each.measures);
}

/** The `model.field` words of texts without quotes, of the models the dataset has. */
export function fieldsNamed(
  texts: Iterable<string>,
  models: Pick<ReadonlySet<string>, "has">,
): Set<string> {
  const named = new Set<string>();
  for (const text of texts)
    for (const [field, model = ""] of text.matchAll(
      /\b([a-zA-Z_]\w*)\.[a-zA-Z_]\w*/g,
    ))
      if (models.has(model)) named.add(field);
  return named;
}

/** What names the fields a query is narrowed by beside its text. */
export const narrowedBy = (
  input: QueryTransforms | undefined,
  rules: readonly { field: string }[] = [],
): string[] => [
  ...fieldFilters({ filters: input?.filters ?? [] }).map(
    ({ filter }) => filter.field,
  ),
  ...(input?.conditions ?? []).map(({ expr }) => expr),
  ...rules.map(({ field }) => field),
];

export type SharedLists =
  /** One measure counts something two ways by itself. */
  | { kind: "mixed"; measure: string }
  /** These groups are each right as a query of their own. */
  | { kind: "apart"; groups: string[][] }
  /** Nobody could read these beside others; none where that is all of them. */
  | { kind: "unread"; measures: string[] }
  | undefined;

/** What one query over these measures would answer wrong, or could. */
export function sharedLists(
  measures: readonly string[],
  waysOf: (measure: string) => ListWays,
  budget: WorkBudget,
): SharedLists {
  const ways = new Map(measures.map((each) => [each, waysOf(each)]));
  for (const [measure, each] of ways)
    if (mixedLists(each)) return { kind: "mixed", measure };
  const distinct = [...ways.keys()];
  const groups = listGroups(
    distinct,
    (each) => ways.get(each),
    "together",
    budget,
  );
  if (groups.length > 1) return { kind: "apart", groups };
  const unread = distinct.filter((each) => ways.get(each) === undefined);
  return distinct.length > 1 && unread.length > 0
    ? { kind: "unread", measures: unread }
    : undefined;
}

/** Sorts a dataset's metrics into queries (`measureGroups` of the query service). */
export type MeasureGroups = (
  dataset: string,
  signal: AbortSignal,
) => Promise<
  (measures: readonly string[], fields: readonly string[]) => string[][]
>;

/** How long a reader waits to learn which figures may share a query. */
export const GROUPS_WAIT_MS = 5_000;

/**
 * Metrics of one dataset, narrowed by `fields`, in the queries that answer them
 * right. All stay together where the lookup fails: the query service checks
 * each query again and refuses one it would answer wrong.
 */
export async function metricsTogether(
  read: MeasureGroups | undefined,
  dataset: string,
  metrics: readonly string[],
  fields: readonly string[],
  stop?: AbortSignal,
): Promise<string[][]> {
  if (read === undefined || new Set(metrics).size < 2) return [[...metrics]];
  const wait = AbortSignal.timeout(GROUPS_WAIT_MS);
  try {
    const sorted = await read(
      dataset,
      stop ? AbortSignal.any([stop, wait]) : wait,
    );
    return sorted(metrics, fields);
  } catch {
    return [[...metrics]];
  }
}
