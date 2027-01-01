import {
  day,
  addDays,
  bucketOf,
  memberFilter,
  numeric,
  compared,
  valuesAql,
  weekShiftDays,
} from "./metric-values-data.js";
export {
  bucketOf,
  numeric,
  compared,
  valuesAql,
} from "./metric-values-data.js";
import { type NumberBrand } from "@metrics-book/charts";
import { lastCompleteDay } from "@metrics-book/charts/page-filters";
import { clockDays, type DataDaysReader } from "./clock-days.js";
import { fileURLToPath } from "node:url";
import {
  BOTTLE_ROLES,
  CHART_ROLES,
  type Roles,
  valuesOption,
  type ValuesAnswer,
} from "@metrics-book/charts";
import { Resvg } from "@resvg/resvg-js";
import { WEEK_STARTS } from "../brand/load.js";
import type { Principal } from "../access/principal.js";
import type { MetricAnswer } from "./catalog-shapes.js";
import type { RecordService } from "./records.js";
import { csvLine, type ResultColumn } from "./query-results-store.js";
import { type QueryService, ServiceError } from "./query.js";
import { unstoredQuery } from "./query-unstored.js";
import { ruledRows, ruledViewAql } from "./metric-values-ruled.js";

export const COMPARES = ["last_year", "previous_period", "none"] as const;
export const GRAINS = ["auto", "day", "week", "month"] as const;
export type ValuesInput = {
  period?: string;
  grain?: string;
  breakdown?: string;
  member?: string;
  compare?: string;
};
export type ValuesQueries = Pick<
  QueryService,
  "queryDataset" | "queryPageDataset" | "weekStarts" | "rowRuled"
>;
type Metric = Pick<
  MetricAnswer,
  "name" | "dataset" | "tags" | "values" | "format"
>;
type Grain = ValuesAnswer["grain"];
type Pair = { value: string | null; comparison: string | null };

const EMPTY: Pair = { value: null, comparison: null };
/** Buckets times members: the store's largest page, since an answer is one page. */
const MAX_ROWS = 1000;
const BLANK = "(blank)";
const CHART_SIZE = { width: 960, height: 480 };
/** A member is text a spreadsheet could run, and a negative value is not: csvLine tells them apart by type. */
const CSV_COLUMNS: ResultColumn[] = [
  { name: "start", type: "date" },
  { name: "series", type: "string" },
  { name: "value", type: "number" },
  { name: "partial", type: "boolean" },
];
const FONT = fileURLToPath(
  import.meta
    .resolve("@expo-google-fonts/inter/400Regular/Inter_400Regular.ttf"),
);

function addMonths(date: string, months: number) {
  const at = new Date(date);
  const target = new Date(
    Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + months, 1),
  );
  const last = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  target.setUTCDate(Math.min(at.getUTCDate(), last));
  return day(target);
}
function bucketsOf(
  start: string,
  end: string,
  grain: Grain,
  weekStart: number,
) {
  const buckets: string[] = [];
  for (let at = bucketOf(start, grain, weekStart); at <= end;) {
    buckets.push(at);
    at =
      grain === "month"
        ? addMonths(at, 1)
        : addDays(at, grain === "week" ? 7 : 1);
  }
  return buckets;
}

function notOffered(field: string, value: string, offered: readonly string[]) {
  const list = offered.slice(0, 50).join(", ");
  return new ServiceError(
    400,
    "metric_values.not_offered",
    `This metric's Values do not offer that ${field}.`,
    undefined,
    {
      field,
      value,
      rule: `Offered: ${list}.`,
      suggestion: `Use one of: ${list}.`,
    },
  );
}

const unavailable = (field: string, dataset: string | null, rule: string) =>
  new ServiceError(
    409,
    "values_unavailable",
    "This metric's values cannot be served by date yet.",
    undefined,
    {
      field,
      rule,
      suggestion: `Add datasets.${dataset ?? "<dataset>"}.date to semantic/metric_values.yml, naming the dataset's date field.`,
    },
  );

function tagged(tags: string[], key: string) {
  const prefix = `${key}:`;
  return tags.find((tag) => tag.startsWith(prefix))?.slice(prefix.length);
}

function metadataDate(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}/u.test(value))
    throw new Error("Values metadata answered a date that is not a date");
  return value.slice(0, 10);
}

