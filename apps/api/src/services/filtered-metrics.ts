import type { QueryTransforms } from "../semantic/query-input.js";

// Which outputs of a query are exactly one metric limited by its conditions:
// to a range of dates, `m0: total | where(f >= @a, f <= @b)`, to values of a
// field, `value: total | where(g == 'x')`, or to values and then dates. Each is
// the number the metric itself answers under those filters. Masking gives such
// an output the metric's tags instead of every tag of the models it reads
// (query-masking.ts), so this reads only the text page-queries.ts,
// page-plan.ts, page-markdown.ts and goals.ts write, character for character.
// A caller may send any AQL: whatever is not that text names nothing.
// compiled-sql.ts reads the same shapes more loosely, for how long SQL holds,
// and must not decide a mask.

/** A metric and the `model.field` of each condition and input filter that limits it. */
export type FilteredMetric = { metric: string; fields: string[] };

// No flag: \w is ASCII, and neither case nor a lookalike letter matches.
const NAME = String.raw`[A-Za-z_]\w*`;
const FIELD = String.raw`${NAME}\.${NAME}`;
const DAY = String.raw`@\d{4}-\d{2}-\d{2}`;
const RANGE = `${FIELD} >= ${DAY}, ${FIELD} <= ${DAY}`;
const WINDOW = String.raw`\(${FIELD} >= ${DAY} and ${FIELD} <= ${DAY}\)`;
// The literals aqlLiteral writes: text whose quotes, backslashes, dollars and
// line breaks are escaped and which holds no control character, a number
// without an exponent, true and false.
const CHARS = String.raw`[^'\\$\x00-\x1f\x7f-\x9f\u2028\u2029]*`;
const LITERAL = String.raw`(?:'${CHARS}(?:\\[\\'$nrt]${CHARS})*'|-?(?:0(?=\.)|[1-9]\d*)(?:\.\d*[1-9])?|0|true|false)`;
const VALUES = String.raw`(?:== ${LITERAL}|in \[${LITERAL}(?:, ${LITERAL})+\])`;
const LIMITS = `${FIELD} ${VALUES}(?:, ${FIELD} ${VALUES})*`;
const LIMITED = String.raw`${NAME}(?: \| where\(${LIMITS}\))?`;
const MEASURE = String.raw`(?:w\d+)?m\d+: ${LIMITED} \| where\(${RANGE}\)`;
// Each part starts with text no other part can, so a mismatch is found in one
// pass however long the AQL is.
const EXPLORE = new RegExp(
  String.raw`^explore \{ (?:dimensions \{ (bucket|member): ${FIELD}(?: \| (?:day|week|month)\(\))? \} )?` +
    String.raw`measures \{ (through: max\(${FIELD}\), )?(${MEASURE}(?:, ${MEASURE})*) \}` +
    String.raw`(?: filters \{ (${RANGE}|${WINDOW}(?: or ${WINDOW})*) \})?` +
    String.raw`(?: sorts \{ bucket asc \})? \}$`,
);
// What page-queries.ts and page-markdown.ts write for a block on its own: a
// tile, a trend, a breakdown, a table and its total. The measures are metrics,
// whole or limited, so the dates stay in the query's own filters.
const ALIAS = "[a-z][a-z0-9_]*";
const REF = String.raw`(?:${NAME}\.)?${NAME}`;
const SEGMENT = String.raw`dimension (?:${NAME}\.)?page_segment_\w+ = coalesce\(${REF}, ''\);\n`;
const BLOCK = new RegExp(
  String.raw`^((?:${SEGMENT})*)explore \{ (?:dimensions \{ (bucket: ${FIELD} \| (?:day|week|month)\(\)|${ALIAS}: ${REF}(?:, ${ALIAS}: ${REF})*) \} )?` +
    String.raw`measures \{ (${ALIAS}: ${LIMITED}(?:, ${ALIAS}: ${LIMITED})*) \}` +
    // A table without a date field leaves the gap its filters would fill.
    String.raw`(?: filters \{ (${RANGE}) \}| )?` +
    String.raw`(?: sorts \{ (${ALIAS} (?:asc|desc)(?:, ${ALIAS} (?:asc|desc))*) \})? \}$`,
);
// Sticky: each match starts where the last ended, so no text inside a literal
// is ever read as a measure or a field.
const MEASURES = new RegExp(
  String.raw`(\w+): (${NAME})(?: \| where\((${LIMITS})\))?(?: \| where\((${RANGE})\))?(?:, |$)`,
  "gy",
);
const LIMIT = new RegExp(`(${FIELD}) ${VALUES}(?:, |$)`, "gy");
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
      "or" in filter ||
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

