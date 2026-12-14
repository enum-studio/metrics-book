import type { QueryTransforms } from "../semantic/query-input.js";

// Which outputs of a query are exactly one metric limited to a range of
// dates, `m0: total | where(f >= @a, f <= @b)`: the number the metric itself
// answers under those filters. Masking gives such an output the metric's tags
// instead of every tag of the models it reads (query-masking.ts), so this
// reads only the text page-plan.ts and goals.ts write, character for
// character. A caller may send any AQL: whatever is not that text names
// nothing. compiled-sql.ts reads the same shapes more loosely, for how long
// SQL holds, and must not decide a mask.

/** A metric and the `model.field` of each condition that limits it. */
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
    String.raw`(?: filters \{ (?:${RANGE}|${WINDOW}(?: or ${WINDOW})*) \})?` +
    String.raw`(?: sorts \{ bucket asc \})? \}$`,
);
const MEASURES = new RegExp(
  String.raw`(\w+): (${NAME}) \| where\((${FIELD}) >= ${DAY}, (${FIELD}) <= ${DAY}\)`,
  "g",
);

/**
 * Each output that is one filtered metric, by its exact alias. Beside them
 * the query may hold only the bucket or split and the freshness probe goals
 * reads, which are no filtered metric. Other text, structured input that says
 * anything, an alias used twice and a metric named like an alias, which the
 * query could have defined, give an empty map.
 */
export function filteredMetrics(
  aql: string,
  input: QueryTransforms | undefined,
): ReadonlyMap<string, FilteredMetric> {
  const none = new Map<string, FilteredMetric>();
  if (input && Object.values(input).some((each) => each.length > 0))
    return none;
  const [, dimension, probe, measures] = EXPLORE.exec(aql) ?? [];
  if (measures === undefined) return none;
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
    found.set(alias, { metric, fields: [...new Set([from, to])] });
  }
  for (const { metric } of found.values())
    if (aliases.has(metric.toLowerCase())) return none;
  return found;
}
