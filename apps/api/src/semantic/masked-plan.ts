import { planDerived, planLexemes, planTree } from "./plan-syntax.js";
import {
  ALLOWED_AGGREGATES,
  GROUPABLE_MASKS,
  plainColumnsSuggestion,
  type TagPolicy,
} from "../services/masking.js";
import { ServiceError } from "../services/service-error.js";
import {
  fold,
  list,
  object,
  type Obj,
  PlanShape,
  prePass,
  strings,
  word,
} from "./row-plan.js";

// The masking checker (spec decision 4), on the same parse tree and readers
// as the row checker in row-plan.ts.
/** The refusal codes of a plan that uses a masked column where it may not. */
export type MaskCode =
  "masked_field_filter" | "masked_field_denied" | "masked_field_use";

/** A relation as the compiled SQL names it. */
export type PlanRelation = { schema?: string; name: string; alias?: string };

/** What the masking checker knows about the tags of the columns a plan reads. */
export type PlanTags = {
  /**
   * The tagged columns of a relation by column name, or undefined when the
   * catalog cannot name the relation. Untagged columns are absent.
   */
  table(
    relation: PlanRelation,
  ): ReadonlyMap<string, readonly string[]> | undefined;
  /** Every tagged column by name: what a column of an unnamed relation may carry. */
  byName: ReadonlyMap<string, readonly string[]>;
  /** The policies of the tags this caller may not unmask. */
  masked: ReadonlyMap<string, TagPolicy>;
  /**
   * The tags whose mask cannot apply to a column's type, which deny it. The
   * relation is undefined for a column no relation in scope names.
   */
  unfit?(relation: PlanRelation | undefined, column: string): readonly string[];
  /**
   * Masked tags of a semantic field the api could not place on a column the
   * plan reads, each with its field. Every aggregate may then be that field,
   * so none may be filtered or sorted on.
   */
  unattributed?: ReadonlyMap<string, string>;
  /**
   * The tags decided unmasked for this caller. When given, a column carrying
   * a tag decided neither masked nor unmasked is refused.
   */
  unmasked?: ReadonlySet<string>;
};

/** One output column of a checked plan. */
export type MaskedOutput = {
  name: string;
  /** Masked tags the column carries as a plain value: the API masks it. */
  masked: string[];
  /** Aggregate functions that produced the column, through every CTE. */
  aggregates: string[];
  /**
   * Masked tags of the columns an aggregate their tag allows reads for this
   * one, where this proof found each on its column. Without a tag some step of
   * the plan groups by: a total per person has no trace of whose it is.
   */
  aggregated: string[];
  /** The physical columns whose values reach the column, as `relation.column`. */
  reads: string[];
  /** The column is the year of a `year`-masked column, which its mask equals. */
  yearKey: boolean;
  /**
   * A call other than a plain function of its arguments (PLAIN_FUNCTIONS) made
   * the value, through every CTE: an aggregate `aggregates` names or not, such
   * as a median, or a window.
   */
  computed: boolean;
  /** Its presence decided which rows there are: the answer must hold it. */
  kept?: true;
};

class MaskRefusal extends Error {
  constructor(
    readonly code: MaskCode,
    readonly tag: string,
    readonly field: string,
    readonly suggestion: string,
  ) {
    super(code);
  }
}

type Value = {
  /** Masked tags carried as a plain value, each with the field it came from. */
  raw: Map<string, string>;
  /** Masked tags inside an aggregate their tag allows. */
  agg: Map<string, string>;
  /** The aggregate functions that produced the value. */
  fns: Set<string>;
  /** A column reference itself, not an expression over one. */
  bare: boolean;
  /** Physical columns whose values reach this one, as `relation.column`. */
  cols: Set<string>;
  /** The year of a column whose every masked tag masks it to its year. */
  year: boolean;
  /** Unattributed semantic tags an aggregate may carry, each with its field. */
  sem: Map<string, string>;
  /** See MaskedOutput. */
  computed: boolean;
  /**
   * The kept rows (Checker.kept) this very value decided, by index. Only a
   * plain column reference carries them on.
   */
  keeps: ReadonlySet<number>;
};
type Relation =
  | {
      kind: "table";
      label: string;
      schema?: string;
      name: string;
      columns: ReadonlyMap<string, readonly string[]> | undefined;
    }
  | { kind: "derived"; label: string; columns: Map<string, Value> };
type Scope = {
  relations: Map<string, Relation>;
  ctes: Map<string, Relation>;
  /** The select's output columns so far: a name may bind to one of them. */
  outputs?: Output[];
  parent?: Scope;
};
type Context =
  "select" | "where" | "having" | "join" | "group" | "order" | "other";
type Output = { name: string; value: Value };

const AGGREGATE_FUNCTIONS = new Set(["count", "sum", "avg", "min", "max"]);
// AQL's max_by and min_by compile to DuckDB's max_by(value, key) and
// min_by(value, key); arg_max and arg_min are DuckDB's other names for them.
// Each returns the value of the row its key ranks first, so the key is a
// sort: evaluate checks it as one.
const ORDERED_PICKS = new Set(["max_by", "min_by", "arg_max", "arg_min"]);
// Aggregates beyond those five: never a masked value's aggregate, but any may
// be a masked measure the api could not place.
const OTHER_AGGREGATES = new Set([
  "percentile_cont",
  "percentile_disc",
  "median",
  "mode",
  "stddev",
  "stddev_samp",
  "stddev_pop",
  "variance",
  "var_samp",
  "var_pop",
  "bool_and",
  "bool_or",
  ...ORDERED_PICKS,
]);
// The functions of the list below that give one value for each row they read.
// Any other call counts as an aggregate, so one this list misses is masked.
const PLAIN_FUNCTIONS: ReadonlySet<string> = new Set([
  // Numbers.
  "abs",
  "ceil",
  "floor",
  "round",
  "trunc",
  "sign",
  "sqrt",
  "power",
  "pow",
  "exp",
  "ln",
  "log",
  "log10",
  "log2",
  "mod",
  // Text.
  "lower",
  "upper",
  "length",
  "trim",
  "ltrim",
  "rtrim",
  "concat",
  "substring",
  "substr",
  "left",
  "right",
  "replace",
  "lpad",
  "rpad",
  "strpos",
  // Dates and times.
  "date_trunc",
  "date_part",
  "extract",
  "timezone",
  "strftime",
  "date_diff",
]);
/**
 * The only functions a plan may call while a tag is masked (P-C1). Each reads
 * nothing but its arguments, so the checker sees every column whose value
 * reaches it. A function that names a column, a row, a variable, a setting or
 * a file in a string or takes a whole row stays out: DuckDB's COLUMNS('re')
 * reads the columns a constant matches, and `row`, `struct_pack(*)`,
 * `to_json`, `getvariable`, `getenv`, `query` and `read_*` read what no
 * column reference names.
 *
 * The list is what anfra emits for typed AQL, not what DuckDB or Postgres
 * offer. A caller reaches any other native function only through anfra's
 * SQL passthrough (`sql_*`, `agg_*`, `ai_*`), which the query service
 * refuses in caller AQL while a tag is masked (fix 3g,
 * `masked_field_passthrough`), so this list is the second wall.
 *
 * Built on 28 November 2026 by compiling every metric of the ecommerce
 * template alone and at each grain with a comparison and a total, and every
 * golden query, through the anfra fixture: anfra emitted abs, avg, count,
 * date_trunc, extract, max, min, mod, percentile_cont and sum. anfra
 * formats a timestamp's output with strftime, in a time zone (timezone); its
 * year grain wraps a year key in them. The rest are the native
 * names of anfra's typed AQL functions (its math, text, null, date and
 * window function references): ceil, floor, round, trunc, sign, sqrt, pow,
 * exp, ln, log10, log2, concat, find, mid, len, the pads,
 * cases and trims, replace, date_part, date_diff and the ranking and
 * navigation window functions. Fix 3g dropped ifnull, ceiling, char_length,
 * btrim, starts_with, ends_with, datediff, date_add and make_date, which no
 * typed AQL function needs; fix 3h dropped coalesce and nullif. They,
 * greatest and least parse as expressions of their own rather than calls,
 * and read only their arguments.
 *
 * A function off this list in a plan anfra accepted means anfra now emits
 * something new for typed AQL. Extend the list only after checking that its
 * result depends on its arguments alone, then add the plan that needs it to
 * row-plan-masking_security_test.ts. A name in a schema other than
 * pg_catalog never passes.
 */
export const MASKED_PLAN_FUNCTIONS: ReadonlySet<string> = new Set([
  ...AGGREGATE_FUNCTIONS,
  ...OTHER_AGGREGATES,
  ...PLAIN_FUNCTIONS,
  // Windows.
  "row_number",
  "rank",
  "dense_rank",
  "percent_rank",
  "cume_dist",
  "ntile",
  "lag",
  "lead",
  "first_value",
  "last_value",
]);
/** A function call's name when it is on the allowlist, in no schema or pg_catalog. */
const allowedFunction = (names: readonly string[]): string | undefined => {
  const fn = fold(names.at(-1) ?? "");
  const builtin =
    names.length === 1 ||
    (names.length === 2 && fold(names[0] ?? "") === "pg_catalog");
  return builtin && MASKED_PLAN_FUNCTIONS.has(fn) ? fn : undefined;
};
const emptyValue = (): Value => ({
  raw: new Map(),
  agg: new Map(),
  fns: new Set(),
  bare: false,
  cols: new Set(),
  year: false,
  sem: new Map(),
  computed: false,
  keeps: new Set(),
});
// A merge stays a year key only when every value carrying a masked tag is one.
const merge = (values: readonly Value[]): Value => {
  const out = emptyValue();
  const carrying = values.filter((value) => value.raw.size > 0);
  for (const value of values) {
    for (const [tag, field] of value.raw) out.raw.set(tag, field);
    for (const [tag, field] of value.agg) out.agg.set(tag, field);
    for (const fn of value.fns) out.fns.add(fn);
    for (const col of value.cols) out.cols.add(col);
    for (const [tag, field] of value.sem) out.sem.set(tag, field);
    out.computed ||= value.computed;
  }
  out.year = carrying.length > 0 && carrying.every((value) => value.year);
  return out;
};
// Casts and time zones that keep a timestamp's year a function of its year.
const YEAR_CASTS = new Set(["date", "timestamp", "timestamptz", "text"]);
// The masks take the year in UTC; another zone moves the year at its edges.
const YEAR_ZONES = new Set(["utc", "etc/utc"]);
const NODE_KEY = /^[A-Z]/;

/** The state one check of one plan carries through its named steps. */
type Checker = {
  tags: PlanTags;
  /** Any tag is masked for the caller: the allowlists apply. */
  anyMasked: boolean;
  /** Nodes read so far, against the size bound. */
  nodes: number;
  /**
   * The outputs with a restricted aggregate whose presence decided which rows
   * a step kept. The answer must show each of them (presence).
   */
  kept: Value[];
  /**
   * The masked tags of every column some step groups or counts once by. What
   * that step hands on is one row per such value and names no trace of it.
   */
  keys: Set<string>;
};

const refuse = (
  code: MaskCode,
  tag: string,
  field: string,
  suggestion: string,
): never => {
  throw new MaskRefusal(code, tag, field, suggestion);
};
const unchecked = (field: string, suggestion: string) =>
  refuse("masked_field_use", "", field, suggestion);
const maskOf = (c: Checker, tag: string) =>
  c.tags.masked.get(tag)?.mask ?? "deny";
// What a tag's aggregates setting lets through, as a suggestion that passes.
const aggregateHint = (c: Checker, tag: string) => {
  const allowed = [
    ...ALLOWED_AGGREGATES[c.tags.masked.get(tag)?.aggregates ?? "deny"],
  ];
  return allowed.length === 0
    ? undefined
    : `aggregate it with ${allowed.join(", ")}`;
};
const bound = (c: Checker, depth: number) => {
  if (++c.nodes > 50_000 || depth > 200)
    unchecked("aql", "Simplify the query.");
};
const firstRaw = (value: Value) => [...value.raw][0] ?? ["", "aql"];
const refuseRaw = (c: Checker, value: Value, context: Context): never => {
  const [tag, field] = firstRaw(value);
  if (context === "where" || context === "having")
    return refuse(
      "masked_field_filter",
      tag,
      field,
      `Remove the filter on ${field}: a filter on a masked value would reveal it.`,
    );
  const hint = aggregateHint(c, tag);
  return refuse(
    "masked_field_use",
    tag,
    field,
    `Select ${field} as a plain column${hint ? `, or ${hint},` : ""} instead of using it in an expression.`,
  );
};
// The first masked tag carried whose aggregates are not `allowed`.
// `allowed` aggregates run on real values, so filtering or sorting on one
// shows nothing the answer would not; count_only and deny refuse.
const restricted = (c: Checker, carried: ReadonlyMap<string, string>) =>
  [...carried].find(
    ([tag]) => c.tags.masked.get(tag)?.aggregates !== "allowed",
  );
// A filter, sort or join on an aggregate of a masked value.
const refuseAggregate = (
  c: Checker,

  value: Value,
  code: MaskCode,
  suggestion: string,
) => {
  const [tag, field] = restricted(c, value.agg) ?? [];
  if (tag === undefined || field === undefined) return;
  refuse(code, tag, field, `${suggestion} ${field} is masked for you.`);
};
// An aggregate that may be a masked semantic field the api could not place.
const refuseSemantic = (c: Checker, value: Value, context: Context) => {
  const [tag, field] = restricted(c, value.sem) ?? [];
  if (tag === undefined || field === undefined) return;
  refuse(
    context === "where" || context === "having"
      ? "masked_field_filter"
      : "masked_field_use",
    tag,
    field,
    `Remove the ${context === "order" ? "sort" : context === "group" ? "breakdown" : "filter"} on measures: ${field} is masked for you and the api cannot tell which measure is ${field}.`,
  );
};
const yearOnly = (c: Checker, value: Value) =>
  value.year && [...value.raw.keys()].every((tag) => maskOf(c, tag) === "year");
