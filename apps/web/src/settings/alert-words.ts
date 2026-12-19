import {
  DEFAULT_NUMBER_BRAND,
  formatValue,
  type NumberBrand,
} from "@metrics-book/charts";
import { useQuery } from "@tanstack/react-query";
import { metricQuery } from "../catalog/values/queries";
import { significantDigits } from "../charts/compact-value";
import { brandQuery } from "../shell/brand";
import { sentence, spelled } from "../shell/text";
import type {
  AlertCondition,
  AlertFilter,
  AlertPreview,
} from "./alert-preview-data";

export type Grain = "day" | "week" | "month";
export type MessageLimit = { count: number; per: Grain };
type Condition = AlertCondition | { outside: "expected" };

/** What the alert screen knows of a metric: its name, format and splits. */
export type MetricFacts = {
  name: string;
  label: string;
  format: string | null;
  /** The fields an alert may filter or split by. */
  fields: readonly string[];
  /** Whether it can be checked at all: it has a calendar date. */
  dated: boolean;
  /** A field's everyday name: the breakdown key the metric gives it. */
  fieldName: (field: string) => string;
};

/** A field in words when the metric names no breakdown for it: "shipping country code". */
export const fieldWords = (field: string) =>
  spelled(field.split(".").at(-1) ?? field);

export function useMetricFacts(metric: string): MetricFacts | undefined {
  const entry = useQuery({
    ...metricQuery(metric),
    enabled: /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/u.test(metric),
  });
  const data = entry.data;
  if (data === undefined) return undefined;
  const breakdowns = data.values?.breakdowns ?? {};
  const named = new Map(
    Object.entries(breakdowns).map(([key, field]) => [field, spelled(key)]),
  );
  return {
    name: metric,
    label: data.label ?? sentence(metric.split(".").at(-1) ?? metric),
    format: data.format ?? null,
    fields: data.split_by ?? [],
    dated: Boolean(data.values?.date),
    fieldName: (field) => named.get(field) ?? fieldWords(field),
  };
}

/** Formats values the way the metric's own numbers are written. */
export function useNumbers(format: string | null | undefined) {
  const brand = useQuery(brandQuery).data ?? DEFAULT_NUMBER_BRAND;
  return numbers(format ?? null, brand);
}