/** The parts of a query that is one of the known texts. */
function explored(aql: string) {
  const plan = EXPLORE.exec(aql);
  if (plan !== null) {
    const [, dimension, probe, measures = "", filters = ""] = plan;
    const names = [dimension, probe && "through"];
    return {
      names: names.filter((name) => name !== undefined),
      segments: "",
      measures,
      filters,
      sorts: [],
    };
  }
  const block = BLOCK.exec(aql);
  if (block === null) return undefined;
  const [, segments = "", dimensions, measures = "", filters = "", sorts] =
    block;
  return {
    names: (dimensions?.split(", ") ?? []).map((each) =>
      each.slice(0, each.indexOf(":")),
    ),
    segments,
    measures,
    filters,
    sorts: (sorts?.split(", ") ?? []).map((each) =>
      each.slice(0, each.indexOf(" ")),
    ),
  };
}

/**
 * Each output that is one filtered metric, by its exact alias. Beside them
 * the query may hold only its dimensions, whole metrics, which are masked as
 * their own, a sort by an output and the freshness probe goals reads. The
 * query's own filters and structured input apply to every output, so their
 * fields join each one's. Other text, other input, an alias used twice, a
 * filter on a segment the query declares, and a metric named like an alias,
 * which the query could have defined, give an empty map. A whole metric under
 * its own name defines nothing.
 */
export function filteredMetrics(
  aql: string,
  input: QueryTransforms | undefined,
): ReadonlyMap<string, FilteredMetric> {
  const none = new Map<string, FilteredMetric>();
  const filtered = input === undefined ? [] : inputFields(input);
  const query = explored(aql);
  if (filtered === undefined || query === undefined) return none;
  const bounds = (text: string) =>
    Array.from(text.matchAll(BOUNDS), ([, field = ""]) => field);
  filtered.push(...bounds(query.filters));
  const shared = [...new Set(filtered)];
  const found = new Map<string, FilteredMetric>();
  const aliases = new Set<string>();
  const whole = new Set<string>();
  for (const name of query.names) {
    if (aliases.has(name)) return none;
    aliases.add(name);
  }
  for (const [
    ,
    alias = "",
    metric = "",
    limits = "",
    range = "",
  ] of query.measures.matchAll(MEASURES)) {
    if (aliases.has(alias)) return none;
    aliases.add(alias);
    if (limits === "" && range === "") {
      if (alias === metric) whole.add(metric);
      continue;
    }
    const own = Array.from(limits.matchAll(LIMIT), ([, field = ""]) => field);
    const fields = new Set([...own, ...bounds(range), ...shared]);
    found.set(alias, { metric, fields: [...fields] });
  }
  if (query.sorts.some((alias) => !aliases.has(alias))) return none;
  const declared = new Set(
    query.segments
      .toLowerCase()
      .split("\n")
      .map((line) => line.split(" ")[1]),
  );
  for (const { metric, fields } of found.values())
    if (
      (aliases.has(metric.toLowerCase()) && !whole.has(metric)) ||
      fields.some((field) => declared.has(field.toLowerCase()))
    )
      return none;
  return found;
}