const groupable = (c: Checker, value: Value) => {
  for (const [tag, field] of value.raw) {
    c.keys.add(tag);
    const mask = maskOf(c, tag);
    if (GROUPABLE_MASKS.has(mask) || (mask === "year" && value.year)) continue;
    const hint = aggregateHint(c, tag);
    refuse(
      "masked_field_use",
      tag,
      field,
      mask === "year"
        ? `Break ${field} down by year instead, with date_trunc('year', ${field}) or its year grain: its year mask equals that key.`
        : `Leave ${field} out of the breakdown: its ${mask} mask would merge different values.${hint ? ` To use it, ${hint}.` : ""}`,
    );
  }
};
const maskedColumn = (
  c: Checker,

  carried: readonly string[],
  field: string,
  unfit: readonly string[],
): Value => {
  const value = emptyValue();
  value.bare = true;
  for (const tag of carried) {
    const policy = c.tags.masked.get(tag);
    // A tag nobody decided is never read as unmasked.
    if (!policy && c.tags.unmasked && !c.tags.unmasked.has(tag))
      unchecked(field, "Send the query again.");
    if (!policy) continue;
    if (policy.mask === "deny" || unfit.includes(tag))
      refuse(
        "masked_field_denied",
        tag,
        field,
        policy.mask === "deny"
          ? `Leave ${field} out of the query.`
          : `Leave ${field} out of the query: its ${policy.mask} mask does not fit its type, so it is denied.`,
      );
    value.raw.set(tag, field);
  }
  return value;
};
const tableColumn = (
  c: Checker,

  relation: Extract<Relation, { kind: "table" }> | undefined,
  column: string,
  label: string,
): Value => {
  const known = relation?.columns;
  const target: PlanRelation | undefined = relation && {
    name: relation.name,
    ...(relation.schema !== undefined && { schema: relation.schema }),
  };
  const value = maskedColumn(
    c,
    (known ?? c.tags.byName).get(column) ?? [],
    label,
    c.tags.unfit?.(known ? target : undefined, column) ?? [],
  );
  value.cols.add(`${relation?.name ?? ""}.${column}`);
  return value;
};
const columnOf = (c: Checker, relation: Relation, column: string): Value => {
  if (relation.kind === "derived") {
    const found = relation.columns.get(column);
    return found
      ? { ...found, bare: true }
      : { ...merge([...relation.columns.values()]), bare: true };
  }
  return tableColumn(c, relation, column, `${relation.label}.${column}`);
};
const lookup = (scope: Scope, alias: string): Relation | undefined => {
  for (let at: Scope | undefined = scope; at; at = at.parent) {
    const found = at.relations.get(alias);
    if (found) return found;
  }
  return undefined;
};
// A restricted aggregate where no name carries it on: a star, or VALUES.
const refuseUnnamed = (c: Checker, value: Value) => {
  const [tag, field] =
    restricted(c, value.agg) ?? restricted(c, value.sem) ?? [];
  if (tag !== undefined && field !== undefined)
    refuse(
      "masked_field_use",
      tag,
      field,
      `Name each column. ${field} is masked for you.`,
    );
};
// A new name for each column would hide what the column carries.
const unnamedColumns = (c: Checker, alias: unknown) => {
  if (c.anyMasked && alias && list(object(alias).colnames ?? []).length > 0)
    unchecked("aql", "Name no columns in a relation's alias.");
};
// A star selects every column, so none may be masked.
const star = (c: Checker, relations: readonly Relation[]): Value => {
  for (const relation of relations) {
    const values =
      relation.kind === "derived"
        ? [...relation.columns.values()]
        : [...(relation.columns ?? c.tags.byName).keys()].map((column) =>
            columnOf(c, relation, column),
          );
    for (const value of values) {
      if (value.raw.size) refuseRaw(c, value, "select");
      refuseUnnamed(c, value);
    }
  }
  return emptyValue();
};
function resolve(c: Checker, reference: Obj, scope: Scope): Value {
  const parts = list(reference.fields).map((part) => object(part));
  const names = parts
    .filter((part) => !part.A_Star)
    .map((part) => fold(word(object(part.String).sval)));
  if (parts.at(-1)?.A_Star) {
    if (names.length === 0) return star(c, [...scope.relations.values()]);
    const relation = lookup(scope, word(names.at(-1)));
    return star(
      c,
      relation
        ? [relation]
        : [
            {
              kind: "table",
              label: names.join("."),
              name: "",
              columns: undefined,
            },
          ],
    );
  }
  const column = word(names.at(-1));
  // SQL resolves an unqualified name in the nearest scope that has it, so
  // a correlated name may be any enclosing relation's: every one counts.
  // DuckDB also binds it to an output of that name, or one selected
  // before it; Postgres does in GROUP BY. Those join the candidates, and
  // one carrying a masked tag is refused: the plan names its column.
  // DuckDB reads a relation's name as its whole row (P-L1): `o::text`,
  // `to_json(o)`, `main.t` for an unqualified t and `memory.marts.t` hold
  // every column, masked ones too. A name that starts with a relation in
  // scope and goes past its column reads a field inside that column.
  const aliased =
    names.length > 1 && lookup(scope, word(names[0])) !== undefined;
  if (c.anyMasked && aliased && names.length > 2)
    unchecked(
      names.join("."),
      `Name the column ${names.slice(0, 2).join(".")} instead of a field inside it.`,
    );
  if (c.anyMasked && names.length <= 3)
    for (let at: Scope | undefined = scope; at; at = at.parent)
      for (const [key, relation] of at.relations)
        if (
          names.length === 1
            ? key === column
            : relation.kind === "table" && relation.name === column && !aliased
        )
          unchecked(
            names.join("."),
            `Name the columns of ${names.join(".")} instead of the relation.`,
          );
  // DuckDB reads a name of four or more parts as catalog.schema.table.column
  // or as a field path inside a column: the checker cannot tell which (L1).
  if (c.anyMasked && names.length > 3)
    unchecked(
      names.join("."),
      "Name the column as relation.column: while a field is masked for you, a query names every column it reads.",
    );
  if (names.length === 1) {
    const candidates: Value[] = [];
    for (let at: Scope | undefined = scope; at; at = at.parent) {
      for (const relation of at.relations.values())
        candidates.push(columnOf(c, relation, column));
      for (const output of at.outputs ?? []) {
        if (fold(output.name) !== column) continue;
        const { raw, agg, sem } = output.value;
        const [tag, field] = [...raw, ...agg, ...sem][0] ?? [];
        if (tag !== undefined && field !== undefined)
          refuse(
            "masked_field_use",
            tag,
            field,
            `Name the column ${field} reads instead of the output name ${column}.`,
          );
        candidates.push(output.value);
      }
    }
    if (candidates.length > 0) return { ...merge(candidates), bare: true };
  }
  if (names.length === 2) {
    const relation = lookup(scope, word(names[0]));
    if (relation) return columnOf(c, relation, column);
  }
  if (names.length === 3)
    for (let at: Scope | undefined = scope; at; at = at.parent)
      for (const relation of at.relations.values())
        if (
          relation.kind === "table" &&
          relation.schema === names[0] &&
          relation.name === names[1]
        )
          return columnOf(c, relation, column);
  // A name no relation in scope answers: every tag a column of that name
  // carries. One whose first part names no relation in scope DuckDB reads
  // as a field inside column `col` (L1), so it carries `col`'s tags too, as
  // a value derived from it.
  const named = tableColumn(c, undefined, column, names.join("."));
  if (names.length === 1 || aliased) return named;
  const inside = resolve(
    c,
    { fields: [{ String: { sval: names[0] } }] },
    scope,
  );
  // A field inside a masked column is refused wherever it stands, as
  // `o.addr.street` is: its mask covers the column's value, not the field.
  if (inside.raw.size > 0)
    refuse(
      "masked_field_use",
      firstRaw(inside)[0],
      names.join("."),
      `Name the column ${word(names[0])} instead of a field inside it.`,
    );
  return { ...merge([named, inside]), bare: false, year: false };
}
function nested(
  c: Checker,

  raw: unknown,
  scope: Scope,
  context: Context,
  depth: number,
): Value {
  const found: Value[] = [];
  const walk = (value: unknown, level: number) => {
    bound(c, level);
    if (Array.isArray(value)) {
      for (const item of value) walk(item, level + 1);
      return;
    }
    if (value === null || typeof value !== "object") return;
    const keys = Object.keys(value);
    if (keys.length === 1 && NODE_KEY.test(keys[0] ?? "")) {
      found.push(evaluate(c, value, scope, context, level + 1));
      return;
    }
    for (const inner of Object.values(value)) walk(inner, level + 1);
  };
  walk(raw, depth);
  return merge(found);
}
/** An aggregate's FILTER is a filter: what it reads is checked as a WHERE is. */
function aggregateFilter(c: Checker, call: Obj, scope: Scope, depth: number) {
  if (!call.agg_filter) return;
  const filter = evaluate(c, call.agg_filter, scope, "where", depth + 1);
  if (filter.raw.size) refuseRaw(c, filter, "where");
  if (filter.agg.size)
    refuseAggregate(
      c,
      filter,
      "masked_field_filter",
      "Remove the aggregate's filter.",
    );
  refuseSemantic(c, filter, "where");
}
function aggregate(
  c: Checker,

  call: Obj,
  fn: string,
  scope: Scope,
  context: Context,
  depth: number,
): Value {
  aggregateFilter(c, call, scope, depth);
  if (call.agg_order) {
    const order = nested(c, call.agg_order, scope, "order", depth);
    if (order.raw.size) refuseRaw(c, order, "order");
  }
  const out = emptyValue();
  let carried = false;
  for (const raw of list(call.args ?? [])) {
    const argument = evaluate(c, raw, scope, context, depth + 1);
    if (argument.raw.size) {
      // In HAVING the aggregate is a filter: the condition refuses it
      // unless every tag it carries allows every aggregate.
      if (!argument.bare) refuseRaw(c, argument, context);
      for (const [tag, field] of argument.raw) {
        const allowed =
          ALLOWED_AGGREGATES[c.tags.masked.get(tag)?.aggregates ?? "deny"];
        if (!allowed.has(fn))
          refuse(
            "masked_field_use",
            tag,
            field,
            allowed.size === 0
              ? `Leave ${field} out of aggregates: its tag allows none.`
              : `Aggregate ${field} with ${[...allowed].join(", ")} instead of ${fn}.`,
          );
        out.agg.set(tag, field);
      }
    }
    for (const [tag, field] of argument.agg) out.agg.set(tag, field);
    for (const col of argument.cols) out.cols.add(col);
    for (const [tag, field] of argument.sem) out.sem.set(tag, field);
    if (argument.fns.size) {
      carried = true;
      for (const each of argument.fns) out.fns.add(each);
    }
  }
  for (const [tag, field] of c.tags.unattributed ?? []) out.sem.set(tag, field);
  // An aggregate over an aggregated CTE column only carries it through.
  if (!carried) out.fns.add(fn);
  out.computed = true;
  return out;
}
// A string constant, folded: a time zone's name or a format.
const constant = (raw: unknown) => {
  const atom = object(raw).A_Const;
  const text = atom && object(atom).sval;
  return text ? fold(word(object(text).sval)) : undefined;
};
// A cast or time zone over a column, as anfra wraps one before taking its year.
const timeSource = (raw: unknown): Obj | undefined => {
  const node = object(raw);
  if (node.ColumnRef) return object(node.ColumnRef);
  if (node.TypeCast) {
    const cast = object(node.TypeCast);
    const names = strings(object(cast.typeName).names);
    return YEAR_CASTS.has(fold(word(names.at(-1)))) && cast.arg
      ? timeSource(cast.arg)
      : undefined;
  }
  if (node.FuncCall) {
    const call = object(node.FuncCall);
    const name = strings(call.funcname);
    const argumentList = list(call.args ?? []);
    if (
      fold(word(name.at(-1))) === "timezone" &&
      argumentList.length === 2 &&
      YEAR_ZONES.has(constant(argumentList[0]) ?? "") &&
      !call.over
    )
      return timeSource(argumentList[1]);
  }
  return undefined;
};
// date_trunc('year', c), extract(year from c) and date_part('year', c)
// of a column whose every masked tag masks it to its year, and the casts,
// time zones and formats anfra puts around such a year.
function yearKey(
  c: Checker,

  node: Obj,
  scope: Scope,
  context: Context,
  depth: number,
): Value | undefined {
  if (!c.anyMasked) return undefined;
  if (node.TypeCast) {
    const cast = object(node.TypeCast);
    const names = strings(object(cast.typeName).names);
    if (!YEAR_CASTS.has(fold(word(names.at(-1)))) || !cast.arg)
      return undefined;
    const inner = object(cast.arg);
    const value = yearKey(c, inner, scope, context, depth + 1);
    return value?.year ? value : undefined;
  }
  if (!node.FuncCall) return undefined;
  const call = object(node.FuncCall);
  if (call.over || call.agg_filter || call.agg_distinct) return undefined;
  const name = strings(call.funcname);
  const fn = fold(word(name.at(-1)));
  const argumentList = list(call.args ?? []);
  if (argumentList.length !== 2) return undefined;
  // strftime takes the value, then the format.
  if (fn === "timezone" || fn === "strftime") {
    const [zone, inner] =
      fn === "timezone" ? argumentList : [argumentList[1], argumentList[0]];
    if (
      fn === "timezone"
        ? !YEAR_ZONES.has(constant(zone) ?? "")
        : constant(zone) === undefined
    )
      return undefined;
    const value = yearKey(c, object(inner), scope, context, depth + 1);
    return value?.year ? value : undefined;
  }
  if (
    !["date_trunc", "date_part", "extract"].includes(fn) ||
    constant(argumentList[0]) !== "year"
  )
    return undefined;
  const source = timeSource(argumentList[1]);
  if (!source) return undefined;
  const value = resolve(c, source, scope);
  if (
    value.raw.size === 0 ||
    ![...value.raw.keys()].every((tag) => maskOf(c, tag) === "year")
  )
    return undefined;
  return { ...value, bare: true, year: true };
}
// DuckDB reads a prefix `#N` as the Nth column of the FROM relation (fix 3e
// M1); libpg-query parses it as the operator `#` on a constant. Glued to the
// operator before it, as in `'c'=#1`, `''||#1` or `2*#2`, it parses as one
// operator named `=#`, `||#` or `*#`, so any operator name holding `#` counts.
const positional = (node: Obj) => {
  if (!node.A_Expr) return false;
  const expr = object(node.A_Expr);
  return strings(expr.name).some((name) => name.includes("#"));
};
// While a tag is masked, a plan reads columns only by naming them (P-C1):
// no function off the allowlist, no star inside an expression, no row
// value and no field of one, and no positional reference.
const introspection = (node: Obj) => {
  if (positional(node))
    unchecked(
      "aql",
      "Name the column instead of a #N position: while a field is masked for you, a query names every column it reads.",
    );
  if (node.FuncCall) {
    const call = object(node.FuncCall);
    const names = strings(call.funcname);
    if (allowedFunction(names) === undefined)
      unchecked(
        "aql",
        `Leave out ${names.join(".")}: while a field is masked for you, a query may call only functions that read their arguments alone.`,
      );
  }
  if (node.RowExpr || node.A_Indirection)
    unchecked("aql", "Name each column instead of a row value.");
  if (
    node.ColumnRef &&
    list(object(node.ColumnRef).fields).some(
      (part) => object(part).A_Star !== undefined,
    )
  )
    unchecked("aql", "Name each column instead of a star.");
};
function evaluate(
  c: Checker,

  raw: unknown,
  scope: Scope,
  context: Context,
  depth: number,
): Value {
  bound(c, depth);
  const node = object(raw);
  if (c.anyMasked) introspection(node);
  if (node.ColumnRef) return resolve(c, object(node.ColumnRef), scope);
  if (node.A_Const || node.ParamRef) return emptyValue();
  if (node.SelectStmt)
    return merge(
      select(c, object(node.SelectStmt), scope, depth + 1, false).map(
        (o) => o.value,
      ),
    );
  const year = yearKey(c, node, scope, context, depth);
  if (year) return year;
  if (node.FuncCall) {
    const call = object(node.FuncCall);
    const name = strings(call.funcname);
    const fn = word(name.at(-1)).toLowerCase();
    const builtin =
      name.length === 1 || (name.length === 2 && name[0] === "pg_catalog");
    if (!call.over && builtin && AGGREGATE_FUNCTIONS.has(fn))
      return aggregate(c, call, fn, scope, context, depth);
    // Which row an ordered pick returns reveals the order of its key, as a
    // sort would. The value and the key may carry no masked value: the
    // call below refuses either, as it does inside any function.
    // An ORDER BY inside the call ranks rows too: it decides which row a
    // pick returns on a tied key, and the order a list or string_agg keeps.
    const key = list(call.args ?? [])[1];
    const ranks = [
      ...(builtin && ORDERED_PICKS.has(fn) && key !== undefined ? [key] : []),
      ...list(call.agg_order ?? []).map(
        (raw) => object(object(raw).SortBy).node ?? raw,
      ),
    ];
    for (const raw of ranks) {
      const ranked = evaluate(c, raw, scope, "order", depth + 1);
      refuseAggregate(
        c,
        ranked,
        "masked_field_use",
        `Rank the rows of ${fn} by another field.`,
      );
      refuseSemantic(c, ranked, "order");
    }
    aggregateFilter(c, call, scope, depth);
    // An inline OVER is checked like a named window: a rank or a running
    // value ordered or partitioned by an aggregate shows its order.
    if (call.over)
      refuseSemantic(c, nested(c, call.over, scope, "other", depth), "order");
    const inside = nested(c, call, scope, context, depth);
    if (inside.raw.size) refuseRaw(c, inside, context);
    // A window or another aggregate may be an unplaced masked measure too.
    if (call.over || (builtin && OTHER_AGGREGATES.has(fn)))
      for (const [tag, field] of c.tags.unattributed ?? [])
        inside.sem.set(tag, field);
    const [windowed, windowField] = [...inside.agg][0] ?? [];
    if (call.over && windowed !== undefined && windowField !== undefined)
      refuse(
        "masked_field_use",
        windowed,
        windowField,
        `Leave the masked field out of the window function. ${windowField} is masked for you.`,
      );
    return {
      ...inside,
      bare: false,
      year: false,
      computed:
        inside.computed || !!call.over || !builtin || !PLAIN_FUNCTIONS.has(fn),
    };
  }
  const inside = nested(c, Object.values(node), scope, context, depth);
  if (inside.raw.size) refuseRaw(c, inside, context);
  return { ...inside, bare: false, year: false };
}
// A filter or join condition: no masked value, no masked aggregate, and
// no aggregate that may be a masked field the api could not place.
const condition = (
  c: Checker,

  raw: unknown,
  scope: Scope,
  context: Context,
  depth: number,
) => {
  const value = evaluate(c, raw, scope, context, depth);
  if (value.raw.size) refuseRaw(c, value, context);
  if (value.agg.size)
    refuseAggregate(
      c,
      value,
      context === "join" ? "masked_field_use" : "masked_field_filter",
      context === "join"
        ? "Join on unmasked fields."
        : "Remove the filter on the masked measure.",
    );
  refuseSemantic(c, value, context);
};
// A breakdown or a join key: rows that fall together tell that their measures
// are equal, so it holds no restricted aggregate either.
const refuseKey = (c: Checker, value: Value, context: "group" | "join") => {
  refuseAggregate(
    c,
    value,
    "masked_field_use",
    context === "group"
      ? "Break the rows down by another field."
      : "Join on unmasked fields.",
  );
  refuseSemantic(c, value, context);
};
// Where a node stands in the text, as libpg-query writes it.
const POSITIONS = new Set([
  "location",
  "list_start",
  "list_end",
  "rexpr_list_start",
  "rexpr_list_end",
]);
// Two expressions of one select that read the same: equal but for where they
// stand in the text. A column without its relation may bind to an output in
// one clause and to a column in another, so it equals nothing.
const sameExpression = (a: unknown, b: unknown): boolean => {
  if (Array.isArray(a))
    return (
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => sameExpression(item, b[index]))
    );
  if (a === null || typeof a !== "object") return a === b;
  if (b === null || typeof b !== "object" || Array.isArray(b)) return false;
  const [left, right] = [object(a), object(b)];
  if (left.ColumnRef && list(object(left.ColumnRef).fields).length < 2)
    return false;
  const keys = (node: Obj) =>
    Object.keys(node).filter((key) => !POSITIONS.has(key));
  return (
    keys(left).length === keys(right).length &&
    keys(left).every((key) => sameExpression(left[key], right[key]))
  );
};
// HAVING. Where a measure joins several steps, anfra keeps the rows that hold
// one: HAVING (<output>) IS NOT NULL, one for each output, joined with OR. A
// null check over a CASE or a NULLIF tells on which side of a threshold a
// group is, so over a restricted aggregate only that check passes: IS NOT
// NULL of an output of the same select, which the answer must show, where
// the output's own tags decide it. Any other condition is a filter.
const presence = (
  c: Checker,

  raw: unknown,
  scope: Scope,
  outputs: Output[],
  expressions: readonly unknown[],
  depth: number,
): void => {
  bound(c, depth);
  const node = object(raw);
  if (node.BoolExpr && object(node.BoolExpr).boolop !== "NOT_EXPR") {
    for (const part of list(object(node.BoolExpr).args))
      presence(c, part, scope, outputs, expressions, depth + 1);
    return;
  }
  const test = node.NullTest ? object(node.NullTest) : undefined;
  const at =
    test?.nulltesttype === "IS_NOT_NULL"
      ? expressions.findIndex((each) => sameExpression(each, test.arg))
      : -1;
  const output = outputs[at];
  if (!test || !output) {
    condition(c, raw, scope, "having", depth);
    return;
  }
  const value = evaluate(c, test.arg, scope, "having", depth + 1);
  if (value.raw.size) refuseRaw(c, value, "having");
  if (!restricted(c, value.agg) && !restricted(c, value.sem)) return;
  const keeps = new Set([...output.value.keeps, c.kept.length]);
  c.kept.push(value);
  outputs[at] = { ...output, value: { ...output.value, keeps } };
};
function fromItem(c: Checker, raw: unknown, scope: Scope, depth: number): void {
  bound(c, depth);
  const item = object(raw);
  const add = (key: string, relation: Relation) => {
    if (scope.relations.has(key)) unchecked(key, "Name each relation once.");
    scope.relations.set(key, relation);
  };
  if (item.RangeVar) {
    const table = object(item.RangeVar);
    const name = fold(word(table.relname));
    const schema =
      table.schemaname === undefined ? undefined : fold(word(table.schemaname));
    unnamedColumns(c, table.alias);
    const alias = table.alias
      ? fold(word(object(table.alias).aliasname))
      : undefined;
    let cte: Relation | undefined;
    for (
      let at: Scope | undefined = scope;
      at && !schema && !cte;
      at = at.parent
    )
      cte = at.ctes.get(name);
    const key = alias ?? name;
    if (cte) {
      add(key, { ...cte, label: key });
      return;
    }
    add(key, {
      kind: "table",
      label: key,
      name,
      ...(schema !== undefined && { schema }),
      columns: c.tags.table({
        name,
        ...(schema !== undefined && { schema }),
        ...(alias !== undefined && { alias }),
      }),
    });
    return;
  }
  if (item.JoinExpr) {
    const join = object(item.JoinExpr);
    if (join.alias) unchecked("join", "Join without an alias.");
    // A natural join compares every column two relations share by name,
    // which nothing in the plan names: no masked column may be among them.
    if (join.isNatural && c.anyMasked)
      unchecked("join", "Join on named fields instead of a natural join.");
    fromItem(c, join.larg, scope, depth + 1);
    fromItem(c, join.rarg, scope, depth + 1);
    if (join.quals) condition(c, join.quals, scope, "join", depth + 1);
    for (const shared of list(join.usingClause ?? [])) {
      const column = fold(word(object(object(shared).String).sval));
      const value = merge(
        [...scope.relations.values()].map((relation) =>
          columnOf(c, relation, column),
        ),
      );
      if (value.raw.size) refuseRaw(c, value, "join");
      refuseKey(c, value, "join");
    }
    return;
  }
  if (item.RangeSubselect) {
    const sub = object(item.RangeSubselect);
    unnamedColumns(c, sub.alias);
    const alias = fold(word(object(sub.alias).aliasname));
    // It reads the named steps of the select around it, and on DuckDB the
    // FROM items before it, LATERAL written or not.
    const outputs = select(
      c,
      object(object(sub.subquery).SelectStmt),
      scope,
      depth + 1,
      true,
    );
    add(alias, {
      kind: "derived",
      label: alias,
      columns: new Map(outputs.map((o) => [fold(o.name), o.value])),
    });
    return;
  }
  if (item.RangeFunction) {
    const range = object(item.RangeFunction);
    // A table function reads what no catalog names: a file, a table by
    // its name, a query in a string. Only unnest of values the plan
    // writes itself may run beside a masked tag. Its call is read, not
    // checked as a scalar function.
    const calls: Obj[] = [];
    if (c.anyMasked) {
      for (const entry of list(range.functions)) {
        const items = object(entry).List
          ? list(object(object(entry).List).items)
          : [entry];
        const call = object(items[0]).FuncCall;
        const name = call ? strings(object(call).funcname).map(fold) : [];
        if (
          !call ||
          name.at(-1) !== "unnest" ||
          !(
            name.length === 1 ||
            (name.length === 2 && name[0] === "pg_catalog")
          )
        )
          unchecked("aql", "Read the dataset's models, not a table function.");
        calls.push(object(call));
      }
    }
    const inputs = c.anyMasked
      ? nested(
          c,
          calls.map((call) => Object.values(call)),
          scope,
          "other",
          depth,
        )
      : nested(c, range.functions, scope, "other", depth);
    if (inputs.raw.size) refuseRaw(c, inputs, "other");
    if (c.anyMasked) {
      if (
        inputs.agg.size ||
        inputs.sem.size ||
        inputs.cols.size ||
        range.coldeflist
      )
        unchecked("aql", "Unnest constant values only.");
    }
    if (range.alias) {
      const alias = fold(word(object(range.alias).aliasname));
      add(alias, {
        kind: "table",
        label: alias,
        name: alias,
        columns: new Map(),
      });
    }
    return;
  }
  unchecked("aql", "Read the dataset's models only.");
}
const position = (node: Obj, outputs: readonly Output[]) => {
  const constant = node.A_Const ? object(node.A_Const) : undefined;
  if (constant?.ival === undefined) return undefined;
  const at = object(constant.ival).ival;
  const found = typeof at === "number" ? outputs[at - 1] : undefined;
  return found?.value ?? unchecked("aql", "Refer to a selected column.");
};
// The keys of one GROUP BY item, through ROLLUP, CUBE and GROUPING SETS.
const groupItems = (raw: unknown): Obj[] => {
  const node = object(raw);
  return node.GroupingSet
    ? list(object(node.GroupingSet).content ?? []).flatMap(groupItems)
    : [node];
};
// `named` outputs become a relation or the answer, read by name: a
// duplicate name would let one column stand in for another.
function select(
  c: Checker,

  statement: Obj,
  parent: Scope | undefined,
  depth: number,
  named: boolean,
): Output[] {
  bound(c, depth);
  if (statement.intoClause || statement.lockingClause)
    unchecked("aql", "Send a plain query.");
  const scope: Scope = {
    relations: new Map(),
    ctes: new Map(),
    ...(parent && { parent }),
  };
  if (statement.withClause) {
    const withClause = object(statement.withClause);
    if (withClause.recursive)
      unchecked("aql", "Send a query without a recursive CTE.");
    for (const entry of list(withClause.ctes)) {
      const cte = object(object(entry).CommonTableExpr);
      const renamed = cte.aliascolnames
        ? strings(cte.aliascolnames).map(fold)
        : [];
      const outputs = select(
        c,
        object(object(cte.ctequery).SelectStmt),
        scope,
        depth + 1,
        renamed.length === 0,
      );
      if (new Set(renamed).size !== renamed.length)
        unchecked("aql", "Name each column once.");
      const name = fold(word(cte.ctename));
      scope.ctes.set(name, {
        kind: "derived",
        label: name,
        columns: new Map(
          outputs.map((o, index) => [renamed[index] ?? fold(o.name), o.value]),
        ),
      });
    }
  }
  let outputs: Output[];
  if (statement.op !== undefined && statement.op !== "SETOP_NONE") {
    // An arm the caller writes decides which rows come back: a membership
    // oracle on masked values. No set operation runs over a masked tag.
    if (c.anyMasked)
      unchecked("aql", "Send one query without UNION, INTERSECT or EXCEPT.");
    const left = select(c, object(statement.larg), scope, depth + 1, named);
    const right = select(c, object(statement.rarg), scope, depth + 1, false);
    outputs = left.map((o, index) => ({
      name: o.name,
      value: {
        ...merge([o.value, right[index]?.value ?? emptyValue()]),
        bare: true,
      },
    }));
    for (const o of outputs) groupable(c, o.value);
  } else {
    for (const item of list(statement.fromClause ?? []))
      fromItem(c, item, scope, depth + 1);
    if (statement.valuesLists) {
      const values = nested(c, statement.valuesLists, scope, "other", depth);
      if (values.raw.size) refuseRaw(c, values, "other");
      refuseUnnamed(c, values);
    }
    outputs = [];
    scope.outputs = outputs;
    const expressions: unknown[] = [];
    for (const entry of list(statement.targetList ?? [])) {
      const target = object(object(entry).ResTarget);
      const expression = object(target.val);
      const named = expression.ColumnRef
        ? list(object(expression.ColumnRef).fields)
            .map((part) => object(part).String)
            .filter((part) => part !== undefined)
            .map((part) => word(object(part).sval))
            .at(-1)
        : undefined;
      // A star alone in the select list reads columns the catalog names;
      // a star anywhere else is refused while a tag is masked.
      const starred =
        expression.ColumnRef !== undefined &&
        list(object(expression.ColumnRef).fields).some(
          (part) => object(part).A_Star !== undefined,
        );
      const value = starred
        ? resolve(c, object(expression.ColumnRef), scope)
        : evaluate(c, expression, scope, "select", depth + 1);
      expressions.push(expression);
      outputs.push({
        name:
          typeof target.name === "string" ? target.name : (named ?? "?column?"),
        value,
      });
    }
    if (named) {
      const names = outputs.map((o) => fold(o.name));
      if (new Set(names).size !== names.length)
        unchecked("aql", "Name each selected column once.");
    }
    if (statement.whereClause)
      condition(c, statement.whereClause, scope, "where", depth + 1);
    for (const item of list(statement.groupClause ?? []).flatMap(groupItems)) {
      const value =
        position(item, outputs) ?? evaluate(c, item, scope, "group", depth + 1);
      if (value.raw.size) {
        if (!value.bare) refuseRaw(c, value, "group");
        groupable(c, value);
      }
      refuseKey(c, value, "group");
    }
    if (statement.havingClause)
      presence(
        c,
        statement.havingClause,
        scope,
        outputs,
        expressions,
        depth + 1,
      );
    const distinct = list(statement.distinctClause ?? []);
    if (distinct.length > 0) {
      if (distinct.every((item) => Object.keys(object(item)).length === 0))
        for (const o of outputs) {
          groupable(c, o.value);
          refuseKey(c, o.value, "group");
        }
      else
        for (const item of distinct) {
          const value =
            position(object(item), outputs) ??
            evaluate(c, item, scope, "group", depth + 1);
          if (value.raw.size) groupable(c, value);
          refuseKey(c, value, "group");
        }
    }
    // A named window is checked like an inline OVER (L2): it may order or
    // partition by neither a masked value nor a masked aggregate.
    if (statement.windowClause) {
      const windows = nested(c, statement.windowClause, scope, "other", depth);
      if (windows.raw.size) refuseRaw(c, windows, "other");
      const [tag, field] = [...windows.agg][0] ?? [];
      if (tag !== undefined && field !== undefined)
        refuse(
          "masked_field_use",
          tag,
          field,
          `Leave the masked field out of the window. ${field} is masked for you.`,
        );
      refuseSemantic(c, windows, "order");
    }
  }
  for (const raw of list(statement.sortClause ?? [])) {
    const node = object(object(object(raw).SortBy).node);
    let value = position(node, outputs);
    if (!value && node.ColumnRef) {
      const parts = list(object(node.ColumnRef).fields);
      const only = parts.length === 1 ? object(parts[0]).String : undefined;
      const name = only ? fold(word(object(only).sval)) : undefined;
      value = outputs.find((o) => fold(o.name) === name)?.value;
    }
    value ??= evaluate(c, node, scope, "order", depth + 1);
    // A year key sorts by the value its mask shows; anything else masked
    // would reveal the order of real values.
    if (value.raw.size && !yearOnly(c, value)) {
      const [tag, field] = firstRaw(value);
      refuse(
        "masked_field_use",
        tag,
        field,
        `Sort by another field: sorting by ${field} would reveal the order of its real values.`,
      );
    }
    refuseAggregate(c, value, "masked_field_use", "Sort by another field.");
    refuseSemantic(c, value, "order");
  }
  for (const limit of [statement.limitCount, statement.limitOffset]) {
    if (!limit) continue;
    const value = evaluate(c, limit, scope, "other", depth + 1);
    if (value.raw.size || value.agg.size || value.sem.size)
      unchecked("limit", "Use a constant limit.");
  }
  return outputs;
}

