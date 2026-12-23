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
};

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
  for (const { from, to, active, cardinality, direction } of relationships) {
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
  // right for every measure; from the rents back to the days it lists.
  for (const { name, models, active } of uncatalogued) {
    if (!active) continue;
    const [many, one] = models;
    const step = { join: name ?? `${many}-${one}`, interval: true };
    steps.push({ from: one, to: many, ...step, back: false });
    steps.push({ from: many, to: one, ...step, back: true });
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
function waysFrom(source: string, steps: readonly Step[]) {
  const best = new Map<string, Way>([
    [source, { cost: [0, 0, 0], joins: new Set(), lists: new Map() }],
  ]);
  // Settled once a round changes nothing: every step only adds to a cost.
  for (let changed = true; changed;) {
    changed = false;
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
      const joins = union(before.joins, new Set([join]));
      const lists = back ? new Map([[to, joins]]) : before.lists;
      if (order < 0 || known === undefined) {
        best.set(to, { cost, joins, lists });
        changed = true;
        continue;
      }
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

/** The ways of a measure's leaves from every model in `sources`. */
export function listWays(
  leaves: readonly ListedModel[] | undefined,
  sources: ReadonlySet<string>,
): ListWays {
  if (leaves === undefined) return undefined;
  const ways = new Map<string, Set<string>>();
  for (const leaf of leaves) {
    const steps = stepsOf(leaf);
    for (const source of sources)
      for (const [model, joins] of waysFrom(source, steps).get(leaf.model)
        ?.lists ?? []) {
        const key = `${source}\0${model}`;
        const found = ways.get(key) ?? new Set<string>();
        ways.set(key, found.add([...joins].sort().join(" ")));
      }
  }
  return ways;
}

/** Whether one explore answers both right. Unread, nobody knows: undefined. */
export function shareLists(a: ListWays, b: ListWays): boolean | undefined {
  if (a === undefined || b === undefined) return undefined;
  for (const [key, found] of a) {
    const other = b.get(key);
    if (other && new Set([...found, ...other]).size > 1) return false;
  }
  return true;
}

/** What a measure counts by two ways of its own: no explore answers it right. */
export function mixedList(ways: ListWays): string | undefined {
  for (const [key, found] of ways ?? [])
    if (found.size > 1) return key.slice(key.indexOf("\0") + 1);
  return undefined;
}

/**
 * The measures in as few groups as go together, in their order, each group one
 * query. `unread` says what to do with a measure nobody could read: `apart`
 * gives it a query of its own, `together` leaves it where it is.
 */
export function listGroups<T>(
  measures: readonly T[],
  waysOf: (measure: T) => ListWays,
  unread: "apart" | "together",
): T[][] {
  const groups: { measures: T[]; ways: ListWays[] }[] = [];
  for (const measure of measures) {
    const ways = waysOf(measure);
    const group = groups.find((each) =>
      each.ways.every(
        (other) => shareLists(other, ways) ?? unread === "together",
      ),
    );
    if (group) {
      group.measures.push(measure);
      group.ways.push(ways);
    } else groups.push({ measures: [measure], ways: [ways] });
  }
  return groups.map((each) => each.measures);
}

/** The models of `model.field` words in a text, of those the dataset has. */
export function modelsNamed(
  texts: Iterable<string>,
  models: ReadonlySet<string>,
): Set<string> {
  const named = new Set<string>();
  for (const text of texts)
    for (const [, model = ""] of text.matchAll(/\b([a-zA-Z_]\w*)\.[a-zA-Z_]/g))
      if (models.has(model)) named.add(model);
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

/** The conditions a measure writes itself, as in `metric | where(...)`. */
export const measureConditions = (measure: string): string[] =>
  [...measure.matchAll(/\bwhere\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g)].map(
    ([, condition = ""]) => condition,
  );

export type SharedLists =
  /** One measure counts `model` two ways by itself. */
  | { kind: "mixed"; measure: string; model: string }
  /** These groups are each right as a query of their own. */
  | { kind: "apart"; groups: string[][] }
  /** Nobody could read the joins of these, beside others. */
  | { kind: "unread"; measures: string[] }
  | undefined;

/** What one query over these measures would answer wrong, or could. */
export function sharedLists(
  measures: readonly string[],
  waysOf: (measure: string) => ListWays,
): SharedLists {
  const ways = new Map(measures.map((each) => [each, waysOf(each)]));
  for (const [measure, each] of ways) {
    const model = mixedList(each);
    if (model !== undefined) return { kind: "mixed", measure, model };
  }
  const distinct = [...ways.keys()];
  const groups = listGroups(distinct, (each) => ways.get(each), "together");
  if (groups.length > 1) return { kind: "apart", groups };
  const unread = distinct.filter((each) => ways.get(each) === undefined);
  return distinct.length > 1 && unread.length > 0
    ? { kind: "unread", measures: unread }
    : undefined;
}
