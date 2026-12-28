import type { EChartsOption } from "echarts";
import {
  bodyParts,
  bodyText,
  numberSections,
  parenthesised,
  parseFormat,
  sectionFor,
  textSection,
  trailingSigns,
  type FormatStatus,
} from "./number-format.js";
import { dateTimeFormat, numberFormat } from "./intl.js";
import { heldDays } from "./page-filters.js";

export { joinApart } from "./apart.js";
export { dateTimeFormat, numberFormat } from "./intl.js";
export {
  cutOutsideLinks,
  HALF_OPEN,
  METRIC_LINK,
  METRIC_PAGES,
  metricLinks,
  metricLinkWords,
  metricOfAddress,
  namedReferences,
  sentence,
  spelled,
  type WrittenMetricLink,
} from "./references.js";
export {
  valueDescription,
  valueMatches,
  valueName,
  valueNamerSource,
  valueSettingsSource,
  valueTone,
  type ValueNames,
  type ValueTone,
} from "./value-names.js";
export {
  FORMAT_STATUSES,
  formatProblem,
  parseFormat,
  type FormatProblem,
  type FormatStatus,
} from "./number-format.js";

export type CalendarGrain = "day" | "month" | "year";

/** Date meaning is a calendar value, even when Arrow carries a timestamp. */
export function formatResultCell<T>(
  value: T,
  column: { semantic_type?: string } | undefined,
  grain: CalendarGrain = "day",
): T | string {
  if (column?.semantic_type !== "date" || typeof value !== "string")
    return value;
  return value.slice(0, grain === "year" ? 4 : grain === "month" ? 7 : 10);
}

const TIER_ORDER = ["north_star", "driver", "guardrail", "diagnostic"];

/** Most important first; stable sorting preserves the catalog's name order. */
export const byTier = <Metric extends { tier: string | null }>(
  metrics: readonly Metric[],
) =>
  metrics.toSorted((left, right) => {
    const rank = (tier: string | null) => {
      const value = tier === null ? -1 : TIER_ORDER.indexOf(tier);
      return value < 0 ? TIER_ORDER.length : value;
    };
    return rank(left.tier) - rank(right.tier);
  });

/** What `GET /api/v1/metrics/{name}/values` answers: the wire's own keys. */
export type ValuesAnswer = {
  metric: string;
  through: string | null;
  format?: string | null;
  period: string;
  /** The first and last day the answer covers, YYYY-MM-DD. */
  from: string;
  to: string;
  grain: "day" | "week" | "month";
  compare: "last_year" | "previous_period" | "none";
  headline: {
    value: string | null;
    comparison: string | null;
    change: number | null;
    verdict: "better" | "worse" | "flat" | null;
  };
  /** "current", then "comparison" unless compare is none, then one per member. */
  series: {
    name: string;
    points: { start: string; value: string | null; partial: boolean }[];
  }[];
  breakdown: {
    field: string;
    members: string[];
    rows: {
      member: string;
      value: string | null;
      share: number | null;
      comparison: string | null;
      change: number | null;
    }[];
  } | null;
  aql: string;
  /** False when a picked member could not be written into aql safely: it then reads every member, and no command offers it. */
  aql_exact: boolean;
  csv_url: string;
  /** The notes whose range overlaps from..to, newest first, when the reader may read them. */
  annotations?: ValuesNote[];
  /** How many more notes there are than annotations holds. */
  annotations_truncated?: number;
};

/** One annotation record, as the records read answers it. */
export type ValuesNote = {
  id: string;
  key: string | null;
  fields: Record<string, unknown>;
  author: string;
  version: number;
  hidden: boolean;
  metric: string | null;
  from: string | null;
  to: string | null;
  attach_grain: string | null;
  narrow: Record<string, string>;
  created_at: string;
  updated_at: string;
};

const CATEGORICAL = [
  "cat-1",
  "cat-2",
  "cat-3",
  "cat-4",
  "cat-5",
  "cat-6",
  "cat-7",
  "cat-8",
] as const;

/** The palette roles a chart reads: the names of palette.css without --mb-. */
export const CHART_ROLES = [
  "chart-text",
  "chart-grid",
  "chart-axis",
  "current",
  "previous",
  "surface-raised",
  "ink",
  "border",
  ...CATEGORICAL,
] as const;