/**
 * Proves that a compiled plan uses every column carrying a tag the caller may
 * not unmask only where its mask holds (spec decision 4): as an output value,
 * in GROUP BY under sha256 or sha256_number, and inside an aggregate its tag's
 * aggregates setting allows. `deny` allows nothing. Anything else is refused
 * before rows are requested. It reads the same libpg-query tree as
 * verifyRowPlan and answers which output columns the API must mask.
 */
export async function verifyMaskedPlan(
  sql: string,
  tags: PlanTags,
): Promise<MaskedOutput[]> {
  const c: Checker = {
    tags,
    anyMasked: tags.masked.size > 0,
    nodes: 0,
    kept: [],
    keys: new Set(),
  };
  try {
    let tree: Awaited<ReturnType<typeof prePass>>;
    try {
      tree = await prePass(sql, false);
    } catch (error) {
      if (!(error instanceof PlanShape)) throw error;
      return unchecked("aql", error.suggestion);
    }
    const statement = object(object(tree.stmts?.[0]?.stmt).SelectStmt);
    const outputs = select(c, statement, undefined, 0, true);
    // A step kept rows by an output the answer leaves out: the rows that are
    // missing would tell what no tag of the answer decides.
    const shown = new Set(outputs.flatMap(({ value }) => [...value.keeps]));
    c.kept.forEach((value, index) => {
      if (shown.has(index)) return;
      refuseAggregate(
        c,
        value,
        "masked_field_filter",
        "Show the masked measure, or leave it out of the query.",
      );
      refuseSemantic(c, value, "having");
    });
    return outputs.map(({ name, value }) => ({
      name,
      masked: [...value.raw.keys()].sort(),
      aggregates: [...value.fns].sort(),
      aggregated: [...value.agg.keys()]
        .filter((tag) => !c.keys.has(tag))
        .sort(),
      reads: [...value.cols].sort(),
      yearKey: value.raw.size > 0 && yearOnly(c, value),
      computed: value.computed,
      ...(value.keeps.size > 0 && { kept: true as const }),
    }));
  } catch (error) {
    if (!(error instanceof MaskRefusal) || error.tag === "")
      throw new ServiceError(
        403,
        "masked_field_use",
        "The semantic query could not prove where every masked field is used.",
        undefined,
        {
          field: error instanceof MaskRefusal ? error.field : "aql",
          rule: "A plan that reads a masked field must have a shape the api can check.",
          suggestion:
            error instanceof MaskRefusal
              ? error.suggestion
              : plainColumnsSuggestion(tags.masked.values()),
          cause: error,
        },
      );
    const policy = tags.masked.get(error.tag);
    throw new ServiceError(
      403,
      error.code,
      `${error.field} carries the policy tag ${error.tag}, which is masked for you, and this query uses it where its mask does not hold.`,
      undefined,
      {
        field: error.field,
        value: error.tag,
        rule: `${error.tag}: ${policy?.description ?? "no description is published"}. Its mask is ${policy?.mask ?? "deny"} and its aggregates ${policy?.aggregates ?? "deny"}: a masked field may be an output value, a breakdown under sha256 or sha256_number, a breakdown by its year under year, or inside an aggregate its tag allows.`,
        suggestion: error.suggestion,
      },
    );
  }
}