/** A percent format keeps fractions: 0.1 reads 10%. */
export const isPercent = (format: string | null) =>
  format !== null && /%/u.test(format.replace(/"[^"]*"/gu, ""));

export function numbers(format: string | null, brand: NumberBrand) {
  const value = (number: number | string) => {
    const whole = Number.isInteger(
      Number(number) * (isPercent(format) ? 100 : 1),
    );
    return formatValue(
      number,
      format,
      whole && !isPercent(format)
        ? { ...brand, minimumFractionDigits: 0, maximumFractionDigits: 0 }
        : brand,
    );
  };
  const change = (fraction: number) =>
    new Intl.NumberFormat(brand.locale, {
      style: "percent",
      signDisplay: "exceptZero",
      maximumFractionDigits: Math.abs(fraction) < 0.1 ? 1 : 0,
    }).format(fraction);
  // An axis's labels keep the digits of their step, or two ticks read alike.
  /** A value as an axis writes it: short once it is long. */
  const tick = (number: number) =>
    formatValue(number, format, {
      ...brand,
      ...(Math.abs(number) >= 10_000 && { notation: "compact" as const }),
      maximumSignificantDigits: significantDigits(number),
    });
  const changeTick = (fraction: number) =>
    new Intl.NumberFormat(brand.locale, {
      style: "percent",
      signDisplay: "exceptZero",
      maximumSignificantDigits: significantDigits(fraction),
    }).format(fraction);
  return { value, change, tick, changeTick };
}

/** An English plural for a dimension's name: "country" is "countries". */
export function plural(noun: string, count: number) {
  if (count === 1) return noun;
  if (/[^aeiou]y$/u.test(noun)) return `${noun.slice(0, -1)}ies`;
  if (/(?:s|x|z|ch|sh)$/u.test(noun)) return `${noun}es`;
  return `${noun}s`;
}

export const counted = (count: number, noun: string) =>
  `${String(count)} ${plural(noun, count)}`;

const GRAIN_NOUN: Record<Grain, string> = {
  day: "day",
  week: "week",
  month: "month",
};
/**
 * How many messages an alert may send, as a sentence: to the reader alone, to
 * each person, and to each Slack channel it posts in. Metrics Book has no limit.
 */
export function messageLimitText(
  { count, per }: MessageLimit,
  to: "you" | "each person",
  channels = false,
) {
  const posts = channels
    ? `, and at most ${counted(count, "message")} a ${per} in each Slack channel`
    : "";
  return `Sends ${to} at most ${counted(count, "email")} and ${counted(count, "Slack message")} a ${per}${posts}. Metrics Book still shows everything.`;
}

export const GRAIN_ADVERB: Record<Grain, string> = {
  day: "daily",
  week: "weekly",
  month: "monthly",
};

/** A change's sign as a person says it. */
const changeVerb = (change: string) =>
  change.startsWith("-")
    ? "down"
    : change.startsWith("+")
      ? "up"
      : "changes by";

/** The far bound of a range, as the number the person typed. */
export const farBound = (when: Condition) =>
  "at_most" in when
    ? when.at_most
    : "at_least" in when
      ? when.at_least
      : undefined;

/** The limit a rule is checked against, as the reader reads it: "10%" or "-15%". */
export function limitText(when: Condition, value: (n: number) => string) {
  if ("change" in when) return when.change;
  if ("above" in when) return value(when.above);
  if ("below" in when) return value(when.below);
  return "its expected range";
}

/**
 * A rule in one plain sentence: "Return rate above 10% in a month, for each
 * country" or "Net sales of Jackets down 15% on the week before".
 */
export function ruleSentence(
  rule: {
    metric: string;
    when: Condition;
    grain: Grain;
    filters?: readonly AlertFilter[];
    by?: string | null;
  },
  facts: MetricFacts | undefined,
  value: (n: number) => string,
  nameOf: (value: string, field: string) => string = (each) => each,
) {
  const metric =
    facts?.label ?? sentence(rule.metric.split(".").at(-1) ?? rule.metric);
  const filters = (rule.filters ?? [])
    .map((filter) =>
      filter.values
        .map((each: string | number | boolean) =>
          typeof each === "string" ? nameOf(each, filter.field) : String(each),
        )
        .join(" and "),
    )
    .join(", ");
  const of = filters ? ` of ${filters}` : "";
  const when = rule.when;
  const grain = GRAIN_NOUN[rule.grain];
  let condition: string;
  if ("change" in when) {
    const against =
      when.against === "prior_year"
        ? `on the same ${grain} last year`
        : `on the ${grain} before`;
    condition = `${changeVerb(when.change)} ${when.change.replace(/^[+\-±]/u, "")} ${against}`;
  } else if ("above" in when) {
    const far = farBound(when);
    condition = `${far === undefined ? "above" : "between"} ${value(when.above)}${far === undefined ? "" : ` and ${value(far)}`} in a ${grain}`;
  } else if ("below" in when) {
    const far = farBound(when);
    condition =
      far === undefined
        ? `under ${value(when.below)} in a ${grain}`
        : `between ${value(far)} and ${value(when.below)} in a ${grain}`;
  } else condition = `outside its expected range in a ${grain}`;
  const by = rule.by
    ? `, for each ${facts?.fieldName(rule.by) ?? fieldWords(rule.by)}`
    : "";
  return `${metric}${of} ${condition}${by}`;
}

const day = (iso: string) => new Date(`${iso}T00:00:00Z`);

/** The latest complete period as a person names it: "November", "last week", "yesterday". */
export function latestName(grain: Grain, start: string, now = new Date()) {
  if (grain === "day") return "yesterday";
  if (grain === "week") return "last week";
  const date = day(start);
  return date.toLocaleString("en-GB", {
    month: "long",
    timeZone: "UTC",
    ...(date.getUTCFullYear() === now.getUTCFullYear()
      ? {}
      : { year: "numeric" }),
  });
}

/**
 * The period a preview ends on, as a person names it. "last week" and
 * "yesterday" mean the latest complete one, so a `past` day or week, one a
 * notification named, is called by its date.
 */
export function namedPeriod(
  grain: Grain,
  start: string,
  past: boolean,
  now = new Date(),
) {
  if (!past || grain === "month") return latestName(grain, start, now);
  const year = day(start).getUTCFullYear();
  const name = periodName(grain, start);
  return year === now.getUTCFullYear() ? name : `${name} ${String(year)}`;
}

/** A named period after its preposition: "in November", "on 7 Dec", "last week". */
export function inPeriod(name: string) {
  if (/^(?:last|yesterday)/u.test(name)) return name;
  return /^\d/u.test(name) ? `on ${name}` : `in ${name}`;
}

/** A period's short name on a strip of them: "Jun", "7 Dec". */
export function periodShort(grain: Grain, start: string) {
  return day(start).toLocaleString("en-GB", {
    timeZone: "UTC",
    ...(grain === "month"
      ? { month: "short" }
      : { day: "numeric", month: "short" }),
  });
}

/** One period's name in a sentence: "November", "the week of 7 Dec", "7 Dec". */
export function periodName(grain: Grain, start: string) {
  if (grain === "month")
    return day(start).toLocaleString("en-GB", {
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    });
  const short = periodShort(grain, start);
  return grain === "week" ? `the week of ${short}` : short;
}

/** The headline number of a preview's latest period, and whether it is over. */
export function latestFigure(
  preview: AlertPreview,
  when: Condition,
  noun: string,
  format: ReturnType<typeof numbers>,
) {
  const period = preview.periods.at(-1);
  if (preview.masked || period === undefined) return null;
  const over = (period.over ?? 0) > 0;
  if (preview.rule.by !== null)
    return { text: counted(period.over ?? 0, noun), over };
  if ("change" in when) {
    const change = preview.latest.groups[0]?.change ?? null;
    return change === null
      ? { text: "No comparison", over }
      : { text: format.change(change), over };
  }
  if (period.value === null) return { text: "No value", over };
  return { text: format.value(period.value), over };
}