/** The palette roles as hex strings. */
export type Roles = Record<(typeof CHART_ROLES)[number], string>;

/** The product's own palette in light, for a deployment with no brand folder. */
export const BOTTLE_ROLES: Roles = {
  "chart-text": "#5c5f5b",
  "chart-grid": "#dededa",
  "chart-axis": "#c9c9c4",
  current: "#2f6e55",
  previous: "#94958f",
  "surface-raised": "#ffffff",
  ink: "#161716",
  border: "#dededa",
  "cat-1": "#1d865a",
  "cat-2": "#d2983f",
  "cat-3": "#3d73b6",
  "cat-4": "#cc7044",
  "cat-5": "#7955a0",
  "cat-6": "#83963a",
  "cat-7": "#c66b89",
  "cat-8": "#4f509c",
};

/**
 * A tooltip's colours: the look's `components.tooltip.style` as the page shows
 * it (`--mb-tooltip-ground` and `--mb-tooltip-ink`), with its edge. ECharts draws
 * its own shadow under every tooltip.
 */
export type TooltipLook = {
  ground: string;
  ink: string;
  border: string;
};

/** The raised tooltip, what a chart draws without a look: on surface-raised, in ink. */
const raisedTooltip = (roles: Roles): TooltipLook => ({
  ground: roles["surface-raised"],
  ink: roles.ink,
  border: roles.border,
});

/** A tooltip's ECharts colours. */
export const tooltipColours = (look: TooltipLook) => ({
  backgroundColor: look.ground,
  borderColor: look.border,
  textStyle: { color: look.ink },
});

const COMPARISON_LABEL = {
  last_year: "Last year",
  previous_period: "Previous period",
  none: "",
} as const;

const escaped = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

export const DEFAULT_NUMBER_BRAND = { locale: "en-GB", currency: "EUR" };
export type NumberBrand = typeof DEFAULT_NUMBER_BRAND;
/** Whether text is a decimal number, as the query service sends a metric's value. */
export const isDecimal = (value: string): value is `${number}` =>
  /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value);

/**
 * Whether two numbers are the same, but for what adding floating points loses.
 * That grows with `size`, what was added up without its signs: amounts that
 * cancel out lose as much as any others.
 */
export function sameNumber(
  left: string | null,
  right: string | null,
  size = 0,
) {
  if (left === right) return true;
  const a = Number(left ?? 0);
  const b = Number(right ?? 0);
  return Math.abs(a - b) <= 1e-11 * Math.max(Math.abs(a), Math.abs(b), size);
}

const CURRENCIES = new Set(Intl.supportedValuesOf("currency"));
const CURRENCY_SYMBOLS = new Map([
  ["$", "USD"],
  ["€", "EUR"],
  ["£", "GBP"],
  ["¥", "JPY"],
]);

type FormatOptions = Intl.NumberFormatOptions & NumberBrand;

type Part = Intl.NumberFormatPart;

const BIDI = /^[\u200e\u200f\u061c]+$/u;

/**
 * The sign Intl writes for a number, read from its parts: the minus or plus
 * part with the bidi marks beside it, in the locale's own symbols (U+2212 in
 * sv-SE, U+200E then `-` in he-IL), and the number without them. Null sign when
 * Intl writes none.
 */
const signed = (parts: Part[]) => {
  const text = (some: Part[]) => some.map((part) => part.value).join("");
  const all = text(parts);
  const at = parts.findIndex(
    (part) => part.type === "minusSign" || part.type === "plusSign",
  );
  if (at < 0) return { sign: null, all, rest: all };
  const bidi = (part: Part | undefined) =>
    part?.type === "literal" && BIDI.test(part.value);
  let start = at;
  let end = at + 1;
  while (bidi(parts[start - 1])) start--;
  while (bidi(parts[end])) end++;
  return {
    sign: text(parts.slice(start, end)),
    all,
    rest: text([...parts.slice(0, start), ...parts.slice(end)]),
  };
};

