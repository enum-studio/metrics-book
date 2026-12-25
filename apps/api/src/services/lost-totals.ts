import { planTree } from "../semantic/plan-syntax.js";
import { WorkBudget } from "./shared-lists.js";

// A breakdown need not split every measure: ad spend by order has one total.
// anfra joins such a total to the first list of rows and then adds the other
// measures' lists with a full join, so a row only a later list holds has no
// total (docs/decisions/semantic.md, "A total the breakdown does not split").
// Which lists there are, and in which order, only anfra knows, so this reads
// the SQL it compiled and says which measures may share the query.

type Node = Record<string, unknown>;
const node = (value: unknown): Node =>
  typeof value === "object" && value !== null ? (value as Node) : {};
const nodes = (value: unknown): Node[] =>
  Array.isArray(value) ? value.map(node) : [];

/** One list of the last select: which breakdowns it has, one bit each. */
type List = {
  splitBy: bigint;
  /** It brings rows of its own: the first list, or one under a full join. */
  adds: boolean;
};
/** Lists by the names their rows go under. */
type Lists = ReadonlyMap<string, List>;

/** The names behind the columns an expression reads, in the order it writes them. */
function readsOf(expression: unknown, budget: WorkBudget): string[] {
  const found: { name: string; at: number }[] = [];
  const stack: unknown[] = [expression];
  while (stack.length > 0) {
    const value = stack.pop();
    if (typeof value !== "object" || value === null) continue;
    budget.spend(1);
    const { fields, location } = node((value as Node).ColumnRef);
    const [name] = nodes(fields).map((each) => node(each.String).sval);
    if (typeof name === "string")
      found.push({ name, at: typeof location === "number" ? location : 0 });
    else stack.push(...(Object.values(value) as unknown[]));
  }
  found.sort((a, b) => a.at - b.at);
  return [...new Set(found.map(({ name }) => name))];
}

/** The lists a from clause joins, or undefined where it holds anything else. */
function joined(from: unknown): Map<string, boolean> | undefined {
  const adds = new Map<string, boolean>();
  const rest = nodes(from)
    .reverse()
    .map((item) => ({ item, full: false }));
  for (let next = rest.pop(); next; next = rest.pop()) {
    if (next.item.JoinExpr !== undefined) {
      const { jointype, larg, rarg } = node(next.item.JoinExpr);
      rest.push(
        { item: node(rarg), full: jointype === "JOIN_FULL" },
        { item: node(larg), full: false },
      );
      continue;
    }
    const { relname, alias } = node(next.item.RangeVar);
    const name = node(alias).aliasname ?? relname;
    if (typeof name !== "string" || adds.has(name)) return undefined;
    adds.set(name, next.full);
  }
  return adds;
}

/** Whether `list` splits by all that `total` does, and by more. */
const finer = (list: List | undefined, total: List) =>
  list !== undefined &&
  (list.splitBy & total.splitBy) === total.splitBy &&
  list.splitBy !== total.splitBy;

/** The order anfra joins the lists of these measures in: one with rows first, then as they are written. */
function orderOf(
  measures: readonly (readonly string[])[],
  lists: Lists,
): string[] {
  const written = [...new Set(measures.flat())];
  const first = written.find((name) => lists.get(name)?.splitBy);
  return first === undefined
    ? written
    : [first, ...written.filter((name) => name !== first)];
}

/**
 * The totals `measure` lacks in some rows when the lists are joined in this
 * order, each with the finer lists that stand before it: only their rows have it.
 */
function lacking(
  measure: readonly string[],
  order: readonly string[],
  lists: Lists,
  budget: WorkBudget,
): Map<string, string> {
  const place = new Map(order.map((name, at) => [name, at]));
  budget.spend(order.length);
  // The last list with rows of its own, for each set of breakdowns.
  const last = new Map<bigint, { list: List; at: number }>();
  for (const [at, name] of order.entries()) {
    const list = lists.get(name);
    if (list?.adds) last.set(list.splitBy, { list, at });
  }
  const found = new Map<string, string>();
  for (const name of measure) {
    const total = lists.get(name);
    const at = place.get(name) ?? 0;
    budget.spend(1 + last.size + measure.length);
    if (
      total === undefined ||
      ![...last.values()].some(
        (each) => each.at > at && finer(each.list, total),
      )
    )
      continue;
    // A measure has rows only where its own finer lists do. With all of them
    // before the total, none of its rows lacks it.
    const own = measure.filter((each) => finer(lists.get(each), total));
    if (own.length > 0 && own.every((each) => (place.get(each) ?? 0) < at))
      continue;
    budget.spend(at);
    found.set(
      name,
      order
        .slice(0, at)
        .filter((each) => finer(lists.get(each), total))
        .sort()
        .join(" "),
    );
  }
  return found;
}