export function createMetricValuesService(deps: {
  catalog: {
    getMetric(principal: Principal, input: { name: string }): Promise<Metric>;
  };
  queries: ValuesQueries;
  publicBaseUrl: URL;
  /** Adds the metric's notes on the answered window; left out, the answer has none. */
  notes?: Pick<RecordService, "metricNotes">;
  now?: () => Date;
  /** The days every number ends on. Without it, those of the clock in UTC. */
  days?: DataDaysReader;
}) {
  const {
    catalog,
    queries,
    publicBaseUrl,
    notes,
    days = clockDays(deps.now),
  } = deps;
  const weekStart = WEEK_STARTS.findIndex((day) => day === queries.weekStarts);
  if (weekStart < 0)
    throw new Error("Values requires a valid project week start");

  return {
    /** One metric's numbers: the catalog says it is visible, then one governed query. */
    async read(
      principal: Principal,
      name: string,
      input: ValuesInput,
      responseSignal?: AbortSignal,
      requestId?: string,
    ): Promise<ValuesAnswer> {
      const metric = await catalog.getMetric(principal, { name });
      const { values, dataset } = metric;
      if (values === null || values === undefined || dataset === null)
        throw unavailable(
          "values",
          dataset,
          "A metric needs a resolved block from semantic/metric_values.yml.",
        );
      if (values.date === null)
        throw unavailable(
          "values.date",
          dataset,
          "A metric's dataset needs a date field to be served by date.",
        );

      const period = input.period ?? values.period;
      if (!values.periods.includes(period))
        throw notOffered("period", period, values.periods);
      const asked = input.grain ?? values.grain;
      const grainChoice = GRAINS.find((each) => each === asked);
      if (grainChoice === undefined) throw notOffered("grain", asked, GRAINS);
      const askedCompare = input.compare ?? values.compare;
      const compare = COMPARES.find((each) => each === askedCompare);
      if (compare === undefined)
        throw notOffered("compare", askedCompare, COMPARES);
      const breakdown = input.breakdown ?? values.breakdown;
      const names = Object.keys(values.breakdowns);
      if (breakdown !== "none" && !names.includes(breakdown))
        throw notOffered("breakdown", breakdown, ["none", ...names]);
      const field = breakdown === "none" ? null : values.breakdowns[breakdown];
      if (field === undefined) throw notOffered("breakdown", breakdown, names);
      if (input.member !== undefined && field === null)
        throw notOffered("member", input.member, [
          "a member needs a breakdown",
        ]);

      const length = Number(period.slice(0, -1));
      const inMonths = period.endsWith("m");
      // The last day that is complete: an unfinished one is left out, so the
      // period compares with as many whole days.
      const complete = lastCompleteDay(
        await days.read({
          datasets: new Set([dataset]),
          named: [`${dataset}.${metric.name}`],
        }),
        [`${dataset}.${metric.name}`],
      );
      // One bounded lookup serves both freshness and colours. It has no range
      // filter, so a quiet member keeps its place when the visible range changes.
      const freshnessDate = values.freshness_date ?? values.date;
      const metadata = await unstoredQuery(queries)(
        principal,
        {
          dataset,
          aql: `explore { ${field === null ? "" : `dimensions { member: ${field} } `}measures { through: max(${freshnessDate}), since: min(${freshnessDate}) } }`,
          // anfra marks a result that exactly reaches its cap as possibly cut.
          limit: field === null ? 2 : MAX_ROWS,
          page_size: field === null ? 2 : MAX_ROWS,
        },
        { responseSignal, requestId },
      );
      if (metadata.has_more || metadata.next_cursor !== null)
        throw new ServiceError(
          400,
          "answer_too_large",
          "This breakdown has more members than one answer holds.",
          undefined,
          {
            field: "breakdown",
            value: MAX_ROWS,
            rule: `A values answer holds at most ${String(MAX_ROWS)} members.`,
            suggestion: "Use no breakdown or a breakdown with fewer members.",
          },
        );
      const metadataFields = metadata.result.fields;
      const throughColumn = metadataFields.indexOf("through");
      if (throughColumn < 0)
        throw new Error("Values metadata answered without through");
      const sinceColumn = metadataFields.indexOf("since");
      if (sinceColumn < 0)
        throw new Error("Values metadata answered without since");
      let since: string | null = null;
      let through: string | null = null;
      const memberValues = new Map<string, string | number | boolean | null>();
      for (const row of metadata.result.records) {
        const date = metadataDate(row[throughColumn]);
        const first = metadataDate(row[sinceColumn]);
        if (first !== null && (since === null || first < since)) since = first;
        if (date !== null) {
          const end = date > complete ? complete : date;
          if (through === null || end > through) through = end;
        }
        if (field !== null) {
          const value = row[metadataFields.indexOf("member")];
          if (
            value !== null &&
            typeof value !== "string" &&
            typeof value !== "number" &&
            typeof value !== "boolean"
          )
            throw new Error("Values metadata answered an invalid member");
          memberValues.set(value === null ? BLANK : String(value), value);
        }
      }
      if (through !== null)
        through = addDays(through, -values.matures_after_days);
      const members = [...memberValues.keys()].sort();
      if (input.member !== undefined && !memberValues.has(input.member))
        throw notOffered("member", input.member, members);
      const start = inMonths
        ? addMonths(
            bucketOf(through ?? complete, "month", weekStart),
            1 - length,
          )
        : addDays(through ?? complete, 1 - length);
      const grain: Grain =
        grainChoice !== "auto"
          ? grainChoice
          : inMonths || length > 186
            ? "month"
            : length > 31
              ? "week"
              : "day";
      const shifted = (date: string) =>
        compare === "previous_period" && !inMonths
          ? addDays(date, -length)
          : addMonths(date, compare === "last_year" ? -12 : -length);

      // The headline compares the exact period. A point of the line compares
      // with the same, but a week with a week, a whole number of weeks back.
      const weekDays =
        grain === "week" ? weekShiftDays(compare, start, shifted(start)) : null;
      const rowShifted =
        weekDays === null
          ? shifted
          : (date: string) => addDays(date, -weekDays);
      // A partial history would compare different days and invent a verdict.
      // Each shift has its own first day, so either may hold without the other.
      const held = (moved: (date: string) => string) =>
        compare !== "none" && since !== null && moved(start) >= since;
      const interval =
        compare === "last_year"
          ? "-1 year"
          : `-${String(length)} ${inMonths ? "month" : "day"}`;
      const shift = held(shifted) ? interval : null;
      const rowShift = !held(rowShifted)
        ? null
        : weekDays === null
          ? interval
          : `-${String(weekDays)} day`;

      const view = {
        metric: metric.name,
        date: values.date,
        field,
        grain,
        start,
        end: through ?? complete,
      };
      const aql = valuesAql({ ...view, shift, rowShift });
      const member =
        input.member === undefined ? undefined : memberValues.get(input.member);
      const ruled = queries.rowRuled?.(dataset) === true;
      // The answer shows the query a reader under the same rules can run again
      // for these rows: the view's plain query under row rules, whether or not
      // its range held data, with a picked member written into its filters. A
      // member whose text holds a control character is left out, and the
      // answer says the query is not exact, so no command offers it for a paste.
      const filter =
        field === null || member === undefined
          ? null
          : memberFilter(field, member);
      const exact = member === undefined || filter !== null;
      const shown = ruled
        ? ruledViewAql({ ...view, filter })
        : valuesAql({ ...view, shift, rowShift, filter });
      const filters =
        field === null || member === undefined
          ? []
          : [
              {
                field,
                operator: member === null ? "is_null" : "is",
                values:
                  member === null
                    ? []
                    : [typeof member === "boolean" ? member : String(member)],
              },
            ];
      const ask = async (text: string) => {
        const page = await unstoredQuery(queries)(
          principal,
          {
            dataset,
            aql: text,
            limit: MAX_ROWS,
            page_size: MAX_ROWS,
            ...(filters.length === 0
              ? {}
              : {
                  input: {
                    filters,
                    conditions: [],
                    sorts: [],
                    dateDrills: [],
                  },
                }),
          },
          // The totals below are read from whichever row holds them (`fill`).
          { responseSignal, requestId, totalsFromAnyRow: true },
        );
        // The store cuts a page by bytes as well as rows: either way the set is partial.
        if (page.has_more || page.next_cursor !== null)
          throw new ServiceError(
            400,
            "answer_too_large",
            "This view has more rows than one answer holds.",
            undefined,
            {
              field: "grain",
              value: MAX_ROWS,
              rule: `A values answer is one page of at most ${String(MAX_ROWS)} rows, one per period and member.`,
              suggestion:
                "Use a coarser grain, a shorter period or no breakdown.",
            },
          );
        return { fields: page.result.fields, records: page.result.records };
      };
      const { fields, records: rows } =
        through === null || through < start
          ? { fields: [] as string[], records: [] as unknown[][] }
          : ruled
            ? await ruledRows({
                ask,
                metric: metric.name,
                date: values.date,
                field,
                grain,
                start,
                end: through,
                weekStart,
                buckets: bucketsOf(start, through, grain, weekStart),
                dateOf: metadataDate,
                shifted: shift === null ? null : shifted,
                rowShifted: rowShift === null ? null : rowShifted,
                periodTotals: input.member === undefined,
              })
            : await ask(aql);

      const column = (name: string) => fields.indexOf(name);
      const pairAt = (row: (typeof rows)[number], prefix: string): Pair => ({
        value: numeric(row[column(`${prefix}value`)]),
        comparison: numeric(row[column(`${prefix}comparison`)]),
      });
      const fill = (old: Pair | undefined, next: Pair): Pair => ({
        value: old?.value ?? next.value,
        comparison: old?.comparison ?? next.comparison,
      });
      const overall = new Map<string, Pair>();
      const cells = new Map<string, Map<string, Pair>>();
      const memberTotals = new Map<string, Pair>();
      let total = EMPTY;
      let periodShape = "";
      for (const row of rows) {
        const at = row[column("period")];
        // The generated period expression is a semantic date. Compare its calendar
        // value, but write derived periods in the same shape as its rows.
        const start = metadataDate(at);
        if (typeof at === "string") periodShape = at.slice(10);
        total = fill(total, pairAt(row, "total_"));
        if (field === null) {
          if (start !== null) overall.set(start, pairAt(row, ""));
          continue;
        }
        const cell = row[column("member")];
        const member =
          cell === null
            ? BLANK
            : typeof cell === "string"
              ? cell
              : JSON.stringify(cell);
        memberTotals.set(
          member,
          fill(memberTotals.get(member), pairAt(row, "member_")),
        );
        if (start === null) continue;
        overall.set(start, fill(overall.get(start), pairAt(row, "period_")));
        const own = cells.get(member) ?? new Map<string, Pair>();
        own.set(start, pairAt(row, ""));
        cells.set(member, own);
      }
      const buckets = bucketsOf(start, through ?? complete, grain, weekStart);
      const points = (members.length + 2) * buckets.length;
      if (points > 20_000)
        throw new ServiceError(
          400,
          "answer_too_large",
          "This view has more points than one answer holds.",
          undefined,
          {
            field: "grain",
            value: points,
            rule: "A values answer holds at most 20,000 points.",
            suggestion:
              "Use a coarser grain, a shorter period or no breakdown.",
          },
        );
      const current =
        through === null ? null : bucketOf(through, grain, weekStart);
      const rollup = tagged(metric.tags, "rollup");
      const series = (
        seriesName: string,
        of: Map<string, Pair>,
        member = false,
      ) => ({
        name: seriesName,
        points: buckets.map((bucket) => ({
          start: bucket + periodShape,
          value:
            of.get(bucket)?.value ?? (member && rollup === "sum" ? "0" : null),
          partial:
            // A window of days can begin inside its first week or month.
            (!inMonths &&
              grain !== "day" &&
              bucket === buckets[0] &&
              start !== bucket) ||
            (bucket === current &&
              // Its last day is complete, so a day is, and a week or a month
              // is once that day ends it.
              (grain === "week"
                ? new Date(through ?? complete).getUTCDay() !==
                  (weekStart + 6) % 7
                : grain === "month" &&
                  addDays(through ?? complete, 1).slice(0, 7) ===
                    (through ?? complete).slice(0, 7))),
        })),
      });
      const direction = tagged(metric.tags, "direction");
      const rolled = (of: Map<string, Pair>, range: Pair): Pair => {
        if (rollup !== "first") return range;
        const held = buckets.filter(
          (bucket) => (of.get(bucket)?.value ?? null) !== null,
        );
        const chosen = held[0];
        const first = chosen === undefined ? EMPTY : (of.get(chosen) ?? EMPTY);
        // A week's own comparison is 52 weeks back, and the headline's the
        // exact period, whose total is its first value.
        return chosen !== undefined && grain === "week"
          ? { ...first, comparison: range.comparison }
          : first;
      };
      const selected =
        input.member === undefined
          ? overall
          : (cells.get(input.member) ?? new Map<string, Pair>());
      const headline = rolled(
        selected,
        input.member === undefined
          ? total
          : (memberTotals.get(input.member) ?? EMPTY),
      );
      const canonical = `${dataset}.${metric.name}`;
      const link = new URL(
        `/api/v1/metrics/${encodeURIComponent(canonical)}/values`,
        publicBaseUrl,
      );
      link.search = new URLSearchParams({
        period,
        grain,
        compare,
        ...(field !== null && { breakdown }),
        ...(input.member !== undefined && { member: input.member }),
        format: "csv",
      }).toString();
      const noted =
        notes === undefined
          ? {}
          : await notes.metricNotes(
              principal,
              metric.name,
              {
                from: view.start,
                to: view.end,
                ...(field !== null &&
                  input.member !== undefined && {
                    member: { breakdown, field, value: input.member },
                  }),
              },
              requestId,
            );
      return {
        metric: canonical,
        through,
        format: metric.format,
        period,
        from: view.start,
        to: view.end,
        grain,
        compare,
        headline: { ...headline, ...compared(headline, direction) },
        series: [
          series("current", selected),
          ...(compare === "none"
            ? []
            : [
                {
                  name: "comparison",
                  points: buckets.map((bucket) => ({
                    start: rowShifted(bucket) + periodShape,
                    value: selected.get(bucket)?.comparison ?? null,
                    partial: false,
                  })),
                },
              ]),
          ...members.map((member) =>
            series(member, cells.get(member) ?? new Map<string, Pair>(), true),
          ),
        ],
        breakdown:
          field === null
            ? null
            : {
                field: breakdown,
                members,
                rows: members.map((member) => {
                  const pair = rolled(
                    cells.get(member) ?? new Map<string, Pair>(),
                    memberTotals.get(member) ?? EMPTY,
                  );
                  return {
                    member,
                    ...pair,
                    share:
                      rollup === "sum" &&
                      pair.value !== null &&
                      total.value !== null &&
                      Number(total.value) !== 0
                        ? Number(pair.value) / Number(total.value)
                        : null,
                    change: compared(pair, direction).change,
                  };
                }),
              },
        aql: shown,
        aql_exact: exact,
        csv_url: link.href,
        ...noted,
      };
    },
  };
}