/**
 * Whether a section shows a sign, as Intl's signDisplay
 * (docs/specs/2026-12-09-conditional-formats.md, Signs). The caller's own
 * decides; without one, a negative section shows a negative value's sign only
 * where it writes one or its parentheses, and a `+` before the number shows a
 * sign on every value but zero.
 */
const signDisplay = (
  caller: Intl.NumberFormatOptions["signDisplay"],
  written: "+" | "-" | null,
  negative: boolean,
  parentheses: boolean,
): Intl.NumberFormatOptions["signDisplay"] =>
  caller !== undefined && caller !== "auto"
    ? caller
    : negative
      ? written !== null || parentheses
        ? "auto"
        : "never"
      : written === "+"
        ? "exceptZero"
        : "auto";

/**
 * The currency a number pattern asks for (`$`, `[$EUR]`, `EUR`), or the text it
 * writes beside the number where the marker is no currency.
 */
const currencyOf = (pattern: string | undefined, brandCurrency: string) => {
  const marker =
    pattern?.match(/\[\$([^\]]*)\]/)?.[1] ??
    pattern?.replace(/[eE][+-]?0+/g, "").match(/[^\s#0,.\[\]%;()_*+-]+/)?.[0];
  const currency =
    marker === ""
      ? brandCurrency
      : (CURRENCY_SYMBOLS.get(marker ?? "") ??
        (CURRENCIES.has(marker ?? "") ? marker : undefined));
  return {
    currency,
    literal: currency === undefined && marker !== undefined ? marker : "",
  };
};

/**
 * A number through one section's body, or with no format when body is null,
 * with at most one sign. The sign is Intl's minus or plus part for the value,
 * never the format's character. It stands where the body writes its sign;
 * with none, before the body's text, or where Intl puts it when the body
 * writes no text before the number. `negative` is Excel's negative section:
 * it shows the value without its sign unless it writes one, and
 * `(#,##0)` shows the value in parentheses instead.
 */
const numberText = (
  value: `${number}` | number,
  body: string | null,
  options: FormatOptions,
  negative = false,
) => {
  const { pattern, before, sign, between, suffix } =
    body === null
      ? { pattern: undefined, before: "", sign: null, between: "", suffix: "" }
      : bodyParts(body);
  const parentheses =
    negative && pattern !== undefined && parenthesised(pattern);
  const fractions = pattern?.match(/[0#][0#,]*\.([0#]*)/)?.[1] ?? "";
  const { currency, literal } = currencyOf(pattern, options.currency);
  const shown = signed(
    numberFormat(options.locale, {
      minimumFractionDigits:
        options.notation === "compact"
          ? 0
          : Math.min(100, (fractions.match(/0/g) ?? []).length),
      maximumFractionDigits:
        options.notation === "compact"
          ? currency !== undefined ||
            (body !== null && fractions === "" && !pattern?.includes("%"))
            ? 0
            : 12
          : body === null
            ? 2
            : Math.min(100, fractions.length),
      style:
        currency !== undefined
          ? "currency"
          : pattern?.includes("%")
            ? "percent"
            : "decimal",
      ...options,
      currency,
      signDisplay: signDisplay(
        options.signDisplay,
        sign,
        negative,
        parentheses,
      ),
    }).formatToParts(value),
  );
  const mark = parentheses ? "" : (shown.sign ?? "");
  const number =
    sign !== null
      ? `${before}${mark}${between}${shown.rest}`
      : between.trim() === "" && !parentheses
        ? `${between}${shown.all}`
        : `${mark}${between}${shown.rest}`;
  // The caller's signDisplay owns the sign: the format's trailing one would
  // show a second beside the number's own, or one under `never`.
  const after =
    pattern === undefined ||
    (options.signDisplay !== undefined && options.signDisplay !== "auto")
      ? ""
      : trailingSigns(pattern);
  const text = [`${number}${after}`, literal, suffix]
    .filter(Boolean)
    .join(" ")
    .trim();
  return parentheses && shown.sign !== null ? `(${text})` : text;
};

const readable = (format: string | null) => {
  if (format === null) return null;
  const parsed = parseFormat(format);
  return parsed.ok ? parsed : null;
};

/**
 * A metric value through its format's sections
 * (docs/specs/2026-12-09-conditional-formats.md). A format no renderer reads
 * shows the plain number, never a wrong label.
 */
export const formatValue = (
  value: string | number | null,
  format: string | null,
  options: FormatOptions,
) => {
  if (value === null) return "No value";
  const parsed = readable(format);
  if (typeof value === "string" && !isDecimal(value)) {
    const text = parsed === null ? null : textSection(parsed);
    if (text === null) throw new Error("A metric value is not decimal text");
    return bodyText(text.body, value);
  }
  const chosen = parsed === null ? null : sectionFor(parsed, Number(value));
  if (chosen === null) return numberText(value, null, options);
  const { section } = chosen;
  if (section.text) return bodyText(section.body);
  if (section.body.trim() === "") return "";
  return numberText(value, section.body, options, chosen.unsigned);
};

/**
 * A difference between two values of a metric, such as a change or a gap,
 * through the first section of its format that shows a plain number: no
 * condition, not text alone. A label such as "Watch" names a level, not a
 * change of one, so a format of labels alone gives a plain number.
 */
export const formatDifference = (
  value: string | number | null,
  format: string | null,
  options: FormatOptions,
) => {
  const parsed = readable(format);
  const plain = (parsed === null ? [] : numberSections(parsed.sections)).find(
    (each) => each.condition === null && !each.text && each.body.trim() !== "",
  );
  return formatValue(value, plain?.body ?? null, options);
};

/**
 * What a frame needs to write a metric's numbers as its format does, without
 * the format's parser: each number section's condition, decimals, percent,
 * currency and the text around the number. A drawing's `mb.format` reads it
 * (`formatterSource`); the host builds it from the same parser as `formatValue`.
 */
export type FormatSpec = {
  /** True when the sections are chosen by their conditions, else by sign. */
  conditional: boolean;
  sections: {
    condition: { operator: string; number: number } | null;
    /** The words a section shows in place of a number, such as "At risk". */
    text: string | null;
    decimals: number;
    percent: boolean;
    currency: string | null;
    before: string;
    sign: "+" | "-" | null;
    between: string;
    /** The signs the pattern writes after its number, as in `0-`. */
    trailing: string;
    after: string;
    parentheses: boolean;
  }[];
};

export const formatSpec = (
  format: string | null,
  brand: NumberBrand,
): FormatSpec | null => {
  const parsed = readable(format);
  if (parsed === null) return null;
  return {
    conditional: parsed.conditional,
    sections: numberSections(parsed.sections).map((section) => {
      if (section.text)
        return {
          condition: section.condition,
          text: bodyText(section.body),
          decimals: 0,
          percent: false,
          currency: null,
          before: "",
          sign: null,
          between: "",
          trailing: "",
          after: "",
          parentheses: false,
        };
      const { pattern, before, sign, between, suffix } = bodyParts(
        section.body,
      );
      const { currency, literal } = currencyOf(pattern, brand.currency);
      return {
        condition: section.condition,
        text: null,
        decimals: Math.min(
          100,
          (pattern.match(/[0#][0#,]*\.([0#]*)/)?.[1] ?? "").length,
        ),
        percent: pattern.includes("%"),
        currency: currency ?? null,
        before,
        sign,
        between,
        trailing: trailingSigns(pattern),
        after: [literal, suffix].filter(Boolean).join(" "),
        parentheses: parenthesised(pattern),
      };
    }),
  };
};

/**
 * `(value, name, short) => text`, as source a frame runs: a metric's number as
 * the block writes it, in full or short (`1.2m`) as a tile writes a number of
 * 10,000 or more that has no room. A self-contained function, so
 * it reads nothing of the page and costs no message to the host. A format it
 * has no spec for shows the plain number.
 */
function formatter(
  specs: Readonly<Record<string, FormatSpec | null>>,
  locale: string,
  currency: string,
) {
  const matches = (
    condition: { operator: string; number: number } | null,
    value: number,
  ) => {
    if (condition === null) return true;
    const { operator, number } = condition;
    return operator === "="
      ? value === number
      : operator === "<>"
        ? value !== number
        : operator === "<"
          ? value < number
          : operator === "<="
            ? value <= number
            : operator === ">"
              ? value > number
              : value >= number;
  };
  const write = (value: unknown, name: string, short?: boolean): string => {
    if (value === null || value === undefined) return "No value";
    const number = Number(value);
    if (!Number.isFinite(number)) return String(value);
    const spec = Object.hasOwn(specs, name) ? specs[name] : null;
    const plain = (each: number) =>
      new Intl.NumberFormat(locale, {
        maximumFractionDigits: short === true ? 1 : 2,
        ...(short === true && { notation: "compact" }),
      } as Intl.NumberFormatOptions).format(each);
    if (spec === null || spec === undefined) return plain(number);
    let section = spec.sections[0];
    let unsigned = false;
    if (spec.conditional)
      section = spec.sections.find((each) => matches(each.condition, number));
    else if (number < 0 && spec.sections[1] !== undefined) {
      section = spec.sections[1];
      unsigned = true;
    } else if (number === 0 && spec.sections[2] !== undefined)
      section = spec.sections[2];
    if (section === undefined) return plain(number);
    if (section.text !== null) return section.text;
    const options = {
      style:
        section.currency !== null
          ? "currency"
          : section.percent
            ? "percent"
            : "decimal",
      ...(section.currency !== null && {
        currency: section.currency || currency,
      }),
      minimumFractionDigits: short === true ? 0 : section.decimals,
      maximumFractionDigits: short === true ? 1 : section.decimals,
      ...(short === true && { notation: "compact" }),
      signDisplay: unsigned
        ? section.sign !== null || section.parentheses
          ? "auto"
          : "never"
        : section.sign === "+"
          ? "exceptZero"
          : "auto",
    } as Intl.NumberFormatOptions;
    // The sign Intl writes, apart from the number, with the direction marks
    // beside it, so the format decides where it stands.
    const parts = new Intl.NumberFormat(locale, options).formatToParts(number);
    const at = parts.findIndex(
      (part) => part.type === "minusSign" || part.type === "plusSign",
    );
    const text = (some: Intl.NumberFormatPart[]) =>
      some.map((part) => part.value).join("");
    const all = text(parts);
    let rest = all;
    let mark: string | null = null;
    if (at >= 0) {
      const bidi = (part: Intl.NumberFormatPart | undefined) =>
        part?.type === "literal" && /^[\u200e\u200f\u061c]+$/u.test(part.value);
      let first = at;
      let last = at + 1;
      while (bidi(parts[first - 1])) first--;
      while (bidi(parts[last])) last++;
      mark = text(parts.slice(first, last));
      rest = text([...parts.slice(0, first), ...parts.slice(last)]);
    }
    const sign = section.parentheses ? "" : (mark ?? "");
    const written =
      section.sign !== null
        ? `${section.before}${sign}${section.between}${rest}`
        : section.between.trim() === "" && !section.parentheses
          ? `${section.between}${all}`
          : `${sign}${section.between}${rest}`;
    const shown = [
      short === true ? written : `${written}${section.trailing}`,
      section.after,
    ]
      .filter(Boolean)
      .join(" ")
      .trim();
    return section.parentheses && mark !== null ? `(${shown})` : shown;
  };
  return (value: unknown, name: string, short?: boolean): string => {
    const full = write(value, name);
    if (short !== true || !(Math.abs(Number(value)) >= 10_000)) return full;
    const compact = write(value, name, true);
    return compact.length < full.length ? compact : full;
  };
}

/**
 * The source of `formatter` for a frame, as a function of the specs of its
 * metrics, so a frame takes new ones without new code.
 */
export const formatterSource = (brand: NumberBrand): string =>
  `(specs => (${formatter.toString()})(specs, ${JSON.stringify(brand.locale)}, ${JSON.stringify(brand.currency)}))`;

/** The same function, for a caller that is not in a frame. */
export const formatterOf = (
  specs: Record<string, FormatSpec | null>,
  brand: NumberBrand,
) => formatter(specs, brand.locale, brand.currency);

/**
 * The decimals a percentage format writes, or null for any other format. It
 * reads the format's own percent sign: one quoted in a label, as in
 * `0"% done"`, scales nothing, and a label or a sign around the number does
 * not hide it.
 */
export const percentDecimals = (format: string | null): number | null => {
  const parsed = readable(format);
  const sections = (
    parsed === null ? [] : numberSections(parsed.sections)
  ).filter((each) => !each.text && each.body.trim() !== "");
  const section =
    sections.find((each) => each.condition === null) ?? sections[0];
  if (section === undefined) return null;
  const { pattern } = bodyParts(section.body);
  return pattern?.includes("%")
    ? (pattern.match(/[0#][0#,]*\.([0#]*)/)?.[1]?.length ?? 0)
    : null;
};

/** The kit status of the section a value shows through, or null for plain text. */
export const formatStatus = (
  value: string | number | null,
  format: string | null,
): FormatStatus | null => {
  const parsed = value === null ? null : readable(format);
  if (parsed === null || value === null) return null;
  if (typeof value === "string" && !isDecimal(value))
    return textSection(parsed)?.status ?? null;
  return sectionFor(parsed, Number(value))?.section.status ?? null;
};

/**
 * Whether the section a value shows through is words alone, such as "At
 * risk", not a figure: a status with a figure beside it keeps the figure. A
 * value with no readable section is not text only.
 */
export const formatIsTextOnly = (
  value: string | number | null,
  format: string | null,
): boolean => {
  const parsed = value === null ? null : readable(format);
  if (parsed === null || value === null) return false;
  if (typeof value === "string" && !isDecimal(value)) return true;
  return sectionFor(parsed, Number(value))?.section.text ?? false;
};

const DATE_PARTS = {
  day: { day: "numeric", month: "short" },
  week: { day: "numeric", month: "short" },
  month: { month: "short", year: "numeric" },
} as const;
const calendarDay = (start: string) =>
  new Date(`${formatResultCell(start, { semantic_type: "date" })}T00:00:00Z`);
const shortDate = (start: string, grain: ValuesAnswer["grain"]) =>
  dateTimeFormat("en-GB", {
    ...DATE_PARTS[grain],
    timeZone: "UTC",
  }).format(calendarDay(start));
const fullDate = (start: string, grain: ValuesAnswer["grain"]) => {
  if (grain === "month") return shortDate(start, grain);
  const date = dateTimeFormat("en-GB", {
    dateStyle: "medium",
    timeZone: "UTC",
  }).format(calendarDay(start));
  return grain === "week" ? `Week of ${date}` : date;
};

/** A value against its comparison as a share of the comparison, or null when either is missing or the comparison is zero. */
export const relativeChange = (value: number | null, base: number | null) =>
  value === null || base === null || base === 0
    ? null
    : (value - base) / Math.abs(base);

/**
 * A relative change as people read it: signed, one decimal, "+20.0%". The sign
 * is Intl's, in the locale's own symbols; a change that rounds to zero has none.
 */
export const changeText = (change: number, brand: NumberBrand) =>
  formatValue(change, "0.0%", { ...brand, signDisplay: "exceptZero" });

/** Whether a format writes a share of one, such as `0.0%`. */
export const percentFormat = (format: string | null) =>
  /%/u.test((format ?? "").replace(/"[^"]*"|\[[^\]]*\]/gu, ""));

/** The decimals a rate's change in points shows: its format's own, and at least one. */
const pointsDecimals = (format: string | null) =>
  Math.max(1, /\.([0#]+)%/u.exec(format ?? "")?.[1]?.length ?? 0);

/** A rate's change in points of the rate, signed: 0.031 is "+3.1 pp", and "+3.10 pp" beside a rate written 0.00%. */
export const pointsText = (
  change: number,
  format: string | null,
  options: FormatOptions,
) =>
  `${formatValue(change * 100, `0.${"0".repeat(pointsDecimals(format))}`, { signDisplay: "exceptZero", ...options })} pp`;

/** Whether a change in points shows as zero at the decimals `pointsText` writes. */
export const pointsRoundToZero = (change: number, format: string | null) =>
  Math.abs(change) * 100 < 0.5 * 10 ** -pointsDecimals(format);

/**
 * Whether a relative change shows as zero at the one decimal `changeText`
 * writes: 0.049% is "0.0%". Such a change is neutral:
 * no arrow and no better or worse, whatever the amount beside it. The rounding
 * is Intl's, so it agrees with the text `changeText` writes.
 */
export const roundsToZero = (change: number) =>
  !/[1-9]/.test(
    numberFormat("en", {
      style: "percent",
      minimumFractionDigits: 0,
      maximumFractionDigits: 1,
    }).format(Math.abs(change)),
  );

/**
 * Whether an amount difference shows as zero at the precision of the format it
 * is written in: 0.004 is "€0.00" on `€#,##0.00`, and 0.49 is "0" on `#,##0`.
 * Like a relative change that `roundsToZero`, such a difference is neutral: no
 * arrow, no better or worse, and no sign. The precision is the format's own, so
 * it agrees with the text `formatDifference` writes; a compact or percent
 * format rounds at its own scale. The difference and zero are formatted the
 * same way and compared, so digits in a unit or prefix ("kg CO2", "Q1") do
 * not matter.
 */
export const differenceRoundsToZero = (
  difference: number,
  format: string | null,
  brand: NumberBrand,
) => {
  const options = { ...brand, locale: "en", signDisplay: "never" } as const;
  return (
    formatDifference(Math.abs(difference), format, options) ===
    formatDifference(0, format, options)
  );
};

/**
 * Whether a change is neutral because it shows as zero: its relative change
 * (`relative`, when there is one) rounds to 0.0%, and with none, as when the
 * comparison is 0, its amount rounds to zero at the metric's format.
 */
export const changeRoundsToZero = (
  difference: number,
  relative: number | null,
  format: string | null,
  brand: NumberBrand,
) =>
  relative === null
    ? differenceRoundsToZero(difference, format, brand)
    : roundsToZero(relative);

const STATUS_LEVEL: Record<FormatStatus, number> = {
  better: 0,
  warning: 1,
  worse: 2,
};

/**
 * The change under a status, in words only: how many levels the value's
 * status moved from the comparison's, "1 level worse than last year" or
 * "Same level as the prior period". No arrow and no sign, so it carries no
 * colour of its own; the status does. Null when either value has no status.
 */
export const statusChangeText = (
  now: FormatStatus | null,
  before: FormatStatus | null,
  against: string,
) => {
  if (now === null || before === null) return null;
  const moved = STATUS_LEVEL[now] - STATUS_LEVEL[before];
  if (moved === 0) return `Same level as ${against}`;
  const levels = Math.abs(moved) === 1 ? "level" : "levels";
  const way = moved > 0 ? "worse" : "better";
  return `${Math.abs(moved)} ${levels} ${way} than ${against}`;
};

/** The one chart of a metric's values: the screen and the api's SVG and PNG draw this. */
export function valuesOption(
  answer: ValuesAnswer,
  roles: Roles,
  opts: {
    width: number;
    height: number;
    breakdownLines: boolean;
    tooltipMode?: "richText";
    /** The look's tooltip; raised on the roles when left out. */
    tooltip?: TooltipLook;
    brand: NumberBrand;
    /** A member as a person reads it (`valueName`); as it is stored by default. */
    memberName?: (member: string) => string;
  },
): EChartsOption {
  const [current, comparison] = answer.series;
  if (current === undefined)
    throw new Error("a values answer always has the current series");
  const members = answer.series.slice(answer.compare === "none" ? 1 : 2);
  const lines =
    opts.breakdownLines && answer.breakdown !== null
      ? members.map((series) => ({
          label: opts.memberName?.(series.name) ?? series.name,
          series,
          // The list is never cycled: past its end a member takes the quiet axis colour.
          colour:
            roles[
              CATEGORICAL[
                answer.breakdown?.members.indexOf(series.name) ?? -1
              ] ?? "chart-axis"
            ],
          type: "solid" as const,
        }))
      : [
          {
            label: "This period",
            series: current,
            colour: roles.current,
            type: "solid" as const,
          },
          ...(answer.compare === "none" || comparison === undefined
            ? []
            : [
                {
                  label: COMPARISON_LABEL[answer.compare],
                  series: comparison,
                  colour: roles.previous,
                  type: "dashed" as const,
                },
              ]),
        ];
  // Labels at the lines' ends only while they stay apart; else the legend tells them apart.
  const endLabels =
    opts.breakdownLines && lines.length <= 4 && opts.width >= 600;
  const right = endLabels
    ? Math.min(140, Math.max(80, Math.round(opts.width / 5)))
    : 24;
  return {
    animation: false,
    backgroundColor: "transparent",
    textStyle: { color: roles["chart-text"], fontFamily: "Inter, sans-serif" },
    legend: {
      type: "scroll",
      top: 0,
      left: 0,
      right: 0,
      height: 24,
      // The line alone, dashed where the series is: a dot on it adds nothing.
      itemStyle: { opacity: 0 },
      pageIconColor: roles["chart-text"],
      pageIconInactiveColor: roles["chart-axis"],
      pageTextStyle: { color: roles["chart-text"] },
      data: lines.map((line) => line.label),
      textStyle: {
        color: roles["chart-text"],
        width: Math.min(140, opts.width / 3),
        overflow: "truncate",
      },
    },
    grid: {
      top: 40,
      bottom: 32,
      left: 64,
      right,
    },
    tooltip: {
      renderMode: opts.tooltipMode,
      trigger: "axis",
      axisPointer: {
        type: "cross",
        label: {
          formatter: ({ value, axisDimension }) =>
            axisDimension === "y"
              ? formatValue(String(value), answer.format ?? null, opts.brand)
              : shortDate(String(value), answer.grain),
          backgroundColor: roles["surface-raised"],
          color: roles.ink,
          borderColor: roles.border,
          borderWidth: 1,
        },
      },
      ...tooltipColours(opts.tooltip ?? raisedTooltip(roles)),
      formatter: (items) => {
        const shown = [items].flat();
        const index = shown[0]?.dataIndex ?? 0;
        const point = current.points[index];
        const value = (item: (typeof shown)[number] | undefined) =>
          typeof item?.value === "number" ? item.value : null;
        const [first, second] = shown.map(value);
        const change = opts.breakdownLines
          ? null
          : relativeChange(first ?? null, second ?? null);
        return [
          `${point === undefined ? "" : fullDate(point.start, answer.grain)}${point?.partial !== true ? "" : point.start.slice(0, 10) < answer.from && index < current.points.length - 1 ? ` ${heldDays(point.start, answer.grain, { start: answer.from, end: answer.to })}` : " (so far)"}`,
          ...shown.map(
            (item) =>
              `${opts.tooltipMode === "richText" ? (item.seriesName ?? "") : escaped(item.seriesName ?? "")}: ${formatValue(lines[item.seriesIndex ?? -1]?.series.points[item.dataIndex]?.value ?? value(item), answer.format ?? null, opts.brand)}`,
          ),
          ...(change === null
            ? []
            : [`Change: ${changeText(change, opts.brand)}`]),
        ].join(opts.tooltipMode === "richText" ? "\n" : "<br/>");
      },
    },
    xAxis: {
      type: "category",
      data: current.points.map((point) => point.start),
      axisLine: { lineStyle: { color: roles["chart-axis"] } },
      axisTick: { lineStyle: { color: roles["chart-axis"] } },
      axisLabel: {
        color: roles["chart-text"],
        hideOverlap: true,
        formatter: (start: string) => shortDate(start, answer.grain),
      },
    },
    yAxis: {
      type: "value",
      splitNumber: Math.max(2, Math.floor(opts.height / 96)),
      axisLabel: {
        color: roles["chart-text"],
        formatter: (value: string | number) =>
          formatValue(value, answer.format ?? null, {
            ...opts.brand,
            minimumFractionDigits: 0,
            maximumFractionDigits: 12,
          }),
      },
      splitLine: { lineStyle: { color: roles["chart-grid"] } },
    },
    series: lines.map(({ label, series, colour, type }) => ({
      type: "line",
      name: label,
      data: series.points.map((point) =>
        point.value === null ? null : Number(point.value),
      ),
      symbol: "circle",
      showSymbol: lines.length <= 2 && series.points.length <= 31,
      lineStyle: { color: colour, type, width: lines.length > 2 ? 1.5 : 2 },
      itemStyle: { color: colour },
      endLabel: {
        show: endLabels && series.points.at(-1)?.value != null,
        formatter: "{a}",
        color: roles["chart-text"],
        width: right - 12,
        overflow: "truncate",
      },
      labelLayout: { moveOverlap: "shiftY", hideOverlap: true },
    })),
  };
}