export type LostTotals = {
  /** The names the query gives its measures. */
  names: string[];
  /** The measures by their place in the query, each group right as a query of its own. */
  groups: number[][];
  /**
   * The last groups only repeat totals. For each, the places of the breakdowns
   * that split them: the others change nothing.
   */
  repeats: number[][];
};

/**
 * The measures of compiled SQL in as few queries as keep every total, or
 * undefined where the one query does. "unread" is SQL with a full join that
 * this cannot read, so nobody knows. A measure that lacks a total in a query
 * of its own is no reason to split: no split helps it.
 */
export async function lostTotals(
  sql: string,
  budget: WorkBudget,
): Promise<LostTotals | "unread" | undefined> {
  // Without a full join no row comes after a total. Most plans end here.
  if (!/\bfull\s+(?:outer\s+)?join\b/i.test(sql)) return undefined;
  const { stmts } = node(await planTree(sql));
  const select = node(node(nodes(stmts)[0]?.stmt).SelectStmt);
  const adds = joined(select.fromClause);
  const outputs = nodes(select.targetList).map((each) => node(each.ResTarget));
  // anfra groups the last select by the places of the breakdowns.
  const breakdowns = new Set(
    nodes(select.groupClause).map(
      (each) => Number(node(node(each.A_Const).ival).ival) - 1,
    ),
  );
  // One measure, or none, loses nothing to another.
  if (outputs.length - breakdowns.size < 2) return undefined;
  if (adds === undefined || breakdowns.size === 0 || breakdowns.has(Number.NaN))
    return "unread";
  const splitBy = new Map<string, bigint>();
  const names: string[] = [];
  const measures: string[][] = [];
  let bit = 1n;
  for (const [at, { name, val }] of outputs.entries()) {
    const reads = readsOf(val, budget).filter((each) => adds.has(each));
    if (breakdowns.has(at)) {
      for (const each of reads)
        splitBy.set(each, (splitBy.get(each) ?? 0n) | bit);
      bit <<= 1n;
    } else {
      names.push(typeof name === "string" ? name : "");
      measures.push(reads);
    }
  }
  const [first] = adds.keys();
  const lists: Lists = new Map(
    [...adds].map(([name, full]) => [
      name,
      { splitBy: splitBy.get(name) ?? 0n, adds: full || name === first },
    ]),
  );
  const alone = measures.map((reads) =>
    lacking(reads, orderOf([reads], lists), lists, budget),
  );
  /** Whether these measures read in one query what they read alone. */
  const right = (group: readonly number[], order: readonly string[]) =>
    group.every((at) =>
      [...lacking(measures[at] ?? [], order, lists, budget)].every(
        ([total, before]) => alone[at]?.get(total) === before,
      ),
    );
  const all = measures.map((_, at) => at);
  if (right(all, [...adds.keys()])) return undefined;
  const together = (places: readonly number[]) => {
    const groups: number[][] = [];
    for (const at of places) {
      const group = groups.find((each) => {
        const more = [...each, at];
        const reads = more.map((one) => measures[one] ?? []);
        return right(more, orderOf(reads, lists));
      });
      if (group) group.push(at);
      else groups.push([at]);
    }
    return groups;
  };
  // A measure no list of which has every breakdown repeats its value. Beside
  // others it stands in their rows alone, so a row of another query would still
  // lack it. Beside a total that more breakdowns split, it would be empty in the
  // rows only that one has, so only totals the same breakdowns split share one.
  const repeating = (at: number) =>
    !(measures[at] ?? []).some((name) => lists.get(name)?.splitBy === bit - 1n);
  const own = together(all.filter((at) => !repeating(at)));
  const totals = all.filter(repeating);
  /** The breakdowns that split this measure, one bit each. */
  const splitOf = (at: number) =>
    (measures[at] ?? []).reduce(
      (by, name) => by | (lists.get(name)?.splitBy ?? 0n),
      0n,
    );
  const repeated = [...new Set(totals.map(splitOf))].flatMap((by) =>
    together(totals.filter((at) => splitOf(at) === by)),
  );
  const groups = [...own, ...repeated];
  /** The places of the breakdowns that split the measures of this group. */
  const splitting = ([first = 0]: readonly number[]) => {
    const by = splitOf(first);
    return [...breakdowns.keys()]
      .map((_, place) => place)
      .filter((place) => ((by >> BigInt(place)) & 1n) === 1n);
  };
  // Should anfra order the lists in a way not known here, each goes alone.
  return groups.length > 1
    ? {
        names,
        groups,
        repeats: own.length > 0 ? repeated.map(splitting) : [],
      }
    : { names, groups: all.map((at) => [at]), repeats: [] };
}