/** The chart roles of a served palette.css, whose first block is light; Bottle with no brand folder. */
export function rolesFromPalette(css: string | null): Roles {
  if (css === null) return BOTTLE_ROLES;
  const roles = { ...BOTTLE_ROLES };
  for (const role of CHART_ROLES) {
    const found = new RegExp(`--mb-${role}:\\s*(#[0-9a-fA-F]{3,8})`).exec(css);
    if (found?.[1] === undefined)
      throw new Error(`palette.css has no --mb-${role}: rebuild with mb build`);
    roles[role] = found[1];
  }
  return roles;
}

/** The same numbers as CSV, SVG or PNG: the picture is the option the screen draws. */
export async function renderValues(
  answer: ValuesAnswer,
  format: "csv" | "svg" | "png",
  roles: Roles,
  brand: NumberBrand,
): Promise<{ body: Buffer; type: string }> {
  if (format === "csv")
    return {
      type: "text/csv; charset=utf-8",
      body: Buffer.from(
        [
          csvLine(["start", "series", "value", "partial"]),
          ...answer.series.flatMap((series) =>
            series.points.map((point) =>
              csvLine(
                [point.start, series.name, point.value, point.partial],
                CSV_COLUMNS,
              ),
            ),
          ),
        ].join(""),
      ),
    };
  // Loaded on the first picture: most calls answer JSON and never need ECharts' memory.
  const echarts = await import("echarts");
  const chart = echarts.init(null, null, {
    renderer: "svg",
    ssr: true,
    ...CHART_SIZE,
  });
  chart.setOption({
    ...valuesOption(answer, roles, {
      ...CHART_SIZE,
      breakdownLines: false,
      brand,
    }),
    backgroundColor: roles["surface-raised"],
    animation: false,
  });
  const svg = chart.renderToSVGString();
  chart.dispose();
  if (format === "svg")
    return { type: "image/svg+xml; charset=utf-8", body: Buffer.from(svg) };
  const png = new Resvg(svg, {
    font: {
      loadSystemFonts: false,
      fontFiles: [FONT],
      defaultFontFamily: "Inter",
    },
    fitTo: { mode: "zoom", value: 2 },
  })
    .render()
    .asPng();
  return { type: "image/png", body: Buffer.from(png) };
}