/** What a compiled plan names, read from its parse tree, names folded. */
export type PlanNames = Readonly<{
  /** Every part of every column reference. */
  columns: ReadonlySet<string>;
  /** Every relation a FROM names, CTEs included. */
  relations: readonly PlanRelation[];
  /** CTE names, which a relation of that name without a schema reads. */
  ctes: ReadonlySet<string>;
  /**
   * The plan selects a star, or could not be read: it may touch any
   * column, so every tag counts as touched.
   */
  everything: boolean;
  /** Every column reference whose parts are all names, each part folded. */
  references: readonly (readonly string[])[];
  /**
   * Every name the plan gives an output or a derived column: select item
   * aliases and the column lists of CTEs and subqueries.
   */
  outputs: ReadonlySet<string>;
  /** The plan selects a star. */
  star: boolean;
  /**
   * The parse tree bindPlan reads; undefined when the plan could not be
   * read, or holds a name the tree does not show whole (`unbindable`).
   */
  tree?: unknown;
  /** A name the parse tree changes, which bindPlan therefore cannot read. */
  unbindable?: string;
}>;

/** planNames' own record while it reads a plan. */
type PlanNamesFound = {
  columns: Set<string>;
  relations: PlanRelation[];
  ctes: Set<string>;
  everything: boolean;
  references: string[][];
  outputs: Set<string>;
  star: boolean;
  tree?: unknown;
  unbindable?: string;
};

/**
 * Table functions that return one column of a scalar type, named by the
 * function (DuckDB, and Postgres without a table alias) or by its table alias
 * (Postgres). Each reads only its arguments.
 */
const SCALAR_TABLE_FUNCTIONS = new Set([
  "generate_series",
  "generate_subscripts",
  "range",
  "unnest",
]);

/**
 * Table functions with output names fixed on every warehouse that has them:
 * `json_each` on DuckDB and Postgres, and `json_each_text`, `jsonb_each` and
 * `jsonb_each_text`, which exist only on Postgres. Each lists the names both
 * warehouses return; `holds` names what DuckDB 1.5.6's `json_each` adds,
 * which Postgres would bind to another source, so such a name is refused.
 */
const NAMED_TABLE_FUNCTIONS = new Map<string, readonly string[]>([
  ["json_each", ["key", "value"]],
  ["json_each_text", ["key", "value"]],
  ["jsonb_each", ["key", "value"]],
  ["jsonb_each_text", ["key", "value"]],
]);
const JSON_EACH_DUCKDB = ["type", "atom", "id", "parent", "fullkey", "path"];

/**
 * The schema every warehouse serves its marts in (SERVED_SCHEMA in
 * `stack/runner/src/metrics_book_runner/warehouses/__init__.py`, and each
 * model's `table_name`, docs/decisions/semantic.md). A fixed name of the
 * project format, not configuration. A base relation in any other schema,
 * such as a run's own or a staged one, is refused.
 */
const SERVED_SCHEMA = "marts";

/**
 * Words DuckDB reads as a join kind and libpg-query as a table alias: in
 * `a semi join b`, DuckDB hides b while Postgres's grammar sees an inner join
 * of a, aliased `semi`, and b. A source under one of these names is refused.
 */
const DUCKDB_JOIN_WORDS = new Set(["anti", "asof", "positional", "semi"]);

/** The join kinds bindPlan reads: what ON, CROSS JOIN and the outer joins parse to. */
const JOIN_TYPES = new Set([
  "JOIN_INNER",
  "JOIN_LEFT",
  "JOIN_FULL",
  "JOIN_RIGHT",
]);

/**
 * The native functions anfra's AQL reference shows its SQL passthrough
 * calling (`sql-passthrough-functions.md` in anfra's `anfra-aql` skill), each
 * reading only its arguments. `greatest`, `current_date`, `substring` and the
 * aggregates there are an expression of their own or on
 * MASKED_PLAN_FUNCTIONS already. strptime (DuckDB) and to_date and
 * to_timestamp (PostgreSQL) parse their text argument by a format argument.
 */
const PASSTHROUGH_FUNCTIONS = [
  "concat_ws",
  "convert_tz",
  "date",
  "date_add",
  "date_sub",
  "group_concat",
  "listagg",
  "regexp_like",
  "starts_with",
  "strptime",
  "string_agg",
  "to_date",
  "to_timestamp",
];

/**
 * The only functions bindPlan accepts in a project that declares a policy
 * tag, for every caller (docs/decisions/masking_binding.md): each reads only
 * its arguments, so binding the arguments binds every column it reads.
 * MASKED_PLAN_FUNCTIONS holds every function the recorded anfra 0.24.0 plans
 * and the end-to-end suite call; `btrim` is how libpg-query reads `TRIM(x)`.
 * A function off this list may read a column no reference names, as DuckDB's
 * `COLUMNS('re')` does, and is refused. A name in a schema other than
 * pg_catalog never passes.
 */
export const BOUND_PLAN_FUNCTIONS: ReadonlySet<string> = new Set([
  ...MASKED_PLAN_FUNCTIONS,
  "btrim",
  // AQL's split_part compiles to the native one on both warehouses
  // (masked-plan-functions_security_test.ts).
  "split_part",
  ...PASSTHROUGH_FUNCTIONS,
]);

/**
 * Native functions that read beyond their arguments on DuckDB or Postgres:
 * files, URLs, relations or SQL named by text, settings and variables, the
 * catalog, sequences, large objects, other servers and session state. The
 * natives a dataset's definitions name through a passthrough
 * (governedPassthroughNatives) never add one of these: a governed native
 * here is refused in the plan like any call off BOUND_PLAN_FUNCTIONS
 * (security recheck M1, 6 December 2026). A definition that needs such a
 * read gets it from a dbt model instead.
 *
 * Read from duckdb_functions() of DuckDB 1.5 and 2.0 (every table function and
 * table macro, and the scalars that read the catalog, settings, variables, the
 * query or a sequence), DuckDB's core extensions' readers (a function an
 * extension loads on first use is not in that catalog until then, so each
 * such name is added by hand, as the autocomplete extension's are), and PostgreSQL
 * 18's documentation and pg_proc: System Information Functions and Operators, System
 * Administration Functions, XML Functions, Sequence Manipulation Functions,
 * Large Objects, and the dblink, tablefunc, pageinspect and pgstattuple
 * modules. A name off both lists is not thereby safe: this list bounds the
 * governed allowance; it does not replace review of a definition
 * (docs/security/threat_model.md, B3).
 */
