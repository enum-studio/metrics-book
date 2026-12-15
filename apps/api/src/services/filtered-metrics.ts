import type { QueryTransforms } from "../semantic/query-input.js";

// Which outputs of a query are exactly one metric limited to a range of
// dates, `m0: total | where(f >= @a, f <= @b)`: the number the metric itself
// answers under those filters. Masking gives such an output the metric's tags
// instead of every tag of the models it reads (query-masking.ts), so this
// reads only the text page-plan.ts and goals.ts write, character for
// character. A caller may send any AQL: whatever is not that text names
// nothing. compiled-sql.ts reads the same shapes more loosely, for how long
// SQL holds, and must not decide a mask.

/** A metric and the `model.field` of each condition and input filter that limits it. */
export type FilteredMetric = { metric: string; fields: string[] };

// No flag: \w is ASCII, and neither case nor a lookalike letter matches.
const NAME = String.raw`[A-Za-z_]\w*`;
const FIELD = String.raw`${NAME}\.${NAME}`;
const DAY = String.raw`@\d{4}-\d{2}-\d{2}`;
const RANGE = `${FIELD} >= ${DAY}, ${FIELD} <= ${DAY}`;
const WINDOW = String.raw`\(${FIELD} >= ${DAY} and ${FIELD} <= ${DAY}\)`;
const MEASURE = String.raw`(?:w\d+)?m\d+: ${NAME} \| where\(${RANGE}\)`;
// Each part starts with text no other part can, so a mismatch is found in one
// pass however long the AQL is.
const EXPLORE = new RegExp(
  String.raw`^explore \{ (?:dimensions \{ (bucket|member): ${FIELD}(?: \| (?:day|week|month)\(\))? \} )?` +
    String.raw`measures \{ (through: max\(${FIELD}\), )?(${MEASURE}(?:, ${MEASURE})*) \}` +
    String.raw`(?: filters \{ (${RANGE}|${WINDOW}(?: or ${WINDOW})*) \})?` +
    String.raw`(?: sorts \{ bucket asc \})? \}$`,
);
const MEASURES = new RegExp(
  String.raw`(\w+): (${NAME}) \| where\((${FIELD}) >= ${DAY}, (${FIELD}) <= ${DAY}\)`,
  "g",
);
const BOUNDS = new RegExp(`(${FIELD}) [<>]= ${DAY}`, "g");
const PLAIN = new RegExp(`^${FIELD}$`);
// An export's pinned periods of one date field (page-export-periods.ts).
const PERIODS = new RegExp(
  String.raw`^\((${FIELD}) >= ${DAY} and \1 <= ${DAY}\)(?: or \(\1 >= ${DAY} and \1 <= ${DAY}\))*$`,
);

/**
 * The fields structured input filters on, when it holds nothing but what a
 * page, its entity parameter, a row rule and an export write: `is` filters on
 * plain fields, and pinned periods as conditions. Anything else is undefined.
 */
function inputFields(input: QueryTransforms): string[] | undefined {
  const { filters, conditions, ...rest } = input;
  if (Object.values(rest).some((each) => each.length > 0)) return undefined;
  const fields = new Set<string>();
  for (const filter of filters) {
    // Three keys: no modifier and no aggregation.
    if (
      Object.keys(filter).length !== 3 ||
      filter.operator !== "is" ||
      filter.values.length === 0 ||
      !PLAIN.test(filter.field)
    )
      return undefined;
    fields.add(filter.field);
  }
  for (const { expr } of conditions) {
    const field = PERIODS.exec(expr)?.[1];
    if (field === undefined) return undefined;
    fields.add(field);
  }
  return [...fields];
}

/**
 * Each output that is one filtered metric, by its exact alias. Beside them
 * the query may hold only the bucket or split and the freshness probe goals
 * reads, which are no filtered metric. The query's own filters and structured
 * input apply to every output, so their fields join each one's. Other text, other input, an alias
 * used twice and a metric named like an alias, which the query could have
 * defined, give an empty map.
 */
export function filteredMetrics(
  aql: string,
  input: QueryTransforms | undefined,
): ReadonlyMap<string, FilteredMetric> {
  const none = new Map<string, FilteredMetric>();
  const filtered = input === undefined ? [] : inputFields(input);
  if (filtered === undefined) return none;
  const [, dimension, probe, measures, clause = ""] = EXPLORE.exec(aql) ?? [];
  if (measures === undefined) return none;
  for (const [, field = ""] of clause.matchAll(BOUNDS)) filtered.push(field);
  const shared = [...new Set(filtered)];
  const found = new Map<string, FilteredMetric>();
  const aliases = new Set([
    ...(dimension === undefined ? [] : [dimension]),
    ...(probe === undefined ? [] : ["through"]),
  ]);
  for (const [
    ,
    alias = "",
    metric = "",
    from = "",
    to = "",
  ] of measures.matchAll(MEASURES)) {
    if (aliases.has(alias)) return none;
    aliases.add(alias);
    found.set(alias, { metric, fields: [...new Set([from, to, ...shared])] });
  }
  for (const { metric } of found.values())
    if (aliases.has(metric.toLowerCase())) return none;
  return found;
}
