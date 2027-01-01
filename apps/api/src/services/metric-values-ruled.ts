import type { ValuesAnswer } from "@metrics-book/charts";
import { bucketOf } from "./metric-values-data.js";

type Grain = ValuesAnswer["grain"];

const periodOf = (date: string, grain: Grain) => `period: ${date} | ${grain}()`;

/** One plain filtered select: the only shape the row-plan verifier proves. */
function plainAql(
  metric: string,
  date: string,
  dimensions: string[],
  from: string,
  to: string,
  filter: string | null = null,
) {
  const sorted = dimensions.some((each) => each.startsWith("period: "));
  return `explore {${dimensions.length ? ` dimensions { ${dimensions.join(", ")} }` : ""} measures { value: ${metric} } filters { ${date} >= @${from}, ${date} <= @${to}${filter === null ? "" : `, ${filter}`} }${sorted ? " sorts { period asc }" : ""} }`;
}

/**
 * The view's own query under row rules, by period and member: the first query
 * ruledRows asks, with a picked member written into its filters. A reader under
 * the same rules can run it again and read the view's rows, even when the
 * range holds no data and nothing was asked.
 */
export function ruledViewAql(view: {
  metric: string;
  date: string;
  field: string | null;
  grain: Grain;
  start: string;
  end: string;
  filter?: string | null;
}) {
  const { metric, date, field, grain } = view;
  return plainAql(
    metric,
    date,
    [periodOf(date, grain), ...(field === null ? [] : [`member: ${field}`])],
    view.start,
    view.end,
    view.filter ?? null,
  );
}

/**
 * The rows of valuesAql for a dataset with row rules, from plain queries. The
 * row-plan verifier proves only a filtered select over the scoped facts, so
 * `of_all` and `relative_period` cannot reach it: each level is its own
 * query, and the comparison reads the shifted window the same way. The levels
 * by period shift as the view's rows do, a week by whole weeks and a month by
 * whole months, and the totals by the exact period. A comparison bucket counts only when its shift lands on
 * a bucket start; otherwise that bucket's comparison is null.
 */
export async function ruledRows(view: {
  ask: (aql: string) => Promise<{ fields: string[]; records: unknown[][] }>;
  metric: string;
  date: string;
  field: string | null;
  grain: Grain;
  start: string;
  end: string;
  weekStart: number;
  /** The view's bucket starts, from its start to its end. */
  buckets: string[];
  /** A period cell's calendar day, as the values service reads it. */
  dateOf: (cell: unknown) => string | null;
  /** The totals' shift: the exact period before. Null compares no total. */
  shifted: ((date: string) => string) | null;
  /** The periods' shift: the same, or the whole weeks or months of pointShift. */
  rowShifted: ((date: string) => string) | null;
  periodTotals: boolean;
}) {
  const { ask, metric, date, field, grain, shifted, rowShifted } = view;
  const period = periodOf(date, grain);
  const member = field === null ? [] : [`member: ${field}`];
  const levels: [string, string[]][] = [
    ["", [period, ...member]],
    ["total_", []],
    ...(field === null
      ? []
      : ([
          ...(view.periodTotals ? [["period_", [period]]] : []),
          ["member_", member],
        ] as [string, string[]][])),
  ];
  const asked = levels.flatMap(([prefix, dimensions]) => {
    const shift = dimensions.includes(period) ? rowShifted : shifted;
    const windows: [string, string, string][] = [
      ["value", view.start, view.end],
      ...(shift === null
        ? []
        : ([["comparison", shift(view.start), shift(view.end)]] as [
            string,
            string,
            string,
          ][])),
    ];
    return windows.map(([kind, from, to]) => ({
      prefix,
      kind,
      dimensions,
      aql: plainAql(metric, date, dimensions, from, to),
    }));
  });
  const settled = await Promise.allSettled(asked.map(({ aql }) => ask(aql)));
  const failed = settled.find((one) => one.status === "rejected");
  if (failed !== undefined) throw failed.reason;
  // Each bucket's shifted start, when that is itself a bucket start. Several
  // buckets may shift onto one day (May 28 to 31 less three months is
  // February 28), and each reads it.
  const compareAt = new Map<string, string>();
  if (rowShifted !== null)
    for (const bucket of view.buckets) {
      const at = rowShifted(bucket);
      if (bucketOf(at, grain, view.weekStart) === at) compareAt.set(bucket, at);
    }
  // Cells keyed by their own period's day, the comparison's by the shifted day.
  const cells = new Map<string, unknown>();
  const keys = new Map<string, { at: string | null; member: unknown }>();
  const earlier = new Map<string, unknown[]>();
  // Who has a total: each member, or the metric itself without a breakdown.
  const totals = new Map<string, unknown>();
  let shape = "";
  settled.forEach((one, index) => {
    if (one.status !== "fulfilled") return;
    const { prefix, kind } = asked[index] ?? { prefix: "", kind: "" };
    const { fields, records } = one.value;
    const at = fields.indexOf("period");
    const of = fields.indexOf("member");
    const value = fields.indexOf("value");
    for (const row of records) {
      const raw = at < 0 ? null : row[at];
      const day = at < 0 ? "" : view.dateOf(raw);
      if (day === null) continue;
      if (typeof raw === "string") shape = raw.slice(10);
      const member = of < 0 ? undefined : row[of];
      const key = `${day}|${of < 0 ? "" : JSON.stringify(member)}`;
      cells.set(`${prefix}${kind}:${key}`, row[value]);
      if (
        prefix === (field === null ? "total_" : "member_") &&
        (row[value] ?? null) !== null
      )
        totals.set(key, member);
      if (prefix !== "") continue;
      if (kind === "value") keys.set(key, { at: day, member });
      else earlier.set(day, [...(earlier.get(day) ?? []), member]);
    }
  });
  // A bucket and member that only the earlier window has still get a row.
  for (const [bucket, at] of compareAt)
    for (const member of earlier.get(at) ?? []) {
      const key = `${bucket}|${field === null ? "" : JSON.stringify(member)}`;
      if (!keys.has(key)) keys.set(key, { at: bucket, member });
    }
  // The exact period of a total can hold a day that the whole weeks leave out:
  // a total no period shows gets a row of its own, without a period.
  const shown = new Set(
    [...keys.keys()].map((key) => key.replace(/^[^|]*/u, "")),
  );
  for (const [key, member] of totals)
    if (!shown.has(key)) keys.set(key, { at: null, member });
  const fields = [
    "period",
    ...(field === null ? [] : ["member"]),
    ...levels.flatMap(([prefix]) => [`${prefix}value`, `${prefix}comparison`]),
  ];
  const records = [...keys].map(([key, { at, member: cell }]) => {
    // A day has no "|", so the member key is everything after the first.
    const memberKey = key.slice(key.indexOf("|") + 1);
    const of = (prefix: string, kind: string) => {
      // The comparison of a period reads the shifted day, or nothing.
      const day =
        at === null || kind === "value" ? at : (compareAt.get(at) ?? null);
      const by =
        prefix === "total_"
          ? "|"
          : prefix === "member_"
            ? `|${memberKey}`
            : day === null
              ? null
              : prefix === "period_"
                ? `${day}|`
                : `${day}|${memberKey}`;
      return by === null ? null : (cells.get(`${prefix}${kind}:${by}`) ?? null);
    };
    return [
      at === null ? null : at + shape,
      ...(field === null ? [] : [cell]),
      ...levels.flatMap(([prefix]) => [
        of(prefix, "value"),
        of(prefix, "comparison"),
      ]),
    ];
  });
  return { fields, records };
}