export const READS_BEYOND_ARGUMENTS: ReadonlySet<string> = new Set([
  // DuckDB: files, relations and SQL named by text.
  "glob",
  "query",
  "query_table",
  "sniff_csv",
  "summary",
  "histogram",
  "histogram_values",
  "seq_scan",
  "arrow_scan",
  "arrow_scan_dumb",
  "pandas_scan",
  "python_map_function",
  "columns",
  "unpivot",
  "json_execute_serialized_sql",
  "json_serialize_sql",
  "json_deserialize_sql",
  "json_serialize_plan",
  "stats",
  "checkpoint",
  "force_checkpoint",
  "enable_logging",
  "disable_logging",
  "enable_profiling",
  "disable_profiling",
  "truncate_duckdb_logs",
  "which_secret",
  "load_aws_credentials",
  "test_all_types",
  "test_vector_types",
  "icu_calendar_names",
  "dbgen",
  "dsdgen",
  "match_bm25",
  // Both: settings, variables, the session and the catalog.
  "getvariable",
  "getenv",
  "current_setting",
  "set_config",
  "current_query",
  "current_query_id",
  "current_database",
  "current_catalog",
  "current_schema",
  "current_schemas",
  "current_role",
  "current_user",
  "session_user",
  "user",
  "getpgusername",
  "current_connection_id",
  "current_transaction_id",
  "in_search_path",
  "version",
  "col_description",
  "obj_description",
  "shobj_description",
  "format_type",
  "format_pg_type",
  "map_to_pg_oid",
  "row_security_active",
  "satisfies_hash_partition",
  "inet_client_addr",
  "inet_client_port",
  "inet_server_addr",
  "inet_server_port",
  "acldefault",
  "aclexplode",
  "makeaclitem",
  // Both: sequences.
  "nextval",
  "currval",
  "lastval",
  "setval",
  // Postgres: SQL text, relations named by text, and XML queries.
  "ts_stat",
  "ts_rewrite",
  "connectby",
  "xpath",
  "xpath_exists",
  // Postgres: large objects, index maintenance and pages.
  "loread",
  "lowrite",
  "gin_clean_pending_list",
  "get_raw_page",
  "heap_page_items",
  "page_header",
  // Postgres 18: a relation named by text, the session and the catalog.
  "regclass",
  "currtid2",
  "system_user",
  "get_current_ts_config",
  "ts_debug",
  "amvalidate",
  "fmgr_c_validator",
  "fmgr_internal_validator",
  "fmgr_sql_validator",
  // DuckDB: storage, the log and session side effects.
  "get_block_size",
  "write_log",
  "setseed",
  "sleep_ms",
  // DuckDB: the autocomplete extension, loaded on first use, so
  // duckdb_functions() does not list it until then. It parses SQL named by
  // text and switches the parser.
  "sql_auto_complete",
  "check_peg_parser",
  "enable_peg_parser",
  "disable_peg_parser",
  // DuckDB 2.0: switches the parser, starts and ends outside resources
  // through functions named by text, and reads a table and an index named by
  // text.
  "add_grammar_extension",
  "remove_grammar_extension",
  "create_external_resource",
  "destroy_external_resource",
  "register_external_resource",
  "deregister_external_resource",
  "register_external_resource_type",
  "index_key",
  // DuckDB's extensions, by their entries in 2.0.1's extension_entries.hpp:
  // they parse or run SQL named by text, start or ask a server, or read a
  // table, an index or a file named by text.
  "sql_tokenize",
  "scan_data_from_quack_client",
  "whoami",
  "gpu_execution",
  "start_ui",
  "start_ui_server",
  "stop_ui_server",
  "ui_is_started",
  "sqlsmith",
  "fuzzyduck",
  "fuzz_all_functions",
  "reduce_sql_statement",
  "set_iceberg_schema_properties",
  "set_iceberg_table_properties",
  "remove_iceberg_schema_properties",
  "remove_iceberg_table_properties",
  "rtree_index_dump",
  "shapefile_meta",
  "vss_join",
  "vss_match",
]);

/**
 * Name forms that read beyond their arguments: every DuckDB reader
 * (`read_*`, `parquet_*`, `iceberg_*`, `delta_*`, `sqlite_*`, `postgres_*`,
 * `mysql_*`, `odbc_*`, `st_read*`, `http_*`, `ducklake_*`, `avro_*`,
 * `glue_*`, `aws_*`, `__aws__*`, `s3_*`, `s3tables_*`, `cloudformation_*`,
 * `quack_*`, `sirius_*`, `*_scan`),
 * DuckDB's catalog and generators (`duckdb_*`, `pragma_*`, `tpch*`,
 * `tpcds*`), Postgres' system functions (`pg_*`, `to_reg*`,
 * `has_*_privilege`, `txid_*`, `lo_*`, `dblink*`, `crosstab*`, `brin_*`,
 * `binary_upgrade_*`, `pgstat*`, `bt_*`) and the XML query functions
 * (`*_to_xml*`, `xml*`).
 */
const READS_BEYOND_ARGUMENTS_FORMS =
  /^(?:read_|parquet_|iceberg_|delta_|sqlite_|postgres_|mysql_|odbc_|st_read|http_|ducklake_|avro_|glue_|aws_|__aws__|s3_|s3tables_|cloudformation_|quack_|sirius_|duckdb_|pragma_|tpch|tpcds|pg_|to_reg|txid_|lo_|dblink|crosstab|brin_|binary_upgrade_|pgstat|bt_|xml)|_to_xml|_scan$|^has_\w*_privilege$/;

/**
 * Whether a folded native function name reads beyond its arguments on
 * either warehouse: on READS_BEYOND_ARGUMENTS or of one of its name forms.
 */
export const readsBeyondArguments = (fn: string): boolean =>
  READS_BEYOND_ARGUMENTS.has(fn) || READS_BEYOND_ARGUMENTS_FORMS.test(fn);

/** The operator kinds bindPlan reads; each reads only its operands. */
const OPERATOR_KINDS = new Set([
  "AEXPR_OP",
  "AEXPR_OP_ANY",
  "AEXPR_OP_ALL",
  "AEXPR_DISTINCT",
  "AEXPR_NOT_DISTINCT",
  "AEXPR_NULLIF",
  "AEXPR_IN",
  "AEXPR_LIKE",
  "AEXPR_ILIKE",
  "AEXPR_BETWEEN",
  "AEXPR_NOT_BETWEEN",
  "AEXPR_BETWEEN_SYM",
  "AEXPR_NOT_BETWEEN_SYM",
]);

/** The subquery links bindPlan reads. */
const SUBLINK_TYPES = new Set([
  "EXISTS_SUBLINK",
  "ALL_SUBLINK",
  "ANY_SUBLINK",
  "EXPR_SUBLINK",
  "ARRAY_SUBLINK",
]);

/** The date and time values bindPlan reads; none reads a column. */
const VALUE_FUNCTIONS = new Set([
  "SVFOP_CURRENT_DATE",
  "SVFOP_CURRENT_TIMESTAMP",
  "SVFOP_CURRENT_TIMESTAMP_N",
  "SVFOP_LOCALTIMESTAMP",
  "SVFOP_LOCALTIMESTAMP_N",
]);

// Text converted to a date or time may be relative to when SQL executes.
// Only an absolute literal proves that a temporal cast can be replayed.
const TEMPORAL_TYPES = new Set([
  "date",
  "time",
  "timetz",
  "timestamp",
  "timestamptz",
]);
const REPLAY_CAST_TYPES = new Set([
  "bool",
  "boolean",
  "int2",
  "int4",
  "int8",
  "integer",
  "bigint",
  "smallint",
  "float4",
  "float8",
  "real",
  "double",
  "numeric",
  "decimal",
  "text",
  "varchar",
  "bpchar",
]);
const absoluteDate = (node: unknown) =>
  node !== undefined &&
  node !== null &&
  /^\d{4}-\d{2}-\d{2}(?:[t ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:z|[+-]\d{2}(?::?\d{2})?)?)?$/iu.test(
    constant(node) ?? "",
  );
// A whole count of interval units: INTERVAL '1' day as DuckDB writes it, or
// INTERVAL '1 day' as Postgres does. Interval input never reads the clock on
// either warehouse; anything but a count and one named unit still runs.
const intervalCount = (node: unknown) =>
  node !== undefined &&
  node !== null &&
  /^\d{1,9}(?: (?:microsecond|millisecond|second|minute|hour|day|week|month|year)s?)?$/u.test(
    constant(node) ?? "",
  );

// anfra's week grain: CAST(c AS date) + (-MOD(EXTRACT(DOW FROM c) ...) days.
// A column cast to date replays only beside an EXTRACT of the same column in
// the same expression. EXTRACT binds a date, time, timestamp or interval and
// never text, on DuckDB and on Postgres, so the column holds no text to read
// as the clock and its cast reads the same value on every run. A subquery
// between them is another scope, and is not searched.
const isNode = (value: unknown): value is Obj =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const columnKey = (node: unknown): string | undefined => {
  const ref = isNode(node) && isNode(node.ColumnRef) ? node.ColumnRef : null;
  return ref && Array.isArray(ref.fields)
    ? JSON.stringify(ref.fields)
    : undefined;
};
const extractsFrom = (value: unknown, key: string, depth: number): boolean => {
  if (depth > 400) return false;
  if (Array.isArray(value))
    return value.some((item) => extractsFrom(item, key, depth + 1));
  if (!isNode(value)) return false;
  for (const [kind, inner] of Object.entries(value)) {
    if (kind === "SubLink" || kind === "SelectStmt") continue;
    if (kind === "FuncCall" && isNode(inner)) {
      const names = Array.isArray(inner.funcname)
        ? inner.funcname.map((name) =>
            isNode(name) && isNode(name.String) ? name.String.sval : undefined,
          )
        : [];
      const argumentList = Array.isArray(inner.args) ? inner.args : [];
      if (
        names.length === 2 &&
        names[0] === "pg_catalog" &&
        names[1] === "extract" &&
        argumentList.length === 2 &&
        columnKey(argumentList[1]) === key
      )
        return true;
    }
    if (extractsFrom(inner, key, depth + 1)) return true;
  }
  return false;
};
const weekDateCast = (operand: unknown, other: unknown): Obj | undefined => {
  const cast =
    isNode(operand) && isNode(operand.TypeCast) ? operand.TypeCast : null;
  if (cast === null || !isNode(cast.typeName)) return undefined;
  const names = cast.typeName.names;
  const type =
    Array.isArray(names) && names.length === 1 && isNode(names[0])
      ? (names[0].String as Obj | undefined)?.sval
      : undefined;
  const key = columnKey(cast.arg);
  return type === "date" &&
    cast.typeName.arrayBounds === undefined &&
    key !== undefined &&
    extractsFrom(other, key, 0)
    ? cast
    : undefined;
};

// Parse tree nodes that read something other than their arguments:
// XMLTABLE, the XML constructors and JSON_TABLE.
const READING_NODES = new Set([
  "RangeTableFunc",
  "XmlExpr",
  "XmlSerialize",
  "JsonTable",
]);

// Parse tree keys that write or lock, wherever they sit, and how a refusal
// names them.
const WRITING_KEYS = new Map([
  ["InsertStmt", "InsertStmt"],
  ["UpdateStmt", "UpdateStmt"],
  ["DeleteStmt", "DeleteStmt"],
  ["MergeStmt", "MergeStmt"],
  ["lockingClause", "a locking clause"],
  ["intoClause", "SELECT INTO"],
]);

/**
 * The most compiled SQL the plan wall reads: what query_execution records
 * (query_execution_sql_bytes_check). A larger plan is refused by its size
 * before it is read, as query_sql_too_large.
 */
export const PLAN_MAX_BYTES = 256 * 1024;

/**
 * The first function or construct of a compiled plan that may read more than
 * its arguments, for every plan of every project, policy tags or none
 * (security review, 6 December 2026): a call off BOUND_PLAN_FUNCTIONS or in a
 * schema other than pg_catalog, a function in FROM other than the table
 * functions bindPlan reads (unnest, generate_series, range,
 * generate_subscripts, json_each and its kin), an XML or JSON table
 * construct, a session value such as current_user, or a cast to a catalog
 * (`reg*`) or xml type. The plan must be exactly one SELECT, with no INTO,
 * locking clause, INSERT, UPDATE, DELETE or MERGE anywhere in it, a CTE or
 * subquery included: COPY, SET or a second statement is refused by its kind.
 * A plan libpg-query cannot read returns "the plan", which fails closed.
 *
 * `governed` adds the native functions the dataset's own definitions in git
 * name through a passthrough (governedPassthroughNatives), but never one on
 * READS_BEYOND_ARGUMENTS. Caller AQL gets only BOUND_PLAN_FUNCTIONS, from the
 * caller passthrough allowlist (passthroughOffList), which reads AQL before
 * anfra compiles it; this is the second wall, on the SQL anfra compiled.
 */
export async function planFunctionOffList(
  sql: string,
  governed: ReadonlySet<string> = new Set(),
  use: "execute" | "replay" = "execute",
): Promise<string | undefined> {
  let tree: unknown;
  try {
    if (Buffer.byteLength(sql) > PLAN_MAX_BYTES) return "the plan";
    tree = await planTree(sql);
  } catch {
    return "the plan";
  }
  const statements = (tree as Obj | null)?.stmts;
  if (!Array.isArray(statements) || statements.length !== 1)
    return "more than one statement";
  const statement = ((statements[0] as Obj | null)?.stmt ?? null) as Obj | null;
  const kind = statement === null ? undefined : Object.keys(statement)[0];
  if (kind !== "SelectStmt" || Object.keys(statement ?? {}).length !== 1)
    return kind ?? "the plan";
  const select = statement?.SelectStmt as Obj | undefined;
  if (select?.intoClause !== undefined) return "SELECT INTO";
  if (select?.lockingClause !== undefined) return "a locking clause";
  let offending: string | undefined;
  // The week grain's column casts to date, found at their expression.
  const weekCasts = new WeakSet<Obj>();
  const nameOf = (value: unknown) => {
    try {
      return strings(value).map(fold);
    } catch {
      return [];
    }
  };
  const walk = (value: unknown, depth: number): void => {
    if (offending !== undefined) return;
    if (depth > 400) {
      offending = "the plan";
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    if (value === null || typeof value !== "object") return;
    for (const [kind, inner] of Object.entries(value as Obj)) {
      // A valid query may depend on the clock or sample different rows on
      // each execution. Such a query still runs, but cannot supply later reads.
      if (
        use === "replay" &&
        (kind === "RangeTableSample" || kind === "SQLValueFunction")
      ) {
        offending = kind;
        return;
      }
      if (use === "replay" && kind === "A_Expr" && isNode(inner)) {
        const left = weekDateCast(inner.lexpr, inner.rexpr);
        const right = weekDateCast(inner.rexpr, inner.lexpr);
        if (left) weekCasts.add(left);
        if (right) weekCasts.add(right);
      }
      if (use === "replay" && kind === "A_Const") {
        const literal = constant({ A_Const: inner });
        if (
          literal !== undefined &&
          // A range or array input can implicitly convert any element to a
          // date. Its own parser also interprets backslash escapes. Postgres
          // reads the word beside any character but a letter: '_now',
          // 'today_' and 'today10:00' too.
          (literal.includes("\\") ||
            /(?<![a-z])(?:now|today|tomorrow|yesterday)(?![a-z])/u.test(
              literal,
            ))
        ) {
          offending = "a relative date or time";
          return;
        }
      }
      if (READING_NODES.has(kind)) {
        offending = kind;
        return;
      }
      // A write or a lock anywhere: in a CTE, a subquery or a set operation
      // as at the top (recheck L2).
      if (WRITING_KEYS.has(kind)) {
        offending = WRITING_KEYS.get(kind);
        return;
      }
      // A function in FROM: only a table function that reads its arguments,
      // and then only its arguments are walked.
      if (kind === "RangeFunction") {
        const functions = (inner as Obj | null)?.functions;
        if (!Array.isArray(functions)) {
          offending = "a function in FROM";
          return;
        }
        for (const entry of functions as unknown[]) {
          const pair = (entry as Obj | null)?.List as Obj | undefined;
          const call = (
            (Array.isArray(pair?.items) ? pair.items[0] : entry) as Obj | null
          )?.FuncCall as Obj | undefined;
          const names = nameOf(call?.funcname);
          const fn = names.length === 1 ? (names[0] ?? "") : "";
          if (
            call === undefined ||
            (!SCALAR_TABLE_FUNCTIONS.has(fn) && !NAMED_TABLE_FUNCTIONS.has(fn))
          ) {
            offending = `${names.join(".") || "a function"} in FROM`;
            return;
          }
          walk(call.args, depth + 1);
        }
        continue;
      }
      if (kind === "FuncCall") {
        const names = nameOf((inner as Obj | null)?.funcname);
        const fn = names.at(-1) ?? "";
        const builtin =
          names.length === 1 ||
          (names.length === 2 && names[0] === "pg_catalog");
        if (
          use === "replay" &&
          fn === "date" &&
          !absoluteDate(((inner as Obj).args as unknown[] | undefined)?.[0])
        ) {
          offending = "a date conversion";
          return;
        }
        // The governed allowance never adds a function that reads beyond
        // its arguments (READS_BEYOND_ARGUMENTS).
        const governedHere =
          use === "execute" && governed.has(fn) && !readsBeyondArguments(fn);
        if (!builtin || (!BOUND_PLAN_FUNCTIONS.has(fn) && !governedHere)) {
          offending = names.join(".") || "a function";
          return;
        }
      }
      if (kind === "SQLValueFunction") {
        const op = (inner as Obj | null)?.op;
        if (typeof op !== "string" || !VALUE_FUNCTIONS.has(op)) {
          offending = typeof op === "string" ? op : "a session value";
          return;
        }
      }
      if (kind === "TypeCast") {
        const cast = inner as Obj;
        const typeName = cast.typeName as Obj;
        const names = nameOf(typeName.names);
        const type = names.at(-1);
        // A leading underscore is the array type: _regclass, _xml.
        const base = type?.startsWith("_") ? type.slice(1) : type;
        if (
          use === "replay" &&
          (type === undefined ||
            (names.length !== 1 &&
              !(names.length === 2 && names[0] === "pg_catalog")) ||
            typeName.arrayBounds !== undefined ||
            !(
              REPLAY_CAST_TYPES.has(type) ||
              (TEMPORAL_TYPES.has(type) && absoluteDate(cast.arg)) ||
              (type === "interval" && intervalCount(cast.arg)) ||
              weekCasts.has(cast)
            ))
        ) {
          offending = "a cast without a stable input conversion";
          return;
        }
        if (type === undefined || base?.startsWith("reg") || base === "xml") {
          offending = `a cast to ${type ?? "an unnamed type"}`;
          return;
        }
      }
      walk(inner, depth + 1);
    }
  };
  walk(tree, 0);
  return offending;
}

/** The select clauses bindPlan reads; INTO, FOR UPDATE and VALUES refuse. */
const SELECT_KEYS = new Set([
  "distinctClause",
  "targetList",
  "fromClause",
  "whereClause",
  "groupClause",
  "groupDistinct",
  "havingClause",
  "windowClause",
  "sortClause",
  "limitOffset",
  "limitCount",
  "limitOption",
  "withClause",
  "op",
  "all",
  "larg",
  "rarg",
]);

/** A list the parse tree may leave out, as empty. */
const items = (value: unknown): unknown[] =>
  value === undefined || value === null ? [] : list(value);
/** Names the parse tree may leave out, as none. */
const names = (value: unknown): string[] =>
  value === undefined || value === null ? [] : strings(value);

/** What bindPlan refuses (docs/decisions/masking_binding.md). */
export type Unbound = {
  /**
   * `source`: the name may bind to a column of `relation` the record does
   * not list. `nothing`: no source in scope binds it. `position`: a star over
   * `relation`, which may hold columns the record does not list, is read by
   * position. `relation`: the plan reads `column`, a relation the record
   * does not know. `function`: the plan calls `column`, a function or
   * operator off BOUND_PLAN_FUNCTIONS. `shape`: the plan holds `construct`,
   * or a parse tree the binder does not read.
   */
  reason: "source" | "nothing" | "position" | "relation" | "function" | "shape";
  relation?: string;
  column: string;
  construct?: string;
};

/**
 * What a plan returns, in order: named outputs, or a star's columns from a
 * source that may hold more than the record lists (`open`), in an order only
 * the warehouse knows. An unnamed output is null.
 */
export type PlanOutput = {
  segments: { columns: (string | null)[]; open?: string }[];
};

/**
 * The columns a bound plan reads of each base relation, by the mart the
 * record knows it as: `*` where it selects a star of that relation.
 */
export type PlanReads = ReadonlyMap<string, ReadonlySet<string>>;

/** A bound plan's output and reads, or the first reference it could not bind. */
export type Binding =
  { output: PlanOutput; reads: PlanReads } | { unbound: Unbound };

/** A base relation's recorded columns, and the mart a refusal names. */
export type RecordedColumns = (
  relation: PlanRelation,
) => { mart: string; columns: ReadonlySet<string> } | undefined;

/** An output no name can match: each warehouse names an expression its own way. */
const UNNAMED = "\u0000";

/**
 * The columns a select returns or a source offers, in order where known.
 * `star` names the relation a star or base relation reads, which may hold
 * columns its record does not list. `holds` names columns one warehouse
 * alone returns. `segments` is a select's output, as PlanOutput. `bases`
 * names the marts whose own columns the source offers: a base relation's, or
 * those an aliased join hides. A CTE or subquery has none, since its own
 * select read them.
 */
type Shape = {
  columns: string[];
  bases?: readonly string[];
  star?: string;
  holds?: readonly string[];
  segments?: PlanOutput["segments"];
};
/** A source a select reads: `key` is the name a qualified reference uses. */
type Source = Shape & { key: string };
type BindScope = {
  sources: Source[];
  /** The select list's aliases. */
  aliases: Set<string>;
  parent: BindScope | undefined;
  /**
   * FROM items before a subquery that is not LATERAL: DuckDB binds a name
   * there (implicit LATERAL), Postgres in the enclosing selects.
   */
  duckdbOnly?: boolean;
};
/** Where a reference stands: a bare ORDER BY item binds an alias first. */
type Clause = "select" | "order" | "other";

class Refusal extends Error {
  constructor(readonly unbound: Unbound) {
    super(unbound.reason);
  }
}
const refuseBinding = (unbound: Unbound): never => {
  throw new Refusal(unbound);
};
const refuseShape = (construct: string): never =>
  refuseBinding({ reason: "shape", column: "aql", construct });
/** A source may hold a name it does not list. */
const open = (shape: Shape) =>
  shape.star !== undefined || shape.columns.includes(UNNAMED);
/** A source may bind the name: it lists it, holds it on one warehouse, or may hold any. */
const mayHold = (source: Source, name: string) =>
  source.columns.includes(name) ||
  source.holds?.includes(name) === true ||
  open(source);
const sourceOf = (shape: Shape, key: string): Source => ({ ...shape, key });
/**
 * Adds a FROM item's source to its select. A name two sources share, or one
 * DuckDB reads as a join kind, is refused rather than left to the warehouse.
 */
const addSource = (scope: BindScope, source: Source): void => {
  if (DUCKDB_JOIN_WORDS.has(source.key)) refuseShape(`${source.key} as a name`);
  if (
    source.key !== "" &&
    scope.sources.some((each) => each.key === source.key)
  )
    refuseShape(`two sources named ${source.key}`);
  distinct(source);
  scope.sources.push(source);
};
/**
 * A shape's output segments: a select's or an aliased join's own, or one
 * segment for a base relation, CTE or table function.
 */
const segmentsOf = (shape: Shape): PlanOutput["segments"] =>
  shape.segments ?? [
    {
      columns: shape.columns.map((name) => (name === UNNAMED ? null : name)),
      ...(shape.star !== undefined && { open: shape.star }),
    },
  ];
/**
 * Where a name a source lists may bind to another of its columns: a second
 * column it lists under that name, or an open segment beside it, which may
 * hold one. Postgres reports the name as ambiguous and DuckDB binds the
 * first (binder round 3 recheck). Returns the relation to refuse at.
 */
const shadowed = (source: Source, name: string): string | undefined => {
  if (source.columns.filter((each) => each === name).length > 1)
    return source.key;
  return segmentsOf(source).find(
    (segment) => segment.open !== undefined && !segment.columns.includes(name),
  )?.open;
};
/**
 * The output segments of the sources a star reads. A source whose own
 * output holds an open segment beside any other is refused: its columns'
 * positions are known to no one but the warehouse (binder round 3 L1).
 */
const starSegments = (sources: readonly Source[]): PlanOutput["segments"] =>
  sources.flatMap((source) => {
    const segments = segmentsOf(source);
    const open = segments.find((segment) => segment.open !== undefined);
    if (open?.open !== undefined && segments.length > 1)
      refuseBinding({ reason: "position", relation: open.open, column: "*" });
    return segments;
  });
/** A function call's name when bindPlan accepts it, in no schema or pg_catalog. */
const boundFunction = (parts: readonly string[]): string | undefined => {
  const fn = parts.at(-1) ?? "";
  const builtin =
    parts.length === 1 || (parts.length === 2 && parts[0] === "pg_catalog");
  return builtin && BOUND_PLAN_FUNCTIONS.has(fn) ? fn : undefined;
};

/** Keys whose string value names a relation, alias, CTE, output or window. */
const NAME_KEYS = new Set([
  "relname",
  "schemaname",
  "catalogname",
  "aliasname",
  "ctename",
  "name",
  "refname",
]);
const QUOTED_NAME = "quoted name ";
/** The name exactNames refused, from a refusal's construct; undefined for any other. */
export const refusedName = (construct: string | undefined) =>
  construct?.startsWith(`${QUOTED_NAME}"`) === true
    ? construct.slice(QUOTED_NAME.length + 1, -1)
    : undefined;
/**
 * Refuses a plan holding a name Postgres and DuckDB may bind differently
 * (binder round 4 H1). libpg-query folds an unquoted name to lower case, as
 * Postgres does, and keeps a quoted one as written. Postgres then compares
 * names exactly and DuckDB without case, so a quoted name with a capital,
 * or with any letter case folding changes, is refused; every name left
 * reads the same on both. Two names that fold alike are refused as well.
 */
const exactNames = (tree: unknown): void => {
  const seen = new Map<string, string>();
  const check = (name: string) => {
    const folded = name.normalize("NFKC").toUpperCase().toLowerCase();
    if (
      name !== name.normalize("NFC") ||
      name !== name.toUpperCase().toLowerCase() ||
      (seen.get(folded) ?? name) !== name
    )
      refuseShape(`${QUOTED_NAME}"${name}"`);
    seen.set(folded, name);
  };
  const walk = (value: unknown, depth: number): void => {
    if (depth > 2000) refuseShape("depth");
    if (Array.isArray(value)) {
      for (const each of value) walk(each, depth + 1);
      return;
    }
    if (value === null || typeof value !== "object") return;
    for (const [key, inner] of Object.entries(value)) {
      if (key === "String") check(word(object(inner).sval));
      else if (NAME_KEYS.has(key) && typeof inner === "string") check(inner);
      walk(inner, depth + 1);
    }
  };
  walk(tree, 0);
};
/**
 * Refuses a source that names one column twice, or a column DuckDB alone
 * returns beside it: DuckDB renames a repeated name inside a subquery, CTE
 * or join to `name_1`, which may be a name the source lists too, and
 * Postgres keeps both (binder round 4 L3).
 */
const distinct = (shape: Shape): void => {
  const twice = shape.columns.find(
    (name, index) =>
      name !== UNNAMED &&
      (shape.columns.indexOf(name) !== index ||
        shape.holds?.includes(name) === true),
  );
  if (twice !== undefined) refuseShape(`two columns named ${twice}`);
};

/**
 * Binds every column reference of a compiled plan as DuckDB and Postgres
 * both bind it, and returns the plan's output, or the first reference it
 * cannot bind to a column the lineage record lists
 * (docs/decisions/masking_binding.md). It reads a closed set of node types,
 * clauses and functions and refuses everything else. The record is a lower
 * bound: a base relation, or a star of one, may hold a column the record
 * lacks, so a name it does not list stops the search there and is refused.
 */
export function bindPlan(tree: unknown, recorded: RecordedColumns): Binding {
  type Ctes = Map<string, Shape>;

  // What each bound reference reads. A name an aliased join offers counts for
  // every relation behind the join.
  const reads = new Map<string, Set<string>>();
  const read = (source: Source, name: string): void => {
    for (const mart of source.bases ?? [])
      reads.set(mart, (reads.get(mart) ?? new Set()).add(name));
  };

  // An unqualified name binds in the innermost select with a source that
  // lists it, and no other source there that may hold it; a select on the
  // way whose source may hold it stops the search.
  const bindName = (name: string, scope: BindScope, clause: Clause): void => {
    if (clause === "order" && scope.aliases.has(name)) return;
    // A source whose output names are unknown may hold the name, but SQL
    // almost always passes on to an enclosing select: the refusal names the
    // relation there, if one may hold it.
    let unnamed: Source | undefined;
    const refuseAt = (relation: string) =>
      refuseBinding({ reason: "source", relation, column: name });
    for (let at: BindScope | undefined = scope; at; at = at.parent) {
      if (at.duckdbOnly) {
        // DuckDB binds here, Postgres further out: refused unless no source
        // here may hold the name.
        const here = at.sources.find((source) => mayHold(source, name));
        if (here) refuseAt(here.star ?? here.key);
        continue;
      }
      const holder = at.sources.find((source) => source.holds?.includes(name));
      if (holder) refuseAt(holder.key);
      const lister = at.sources.find((source) => source.columns.includes(name));
      if (lister) {
        if (unnamed) refuseAt(unnamed.key);
        const shadow = shadowed(lister, name);
        if (shadow !== undefined) refuseAt(shadow);
        // Any other source here that may hold the name is refused, not
        // left to the warehouse: DuckDB's SEMI and ANTI joins hide a source
        // Postgres reads, so one binds where the other reports ambiguity.
        const other = at.sources.find(
          (source) => source !== lister && mayHold(source, name),
        );
        if (other) refuseAt(other.star ?? other.key);
        read(lister, name);
        return;
      }
      const base = at.sources.find((source) => source.star !== undefined);
      if (base?.star !== undefined) refuseAt(base.star);
      unnamed ??= at.sources.find(open);
    }
    if (unnamed) refuseAt(unnamed.key);
    // No select in scope may hold the name: DuckDB binds an alias outside
    // the select list, and Postgres refuses the plan.
    if (clause !== "select" && scope.aliases.has(name)) return;
    refuseBinding({ reason: "nothing", column: name });
  };

  const bindColumn = (source: Source, name: string): void => {
    if (source.columns.includes(name)) {
      const shadow = shadowed(source, name);
      if (shadow !== undefined)
        refuseBinding({ reason: "source", relation: shadow, column: name });
      read(source, name);
      return;
    }
    refuseBinding({
      reason: mayHold(source, name) ? "source" : "nothing",
      relation: source.star ?? source.key,
      column: name,
    });
  };

  /** Whether this select or one around it has a source called `key`. */
  const offers = (scope: BindScope | undefined, key: string): boolean => {
    for (let at = scope; at; at = at.parent)
      if (at.sources.some((source) => source.key === key)) return true;
    return false;
  };

  const reference = (node: Obj, scope: BindScope, clause: Clause): void => {
    const parts = items(node.fields).map((part) => object(part));
    // A star outside the select list reads every column, unnamed.
    if (parts.some((part) => part.A_Star))
      refuseBinding({ reason: "position", column: "*" });
    const path = parts.map((part) => word(object(part.String).sval));
    const [first = "", second = ""] = path;
    if (path.length === 1) {
      bindName(first, scope, clause);
      return;
    }
    // Both warehouses read three or four parts as schema, relation and
    // column before an alias and a field; anfra emits two.
    if (path.length > 2) refuseShape("column reference of more than two parts");
    // `q.column` binds in the innermost select with a source called q.
    // DuckDB reads `q.column` as a field of a column q first, so a select
    // passed on the way whose source may hold a column q stops the search.
    let passed: Source | undefined;
    for (let at: BindScope | undefined = scope; at; at = at.parent) {
      const named = at.sources.find((source) => source.key === first);
      if (named) {
        // DuckDB binds here, Postgres to a source called q in an enclosing
        // select, and it refuses the plan where none has one.
        if (at.duckdbOnly && offers(at.parent, first))
          refuseBinding({
            reason: "source",
            relation: named.star ?? named.key,
            column: second,
          });
        if (passed)
          refuseBinding({
            reason: "source",
            relation: passed.star ?? passed.key,
            column: first,
          });
        bindColumn(named, second);
        return;
      }
      passed ??= at.sources.find((source) => mayHold(source, first));
    }
    // DuckDB reads `column.field` as a field inside a column.
    bindName(first, scope, clause);
  };

  const call = (fn: Obj): void => {
    const parts = names(fn.funcname);
    const name = boundFunction(parts);
    if (name === undefined)
      refuseBinding({ reason: "function", column: parts.join(".") });
    // count(*) counts rows; any other f(*) may read every column, as
    // DuckDB's COLUMNS(*) does.
    if (fn.agg_star === true && name !== "count")
      refuseBinding({ reason: "function", column: `${name ?? ""}(*)` });
    if (fn.func_variadic === true)
      refuseBinding({ reason: "function", column: `${name ?? ""}(variadic)` });
  };

  const operator = (expr: Obj): void => {
    const parts = names(expr.name);
    const name = parts.join(".");
    if (typeof expr.kind !== "string" || !OPERATOR_KINDS.has(expr.kind))
      refuseShape(String(expr.kind));
    // `#n` is DuckDB's positional reference, and Postgres has no prefix #.
    if (parts.length !== 1 || name.includes("#"))
      refuseBinding({ reason: "function", column: name });
  };

  // Every expression node bindPlan reads, and the fields that hold its
  // operands; any other node refuses.
  const OPERANDS: Record<string, readonly string[]> = {
    A_Const: [],
    SQLValueFunction: [],
    TypeCast: ["arg"],
    A_Expr: ["lexpr", "rexpr"],
    BoolExpr: ["args"],
    CaseExpr: ["arg", "args", "defresult"],
    CaseWhen: ["expr", "result"],
    CoalesceExpr: ["args"],
    MinMaxExpr: ["args"],
    NullTest: ["arg"],
    BooleanTest: ["arg"],
    A_ArrayExpr: ["elements"],
    List: ["items"],
    SortBy: ["node"],
    GroupingSet: ["content"],
    FuncCall: ["args", "agg_order", "agg_filter"],
    WindowDef: ["partitionClause", "orderClause", "startOffset", "endOffset"],
  };

  const expression = (
    value: unknown,
    scope: BindScope,
    clause: Clause,
    ctes: Ctes,
    depth: number,
  ): void => {
    if (depth > 400) refuseShape("depth");
    if (Array.isArray(value)) {
      for (const each of value)
        expression(each, scope, clause, ctes, depth + 1);
      return;
    }
    if (value === null || value === undefined) return;
    if (typeof value !== "object") refuseShape(typeof value);
    const keys = Object.keys(value);
    // DISTINCT without ON is a list of empty nodes.
    if (keys.length === 0) return;
    const [kind = ""] = keys;
    if (keys.length !== 1) refuseShape(keys.join(","));
    const node = object((value as Obj)[kind]);
    if (kind === "ColumnRef") {
      reference(node, scope, clause);
      return;
    }
    if (kind === "SubLink") {
      if (
        typeof node.subLinkType !== "string" ||
        !SUBLINK_TYPES.has(node.subLinkType)
      )
        refuseShape(String(node.subLinkType));
      expression(node.testexpr, scope, "other", ctes, depth + 1);
      // EXISTS reads no output; any other link reads its outputs by position.
      select(
        object(object(node.subselect).SelectStmt),
        ctes,
        scope,
        node.subLinkType !== "EXISTS_SUBLINK",
        depth + 1,
      );
      return;
    }
    const operands = OPERANDS[kind];
    if (operands === undefined) refuseShape(kind);
    if (kind === "FuncCall") call(node);
    if (kind === "A_Expr") operator(node);
    if (
      kind === "SQLValueFunction" &&
      (typeof node.op !== "string" || !VALUE_FUNCTIONS.has(node.op))
    )
      refuseShape(String(node.op));
    // Inside an ORDER BY expression an alias is not the bare item.
    const inner = clause === "order" && kind !== "SortBy" ? "other" : clause;
    for (const field of operands ?? [])
      expression(node[field], scope, inner, ctes, depth + 1);
    // A call's window is a WindowDef the parse tree does not wrap.
    if (kind === "FuncCall" && node.over !== undefined)
      expression({ WindowDef: node.over }, scope, inner, ctes, depth + 1);
  };

  // A column list renames a shape's columns by position. DuckDB drops the
  // names past a CTE's width, which then bind outward, and Postgres refuses
  // them: a list longer than the shape's known width is refused here, for
  // CTEs, CTE references, subqueries and aliased joins alike (binder round 3
  // H1). A shape whose width only the warehouse knows takes no list.
  const renamed = (shape: Shape, columns: string[]): Shape => {
    if (columns.length === 0) return shape;
    if (shape.star !== undefined)
      refuseBinding({ reason: "position", relation: shape.star, column: "*" });
    if (shape.holds !== undefined) refuseShape("column list");
    if (columns.length > shape.columns.length)
      refuseShape("column list longer than its source");
    // DuckDB renames a repeated name before the list renames by position.
    distinct(shape);
    return { columns: [...columns, ...shape.columns.slice(columns.length)] };
  };

  const aliasOf = (node: unknown) => {
    const alias = node ? object(node) : undefined;
    return {
      key: alias ? word(alias.aliasname) : undefined,
      columns: alias ? names(alias.colnames) : [],
    };
  };

  // FROM items before this one: what a LATERAL subquery or a table
  // function's arguments read on both warehouses.
  const preceding = (scope: BindScope): BindScope => ({
    sources: [...scope.sources],
    aliases: new Set<string>(),
    parent: scope.parent,
  });

  const tableFunction = (
    range: Obj,
    scope: BindScope,
    ctes: Ctes,
    depth: number,
  ): void => {
    if (range.is_rowsfrom === true) refuseShape("rows from");
    const alias = aliasOf(range.alias);
    // functions: one [call, column definitions] list per function.
    const calls = items(range.functions);
    const pair = calls.length === 1 ? object(calls[0]).List : undefined;
    const [first, definitions] = pair ? items(object(pair).items) : [];
    if (
      range.coldeflist !== undefined ||
      Object.keys(object(definitions ?? {})).length > 0
    )
      refuseShape("column definitions");
    const fn = first ? object(object(first).FuncCall) : {};
    const parts = names(fn.funcname);
    const name = parts.length === 1 ? parts[0] : undefined;
    const scalar = name !== undefined && SCALAR_TABLE_FUNCTIONS.has(name);
    const known =
      name === undefined
        ? undefined
        : scalar
          ? [name]
          : NAMED_TABLE_FUNCTIONS.get(name);
    if (name === undefined || known === undefined)
      refuseBinding({ reason: "function", column: parts.join(".") });
    // A column list renames the function's own columns, and past them
    // `ordinality`, which then binds outward: a longer list is refused.
    if (alias.columns.length > (known ?? []).length) refuseShape("column list");
    if (
      Object.keys(fn).some(
        (key) => !["funcname", "args", "funcformat", "location"].includes(key),
      )
    )
      refuseShape(`${name ?? ""} in FROM`);
    // A table function's arguments read the FROM items before it.
    expression(fn.args, preceding(scope), "other", ctes, depth + 1);
    const key = alias.key ?? name ?? "";
    const ordinality = range.ordinality === true ? ["ordinality"] : [];
    // A scalar function's column is named by the function on DuckDB and by
    // its alias on Postgres: with an alias and no column list, each name
    // binds there on one warehouse only (binder round 2 L1).
    const split =
      scalar && alias.key !== undefined && alias.columns.length === 0;
    const columns = split
      ? []
      : [...alias.columns, ...(known ?? []).slice(alias.columns.length)];
    // A column list renames json_each's first outputs; DuckDB's other six
    // keep their names.
    const holds = [
      ...(name === "json_each" ? JSON_EACH_DUCKDB : []),
      ...(split ? [name, key] : []),
    ];
    addSource(
      scope,
      sourceOf(
        {
          columns: [...columns, ...ordinality],
          ...(holds.length > 0 && { holds }),
        },
        key,
      ),
    );
  };

  const fromItem = (
    item: Obj,
    scope: BindScope,
    ctes: Ctes,
    depth: number,
  ): void => {
    if (item.RangeVar) {
      const range = object(item.RangeVar);
      const name = word(range.relname);
      const schema =
        typeof range.schemaname === "string" ? range.schemaname : undefined;
      const alias = aliasOf(range.alias);
      const key = alias.key ?? name;
      // Only the served schema holds what the record describes: a run's own
      // or a staged schema repeats the served names (binder round 2 L2).
      if (
        range.catalogname !== undefined ||
        (schema !== undefined && schema !== SERVED_SCHEMA)
      )
        refuseBinding({
          reason: "relation",
          column: [range.catalogname, range.schemaname, range.relname]
            .filter((part) => typeof part === "string")
            .map((part) => word(part))
            .join("."),
        });
      const cte = schema === undefined ? ctes.get(name) : undefined;
      if (cte) {
        addSource(scope, sourceOf(renamed(cte, alias.columns), key));
        return;
      }
      const found = recorded({
        name,
        ...(schema !== undefined && { schema }),
        ...(alias.key !== undefined && { alias: alias.key }),
      });
      // A relation the record does not know has unknown tags.
      if (found === undefined)
        refuseBinding({ reason: "relation", column: name });
      // A base relation may hold columns its record does not list.
      const base = renamed(
        {
          columns: [...(found?.columns ?? [])],
          star: found?.mart ?? name,
          bases: [found?.mart ?? name],
        },
        alias.columns,
      );
      addSource(scope, sourceOf(base, key));
      return;
    }
    if (item.JoinExpr) {
      const join = object(item.JoinExpr);
      // SEMI and ANTI hide a side from the select; Postgres's grammar never
      // emits them, and DuckDB's spelling parses as an alias (addSource).
      if (typeof join.jointype !== "string" || !JOIN_TYPES.has(join.jointype))
        refuseShape(String(join.jointype));
      // USING and NATURAL merge same-named columns into one each warehouse
      // names its own way; anfra emits neither.
      if (join.isNatural === true) refuseShape("natural join");
      if (join.usingClause !== undefined || join.join_using_alias !== undefined)
        refuseShape("join using");
      const before = scope.sources.length;
      fromItem(object(join.larg), scope, ctes, depth + 1);
      fromItem(object(join.rarg), scope, ctes, depth + 1);
      // ON reads the join's own inputs, then on DuckDB the FROM items before
      // the join, then the enclosing selects (Postgres skips those items).
      expression(
        join.quals,
        {
          sources: scope.sources.slice(before),
          aliases: new Set(),
          parent: {
            sources: scope.sources.slice(0, before),
            aliases: new Set(),
            parent: scope.parent,
            duckdbOnly: true,
          },
        },
        "other",
        ctes,
        depth + 1,
      );
      const alias = aliasOf(join.alias);
      if (alias.key !== undefined) {
        // An aliased join hides its sources behind one name.
        const joined = scope.sources.splice(before);
        const star = joined.find((source) => source.star)?.star;
        const holds = joined.flatMap((source) => source.holds ?? []);
        // Its sources keep their own segments, so a name one lists and
        // another may hold is refused, and so is a star over them.
        const shape = renamed(
          {
            columns: joined.flatMap((source) => source.columns),
            ...(star !== undefined && { star }),
            ...(holds.length > 0 && { holds }),
            bases: joined.flatMap((source) => source.bases ?? []),
            segments: joined.flatMap(segmentsOf),
          },
          alias.columns,
        );
        addSource(scope, sourceOf(shape, alias.key));
      }
      return;
    }
    if (item.RangeSubselect) {
      const range = object(item.RangeSubselect);
      const alias = aliasOf(range.alias);
      // A LATERAL subquery reads the FROM items before it on both
      // warehouses. Any other reads them on DuckDB (implicit LATERAL) and
      // only the enclosing selects on Postgres.
      const parent =
        range.lateral === true
          ? preceding(scope)
          : { ...preceding(scope), duckdbOnly: true };
      const shape = select(
        object(object(range.subquery).SelectStmt),
        ctes,
        parent,
        alias.columns.length > 0,
        depth + 1,
      );
      addSource(
        scope,
        sourceOf(renamed(shape, alias.columns), alias.key ?? ""),
      );
      return;
    }
    if (item.RangeFunction) {
      tableFunction(object(item.RangeFunction), scope, ctes, depth + 1);
      return;
    }
    refuseShape(Object.keys(item)[0] ?? "from item");
  };

  // A select list item's output, with its own references bound.
  const target = (
    item: unknown,
    scope: BindScope,
    ctes: Ctes,
    depth: number,
  ): Shape & { segments: PlanOutput["segments"] } => {
    const resTarget = object(object(item).ResTarget);
    if (resTarget.indirection !== undefined) refuseShape("target indirection");
    const value = object(resTarget.val);
    const parts = value.ColumnRef
      ? items(object(value.ColumnRef).fields).map((part) => object(part))
      : [];
    if (parts.at(-1)?.A_Star) {
      // A star reads every column of the sources it names.
      const path = parts
        .slice(0, -1)
        .map((part) => word(object(part.String).sval));
      if (path.length > 1) refuseShape("star of more than two parts");
      const starred = scope.sources.filter(
        (source) => path.length === 0 || source.key === path[0],
      );
      if (starred.length === 0)
        refuseBinding({ reason: "nothing", column: [...path, "*"].join(".") });
      // A column one warehouse alone returns is a star's column there.
      const holder = starred.find((source) => source.holds !== undefined);
      if (holder) refuseShape(`${holder.key}.*`);
      const star = starred.find((source) => source.star)?.star;
      for (const source of starred) read(source, "*");
      return {
        columns: starred.flatMap((source) => source.columns),
        ...(star !== undefined && { star }),
        segments: starSegments(starred),
      };
    }
    expression(resTarget.val, scope, "select", ctes, depth + 1);
    const name =
      typeof resTarget.name === "string"
        ? resTarget.name
        : parts.at(-1)?.String
          ? word(object(parts.at(-1)?.String).sval)
          : UNNAMED;
    return {
      columns: [name],
      segments: [{ columns: [name === UNNAMED ? null : name] }],
    };
  };

  function select(
    stmt: Obj,
    outer: Ctes,
    parent: BindScope | undefined,
    positional: boolean,
    depth: number,
  ): Shape {
    if (depth > 200) refuseShape("depth");
    for (const key of Object.keys(stmt))
      if (!SELECT_KEYS.has(key)) refuseShape(key);
    const ctes: Ctes = new Map(outer);
    const withClause = stmt.withClause ? object(stmt.withClause) : undefined;
    // Under RECURSIVE, Postgres binds a name to a CTE declared later in the
    // list and DuckDB to the base relation (binder round 2 H2); anfra
    // emits none.
    if (withClause?.recursive === true) refuseShape("with recursive");
    for (const each of items(withClause?.ctes)) {
      const cte = object(object(each).CommonTableExpr);
      if (cte.search_clause !== undefined || cte.cycle_clause !== undefined)
        refuseShape("search or cycle");
      const name = word(cte.ctename);
      // Both warehouses refuse a name one WITH repeats. A nested WITH that
      // reuses an enclosing CTE's name is refused too, not left to how each
      // warehouse scopes it (binder round 4 L2).
      if (ctes.has(name)) refuseShape(`two CTEs named ${name}`);
      const columns = names(cte.aliascolnames);
      const body = select(
        object(object(cte.ctequery).SelectStmt),
        ctes,
        parent,
        columns.length > 0,
        depth + 1,
      );
      ctes.set(name, renamed(body, columns));
    }
    if (stmt.op !== undefined && stmt.op !== "SETOP_NONE") {
      // Each arm is read by position; the left one names the outputs.
      const left = select(object(stmt.larg), ctes, parent, true, depth + 1);
      select(object(stmt.rarg), ctes, parent, true, depth + 1);
      const scope: BindScope = {
        sources: [sourceOf(left, "")],
        aliases: new Set(),
        parent,
      };
      for (const raw of items(stmt.sortClause))
        expression(raw, scope, "order", ctes, depth + 1);
      expression(
        [stmt.limitCount, stmt.limitOffset],
        scope,
        "other",
        ctes,
        depth + 1,
      );
      return left;
    }
    const scope: BindScope = { sources: [], aliases: new Set(), parent };
    for (const item of items(stmt.fromClause))
      fromItem(object(item), scope, ctes, depth + 1);
    for (const item of items(stmt.targetList)) {
      const name = object(object(item).ResTarget).name;
      if (typeof name === "string") scope.aliases.add(name);
    }
    const shape: Shape = { columns: [], segments: [] };
    for (const item of items(stmt.targetList)) {
      const output = target(item, scope, ctes, depth);
      shape.columns.push(...output.columns);
      shape.segments?.push(...output.segments);
      if (output.star === undefined) continue;
      // A star of a relation that may hold more columns, read by position.
      if (positional)
        refuseBinding({
          reason: "position",
          relation: output.star,
          column: "*",
        });
      shape.star ??= output.star;
    }
    for (const raw of items(stmt.sortClause))
      expression(raw, scope, "order", ctes, depth + 1);
    expression(
      [
        stmt.whereClause,
        stmt.groupClause,
        stmt.havingClause,
        stmt.distinctClause,
        stmt.windowClause,
        stmt.limitCount,
        stmt.limitOffset,
      ],
      scope,
      "other",
      ctes,
      depth + 1,
    );
    return shape;
  }

  try {
    const stmts = items(object(tree).stmts);
    const [raw] = stmts;
    const stmt = object(object(raw).stmt);
    if (stmts.length !== 1 || !stmt.SelectStmt)
      return {
        unbound: { reason: "shape", column: "aql", construct: "one select" },
      };
    exactNames(tree);
    const shape = select(
      object(stmt.SelectStmt),
      new Map(),
      undefined,
      false,
      0,
    );
    const segments = shape.segments ?? [];
    // The answer header is checked against one open star only: with two, a
    // column one record lists but the warehouse lacks would shift the next
    // star's columns into its place (binder round 2 L3).
    const [, second] = segments.filter(({ open }) => open !== undefined);
    if (second?.open !== undefined)
      return {
        unbound: { reason: "position", relation: second.open, column: "*" },
      };
    return { output: { segments }, reads };
  } catch (error) {
    if (error instanceof Refusal) return { unbound: error.unbound };
    return { unbound: { reason: "shape", column: "aql" } };
  }
}

/**
 * The names a compiled plan uses, from libpg-query's parse tree rather than
 * its tokens: an unquoted `name` or `year` is a keyword token but still a
 * column reference.
 */
export function planNames(sql: string): Promise<PlanNames> {
  return planDerived(PLAN_NAMES, sql, () => readPlanNames(sql));
}
const PLAN_NAMES = Symbol("planNames");

async function readPlanNames(sql: string): Promise<PlanNames> {
  const found: PlanNamesFound = {
    columns: new Set(),
    relations: [],
    ctes: new Set(),
    everything: false,
    references: [],
    outputs: new Set(),
    star: false,
  };
  let tree: unknown;
  try {
    if (Buffer.byteLength(sql) > 120_000) throw new Error("too large");
    tree = await planTree(sql);
    // libpg-query truncates a name over 63 bytes, as Postgres does, and
    // DuckDB reads it whole; a Unicode escape spells a name its token does
    // not show. Neither is left to bindPlan (binder round 4 L1).
    const { unbindable } = await planLexemes(sql);
    if (unbindable !== undefined) found.unbindable = unbindable;
  } catch {
    return shared({ ...found, everything: true });
  }
  const text = (value: unknown) =>
    typeof value === "string" ? fold(value) : undefined;
  // Single-part column references, and every name a relation goes by: DuckDB
  // reads a relation's name as its whole row (P-L1).
  const single = new Set<string>();
  // Two- and three-part references, which may be schema.table or
  // catalog.schema.table, and the relation names a FROM reads.
  const qualified: string[][] = [];
  const relationNames = new Set<string>();
  const relationKeys = new Set<string>();
  const walk = (value: unknown, depth: number) => {
    if (depth > 400) {
      found.everything = true;
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    if (value === null || typeof value !== "object") return;
    const node = value as Obj;
    if (node.ColumnRef) {
      const parts = list(object(node.ColumnRef).fields);
      for (const part of parts) {
        const field = object(part);
        if (field.A_Star) {
          found.everything = true;
          found.star = true;
        }
        const name = field.String ? text(object(field.String).sval) : undefined;
        if (name !== undefined) found.columns.add(name);
        if (name !== undefined && parts.length === 1) single.add(name);
      }
      const names = parts.map((part) => {
        const field = object(part);
        return field.String ? text(object(field.String).sval) : undefined;
      });
      if (
        (names.length === 2 || names.length === 3) &&
        names.every((name) => name !== undefined)
      )
        qualified.push(names);
      if (names.every((name) => name !== undefined))
        found.references.push(names);
    }
    if (node.ResTarget) {
      const name = text(object(node.ResTarget).name);
      if (name !== undefined) found.outputs.add(name);
    }
    // Column lists are optional: a list the tree leaves out names nothing.
    const named = (names: unknown) => {
      if (names !== undefined)
        for (const name of strings(names)) found.outputs.add(fold(name));
    };
    for (const key of ["RangeSubselect", "RangeFunction", "RangeVar"]) {
      const alias = node[key] ? object(node[key]).alias : undefined;
      if (alias) named(object(alias).colnames);
    }
    if (node.CommonTableExpr) named(object(node.CommonTableExpr).aliascolnames);
    // A function off the allowlist or a row value may read any column
    // without naming it (P-C1). unnest is checked where it reads a FROM.
    if (node.FuncCall) {
      const names = strings(object(node.FuncCall).funcname);
      if (
        allowedFunction(names) === undefined &&
        !(names.length === 1 && fold(names[0] ?? "") === "unnest")
      )
        found.everything = true;
    }
    if (node.RowExpr || node.A_Indirection || positional(node))
      found.everything = true;
    for (const key of ["RangeSubselect", "RangeFunction"]) {
      const alias = node[key] ? object(node[key]).alias : undefined;
      const name = alias ? text(object(alias).aliasname) : undefined;
      if (name !== undefined) relationKeys.add(name);
    }
    if (node.RangeVar) {
      const range = object(node.RangeVar);
      const name = text(range.relname);
      const schema = text(range.schemaname);
      const alias = range.alias
        ? text(object(range.alias).aliasname)
        : undefined;
      const key = alias ?? name;
      if (key !== undefined) relationKeys.add(key);
      if (name !== undefined) relationNames.add(name);
      if (name !== undefined)
        found.relations.push({
          name,
          ...(schema !== undefined && { schema }),
          ...(alias !== undefined && { alias }),
        });
    }
    if (node.CommonTableExpr) {
      const name = text(object(node.CommonTableExpr).ctename);
      if (name !== undefined) found.ctes.add(name);
    }
    for (const inner of Object.values(node)) walk(inner, depth + 1);
  };
  try {
    walk(tree, 0);
  } catch {
    found.everything = true;
  }
  if (found.unbindable === undefined) found.tree = tree;
  for (const name of single)
    if (relationKeys.has(name) || found.ctes.has(name)) found.everything = true;
  for (const [first = "", ...rest] of qualified)
    if (
      !relationKeys.has(first) &&
      !found.ctes.has(first) &&
      relationNames.has(rest.at(-1) ?? "")
    )
      found.everything = true;
  return shared(found);
}

/** A set kept for every later read of a plan: adding or deleting throws. */
class SealedSet<T> extends Set<T> {
  #sealed = false;
  constructor(values: Iterable<T>) {
    super();
    for (const value of values) super.add(value);
    this.#sealed = true;
  }
  override add(value: T): this {
    if (this.#sealed) throw new TypeError("A plan's names are read only.");
    return super.add(value);
  }
  override delete(): boolean {
    throw new TypeError("A plan's names are read only.");
  }
  override clear(): void {
    throw new TypeError("A plan's names are read only.");
  }
}

/** Kept for every later read of the same plan text: no caller may change it. */
const shared = (found: PlanNamesFound): PlanNames => {
  for (const relation of found.relations) Object.freeze(relation);
  for (const parts of found.references) Object.freeze(parts);
  return Object.freeze({
    ...found,
    columns: new SealedSet(found.columns),
    relations: Object.freeze(found.relations),
    ctes: new SealedSet(found.ctes),
    references: Object.freeze(found.references),
    outputs: new SealedSet(found.outputs),
  });
};
