import {
  formatValue,
  isDecimal,
  percentFormat,
  relativeChange,
  sentence,
  type NumberBrand,
} from "@metrics-book/charts";
import {
  filtersFor,
  guideRanges,
  metricKey,
  pageFilters,
  plansWait,
  rangeFilter,
  tableSplitsOf,
  type DataDays,
  type PageFilters,
  type PeriodFilters,
  type Range,
  type ShellFilter,
  type TrendGrain,
} from "@metrics-book/charts/page-filters";

// The AQL each page block sends for its data, shared by the browser, which
// sends it per block today, and the api's page read, which plans it
// (docs/specs/2026-12-02-page-query-planner.md). One text in both places is
// what lets a test prove the planned page gives every block the same number.

/**
 * The body of a page's read, as one text: the browser sends it, and the api
 * builds the same text for the read the HTML of a page lets the browser start
 * at once (apps/api/src/spa/page-inline.ts). The browser's early read is taken
 * only when its body is this text byte for byte, so both build it here.
 */
export function pageReadRequest({
  viewer,
  interactive,
  filters,
  parameter,
  blocks,
}: {
  /** Who reads: `person:<id>`, `anonymous`, `preview:<id>`, or null before it is known. */
  viewer: string | null;
  /** The open page itself, not a renderer or a preview drawing it. */
  interactive: boolean;
  filters: Readonly<Record<string, unknown>>;
  parameter: string | null;
  /** Only these blocks, by place, as a block in a person's space reads. */
  blocks?: readonly string[];
}): string {
  const person = viewer?.startsWith("person:") === true;
  return JSON.stringify({
    ...(interactive &&
      (viewer === "anonymous" || person) && { inline_complete: true }),
    ...(interactive && person && { defer_kpi_comparison_series: true }),
    ...(Object.keys(filters).length > 0 && { filters: { ...filters } }),
    ...(parameter !== null && { parameter }),
    ...(blocks !== undefined && { blocks: [...blocks] }),
  });
}

/**
 * The body of a query a screen sends on its own, beside a page's read. The
 * api keeps an answer by its dataset, text, limit and input, so whoever asks
 * ahead of a reader builds it here too.
 */
export const screenQuery = (
  dataset: string,
  aql: string,
  input?: PageFilters["input"],
) => ({ dataset, aql, limit: 1000, page_size: 1000, input });

/** The metric a page shows beside its name in the rail. */
export type RailBadge = { metric: string; dataset: string };

/** The badges a reader's rail draws, each once, top first. */
export function railBadges(shell: {
  groups: readonly {
    pages: readonly { badge: RailBadge | null }[];
  }[];
}): RailBadge[] {
  const badges = new Map<string, RailBadge>();
  for (const { pages } of shell.groups)
    for (const { badge } of pages)
      if (badge !== null)
        badges.set(JSON.stringify([badge.dataset, badge.metric]), badge);
  return [...badges.values()];
}

/** A badge's query: its metric over the filters' range, on its date field. */
export const badgeRequest = (
  badge: RailBadge,
  date: string,
  filters: Pick<PageFilters, "range" | "input">,
) =>
  screenQuery(
    badge.dataset,
    scalarAql(badge.metric, date, filters.range),
    filters.input,
  );

/**
 * Every query the rail sends beside a page opened with no filter set: each
 * badge over the project's default filters, which are the same on any page. A
 * badge whose metric has no date field asks nothing.
 */
export function railRequests(
  shell: Parameters<typeof railBadges>[0] & {
    filters: readonly ShellFilter[];
  },
  dateOf: (badge: RailBadge) => string | null,
  context: DataDays & { weekStarts: string },
) {
  const filters = pageFilters(shell.filters, {}, context);
  return railBadges(shell).flatMap((badge) => {
    const date = dateOf(badge);
    return date === null ? [] : [badgeRequest(badge, date, filters)];
  });
}

/** The home draws a value on at most this many key numbers. */
export const KEY_NUMBERS_MAX = 8;

/**
 * The home's key numbers: the metrics the project names for it, in its order,
 * else its north stars in catalog order, and only metrics the reader's
 * catalog lists. A named metric it does not list is skipped, and so is one the
 * API says the reader may not see (`hidden`), before the first eight are taken.
 */
export function keyNumbers<
  T extends { dataset: string; name: string; tier: string | null },
>(
  visible: readonly T[],
  named: readonly { dataset: string; metric: string }[] | undefined,
  hidden: readonly { dataset: string; metric: string }[] = [],
): T[] {
  const listed = new Map(
    visible.map((metric) => [`${metric.dataset}.${metric.name}`, metric]),
  );
  for (const each of hidden) listed.delete(`${each.dataset}.${each.metric}`);
  const leads =
    named === undefined
      ? [...listed.values()].filter((metric) => metric.tier === "north_star")
      : named.flatMap((each) => {
          const metric = listed.get(`${each.dataset}.${each.metric}`);
          return metric === undefined ? [] : [metric];
        });
  return leads.slice(0, KEY_NUMBERS_MAX);
}

/**
 * How a home tile reads its metric's values: the metric's own period, grain
 * and breakdown, which the api fills in, against last year.
 */
export const HOME_TILE_VIEW = { compare: "last_year" } as const;

export type Grain = TrendGrain;

// What a terminal acts on when a shown query is pasted: every C0 control but
// tab, newline and carriage return, which are written as escapes, then DEL and
// C1 (ESC [201~ ends a bracketed paste, Ctrl-C interrupts). Then the two line
// ends anfra lets no string run over, and writes unescaped where they are
// escaped: one would end the literal at a quote inside it.
const CONTROL =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]/u;
// AML's string escapes (semantic_rules/aml.py ESCAPES), written in one pass.
const ESCAPED: Record<string, string> = {
  "\\": "\\\\",
  "'": "\\'",
  $: "\\$",
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
};

/** A text's characters as an AQL literal writes them, between its quotes. */
export const aqlEscaped = (value: string): string =>
  value.replace(
    /[\\'$\n\r\t]/gu,
    (character) => ESCAPED[character] ?? character,
  );

/**
 * A value as an AQL literal: text in single quotes with AML's escapes, so it
 * reads back as exactly the value. Text holding any other control character
 * cannot be shown safely, and is null.
 */
export function aqlLiteral(value: string | number | boolean): string | null {
  if (typeof value !== "string") return String(value);
  if (CONTROL.test(value)) return null;
  return `'${aqlEscaped(value)}'`;
}

/** One field a figure is limited by, and the values it keeps, as mb build resolved them. */
export type FigureFilter = {
  /** The dimension, `model.field`. */
  field: string;
  /** The dimension's name as a reader knows it. */
  label: string;
  values: (string | number | boolean)[];
};

/** A page figure: a governed metric, whole or limited by `where`. */
export type Figure = { metric: string; where?: readonly FigureFilter[] };

const FIGURE_FIELD = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/u;

/**
 * The figure an entry of a block's `metrics` or `columns` names. Null when it
 * names none, and when its `where` is not one the build writes: a figure whose
 * filter cannot be read is left out, never shown as the whole metric.
 */
export function figureOf(
  value: unknown,
): { metric: string; where?: FigureFilter[]; label?: string } | null {
  const { metric, where, label } = inputsOf(value);
  if (typeof metric !== "string") return null;
  const named = typeof label === "string" ? { label } : {};
  if (where === undefined) return { metric, ...named };
  if (!Array.isArray(where) || where.length === 0) return null;
  const filters: FigureFilter[] = [];
  for (const each of where as unknown[]) {
    const { field, label, values } = inputsOf(each);
    const kept = (Array.isArray(values) ? (values as unknown[]) : []).filter(
      (entry): entry is string | number | boolean =>
        (typeof entry === "string" && aqlLiteral(entry) !== null) ||
        typeof entry === "boolean" ||
        (typeof entry === "number" && Number.isFinite(entry)),
    );
    if (
      typeof field !== "string" ||
      !FIGURE_FIELD.test(field) ||
      typeof label !== "string" ||
      kept.length === 0 ||
      kept.length !== (values as unknown[]).length
    )
      return null;
    filters.push({ field, label, values: kept });
  }
  return { metric, where: filters, ...named };
}

/**
 * A figure as an AQL measure, and its identity: the bare metric name when it
 * is whole, and `metric | where(field == 'value')` when it is limited. Two
 * figures share this text only when they are the same number, so rows, parts
 * and cells are keyed by it. Put it in parentheses inside a larger expression
 * that is not one more pipe.
 */
export function figureAql({ metric, where }: Figure): string {
  if (where === undefined) return metric;
  const clauses = where.map(({ field, values }) => {
    const literals = values.map((value) => {
      const literal = aqlLiteral(value);
      if (literal === null)
        throw new Error("A figure's filter holds a control character.");
      return literal;
    });
    return literals.length === 1
      ? `${field} == ${literals[0] ?? ""}`
      : `${field} in [${literals.join(", ")}]`;
  });
  if (clauses.length === 0)
    throw new Error("A figure's filter names no field.");
  return `${metric} | where(${clauses.join(", ")})`;
}

const FIGURE_WHERE = " | where(";

/** The governed metric a figure's text (`figureAql`) reads: what its title, format, date, permission and warnings belong to. */
export const figureMetric = (figure: string): string =>
  figure.split(FIGURE_WHERE, 1)[0] ?? figure;

/**
 * A figure's filter in words, such as "filtered to Referral: Yes", or null for
 * a whole metric. `nameOf` writes a text or true/false value as its reader sees it.
 */
export function figureFilter(
  { where }: Pick<Figure, "where">,
  nameOf: (value: string, field: string) => string = (value) => value,
): string | null {
  if (where === undefined) return null;
  const listed = (
    field: string,
    values: readonly (string | number | boolean)[],
  ) => {
    const words = values.map((value) =>
      typeof value === "number" ? String(value) : nameOf(String(value), field),
    );
    return words.length === 1
      ? (words[0] ?? "")
      : `${words.slice(0, -1).join(", ")} or ${words.at(-1) ?? ""}`;
  };
  return `filtered to ${where
    .map(({ field, label, values }) => `${label}: ${listed(field, values)}`)
    .join(" and ")}`;
}

/** One metric over one range: the scalar a tile, notice or guide figure reads. */
export const scalarAql = (metric: string, date: string, range: Range) =>
  `explore { measures { value: ${metric} } filters { ${rangeFilter(date, range)} } }`;

/** One metric's points over a range, one per grain step: a sparkline or a trend line. */
export const seriesAql = (
  metric: string,
  date: string,
  range: Range,
  grain: Grain,
) =>
  `explore { dimensions { bucket: ${date} | ${grain}() } measures { value: ${metric} } filters { ${rangeFilter(date, range)} } sorts { bucket asc } }`;

/** Several metrics of one dataset over one range, `value_0` onwards in request order: a tile group. */
export const scalarsAql = (
  metrics: readonly string[],
  date: string,
  range: Range,
) =>
  `explore { measures { ${metrics.map((metric, index) => `value_${String(index)}: ${metric}`).join(", ")} } filters { ${rangeFilter(date, range)} } }`;

/** Whether a statement label names a declared entity dimension, `model.field`. */
export const statementLabel = (label: unknown): label is string =>
  typeof label === "string" &&
  /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/u.test(label);

/** The facts a statement names: entity dimensions, `model.field`, at most four. */
export const statementFacts = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter(statementLabel).slice(0, 4) : [];

/**
 * A statement's label: the display dimension of the page's entity, and the
 * entity's facts printed under it as `fact_0` onwards, at most two rows.
 */
export const statementQuery = (label: string, facts?: unknown) => ({
  aql: `explore { dimensions { entity_name: ${label}${statementFacts(facts)
    .map((fact, index) => `, fact_${String(index)}: ${fact}`)
    .join("")} } }`,
  limit: 2,
  page_size: 2,
});

/**
 * Whether an entity page is open at its own path, `products/[product]`, with
 * no entity chosen. It then offers its entities and reads nothing else.
 */
export const noEntity = (
  parameter: { name: string; value: string } | null,
): boolean => parameter !== null && parameter.value === `[${parameter.name}]`;

/**
 * The entities an entity page opens for: each key, named by its display label
 * when it has one. It states no sort: the api refuses one on a masked field,
 * and the picker sorts by name itself.
 */
export const entitiesAql = (dimension: string, label: string | null) =>
  `explore { dimensions { entity_key: ${dimension}${label === null ? "" : `, entity_name: ${label}`} } }`;

/**
 * The ranges a guide figure reads: the page's own on a page with a filter bar
 * (`filtered`), else the guide period, 90 days against the same days a year
 * before.
 */
export function figureRanges(
  page: PageFilters,
  filtered: boolean,
  days: DataDays,
  ref: { dataset: string; metric: string },
): { range: Range; comparison: Range | null; whole?: Range | undefined } {
  const metrics = [metricKey(ref)];
  if (!filtered) return guideRanges(days, metrics);
  const { range, comparison, whole } = filtersFor(page, metrics);
  return { range, comparison, whole };
}

/** A period of a metric's part in a page read. */
export type PartPeriod =
  | "current"
  | "comparison"
  /** The complete days of the current period, which a change sets against the comparison (`PageFilters.whole`). */
  | "whole"
  | "spark"
  | "previous_spark";

/**
 * The names a page read gives a block's parts. The planner names its asks
 * with these and the browser asks for its parts with them, so the two sides
 * cannot drift apart. A metric's part is its prefix and a period:
 * `tile:0:current`, `figure:shop.orders:comparison`.
 */
export const partNames = {
  tile: (index: number) => `tile:${String(index)}`,
  trend: (index: number) => `trend:${String(index)}`,
  figure: (ref: { dataset: string; metric: string }) =>
    `figure:${ref.dataset}.${ref.metric}`,
  notice: "notice",
  table: "table",
  /** A table's metric columns from a dataset other than its main one. */
  tableColumns: (dataset: string) => `table:${dataset}`,
  /** A table's Total row for the metrics one dataset answers. */
  tableTotal: (dataset: string) => `table_total:${dataset}`,
  /**
   * A table's Total of its shown rows for one dataset's metrics. It needs the
   * rows' keys, so the browser sends it once they are read and the page read
   * never plans it.
   */
  tableRowsTotal: (dataset: string) => `table_rows_total:${dataset}`,
  /** The comparison period's values of one dataset's columns that show a change. */
  tableCompared: (dataset: string) => `table_comparison:${dataset}`,
  /** The comparison period's Total of them. */
  tableTotalCompared: (dataset: string) => `table_total_comparison:${dataset}`,
  /** The same columns over the period's complete days (`PageFilters.whole`). */
  tableWhole: (dataset: string) => `table_whole:${dataset}`,
  /** The Total of those. */
  tableTotalWhole: (dataset: string) => `table_total_whole:${dataset}`,
  statement: "statement",
  /** The dimensions an entity page's header shows of the open entity. */
  entity: "entity",
  /** The picture an entity page's header shows of the open entity. */
  entityImage: "image",
  /** A map block's metric at `index` in its list: `map:0:current`, `map:0:comparison`. */
  map: (index: number) => `map:${String(index)}`,
  /** A map block's heat layer (`heat`), read over the page's period alone: `map_heat:current`. */
  mapHeat: "map_heat",
  /** One part of a pivot's metric, by the metric's place in the pivot's list. */
  pivot: (index: number, part: PivotPart) => `pivot:${String(index)}:${part}`,
  /**
   * A guide block's own refusal, when the catalog refuses the list its
   * figures come from: every figure of that block fails with it.
   */
  figures: "figures",
  /** One period of a metric's part. */
  period: (prefix: string, period: PartPeriod) => `${prefix}:${period}`,
} as const;

/**
 * Whether a part reads the complete days of a period that is still running
 * (`PageFilters.whole`). They depend on the period a reader picks, so they do
 * not count towards the queries a page may need.
 */
export const readsCompleteDays = (part: string) =>
  /^(?:(?:tile|figure|profit_and_loss|map):.+:whole$|waterfall:whole:|table_whole:|table_total_whole:)/u.test(
    part,
  );

/** The page read's name for an entity page's header, beside the blocks' `<section>.<block>`. */
export const HEADER_BLOCK = "header";

/** One fact of an entity page's header: a dimension of the entity, or a metric read for it. */
export type HeaderFact =
  | { dimension: string; label?: string }
  | {
      metric: string;
      dataset: string;
      label?: string;
      follows_period?: boolean;
    };

/** An entity page's `header`: one dimension drawn as a chip, and the facts beside it. */
export type PageHeader = {
  /** The dataset that holds every dimension below; `mb build` names it. */
  dataset: string;
  status?: string;
  /** A dimension that holds a small picture of the entity as a `data:` text. */
  image?: string;
  facts: HeaderFact[];
  /**
   * The fields the page's tiles name in `applies_when`, read in the same query
   * and drawn nowhere. The api lists those this reader may have.
   */
  applies?: string[];
};

/** What a tile applies to: one field of the page's entity and the values it keeps. */
export type AppliesWhen = {
  field: string;
  values: (string | number | boolean)[];
};

/** A tile's `applies_when`, as mb build wrote it; undefined on any other tile. */
export const appliesWhen = (tile: unknown): AppliesWhen | undefined => {
  if (!isRecord(tile) || !isRecord(tile.applies_when)) return undefined;
  const { field, values } = tile.applies_when;
  return typeof field === "string" && Array.isArray(values)
    ? { field, values: values as AppliesWhen["values"] }
    : undefined;
};

/**
 * Whether the entity's own field says that a tile does not apply to it: it
 * holds a value, and none that the tile lists. Undefined where the field does
 * not say, such as an empty one, so the tile stays. A field with a mask, with
 * more than one value or that could not be read is the caller's to keep out.
 */
export function fieldRulesOut(
  { values }: AppliesWhen,
  held: unknown,
): boolean | undefined {
  const [first] = values;
  if (typeof first === "boolean") {
    const said = String(held).toLowerCase();
    return said === "true" || said === "false"
      ? !values.includes(said === "true")
      : undefined;
  }
  if (typeof first === "number") {
    const said =
      typeof held === "number"
        ? held
        : typeof held === "string" && held.trim() !== ""
          ? Number(held)
          : Number.NaN;
    return Number.isFinite(said) ? !values.includes(said) : undefined;
  }
  return typeof held === "string" && held !== ""
    ? !values.includes(held)
    : undefined;
}

/** The one line that names the tiles left out of a block. */
export const appliesNotText = (labels: readonly string[]) =>
  `Doesn't apply here: ${labels.join(", ")}`;

/**
 * What an entity page reads for its top: its header, else only the open
 * entity's name, where a label names the entities. Undefined on any other page,
 * and on a guide, which opens with its own title and words.
 */
export const headerOf = (page: {
  kind?: string;
  header?: PageHeader;
  parameter?: { choices?: { dataset: string; label: string | null } } | null;
}): PageHeader | undefined => {
  if (page.parameter == null || page.kind === "guide") return undefined;
  const { choices } = page.parameter;
  return (
    page.header ??
    (choices === undefined || choices.label === null
      ? undefined
      : { dataset: choices.dataset, facts: [] })
  );
};

/** The dimensions a header reads, each once: its status, its facts', then what the tiles apply to. */
export const headerDimensions = (header: PageHeader): string[] => [
  ...new Set([
    ...(header.status === undefined ? [] : [header.status]),
    ...header.facts.flatMap((fact) =>
      "dimension" in fact ? [fact.dimension] : [],
    ),
    ...(header.applies ?? []),
  ]),
];

/** What names the open entity in the header's own query: the picker's label, where the header's dataset holds it. */
export const headerLabel = (
  header: PageHeader,
  parameter: { choices?: { dataset: string; label: string | null } },
): string | null =>
  parameter.choices?.dataset === header.dataset
    ? parameter.choices.label
    : null;

/**
 * The header's dimensions of the open entity, `value_0` onwards in the order of
 * `headerDimensions`, with its name. It states no period: a fact of the entity
 * is true on a day it sold nothing. More than one row says that some field has
 * more than one value for it, and enough of them are read to see which. Its
 * picture is asked for with this too, alone: it weighs more than the facts,
 * which must not wait for it.
 */
export const headerQuery = (
  key: string,
  label: string | null,
  dimensions: readonly string[],
) => ({
  aql: `explore { dimensions { entity_key: ${key}${label === null ? "" : `, entity_name: ${label}`}${dimensions
    .map((dimension, index) => `, value_${String(index)}: ${dimension}`)
    .join("")} } }`,
  limit: 100,
  page_size: 100,
});

/** A block a project's script draws (`draw:`) instead of the built-in drawing. */
export const drawnByScript = (inputs: Readonly<Record<string, unknown>>) =>
  inputs.draw !== undefined;

/**
 * Whether the page read answers a trend's metric at `index`. The trend shows
 * its first metric when the page opens, and its chosen metric lives only in
 * the browser, so the read plans that tab alone; any other tab reads on its
 * own once opened. A script gets every metric's series, so a drawn trend has
 * every tab planned.
 */
export const trendTabPlanned = (
  inputs: Readonly<Record<string, unknown>>,
  index: number,
) => index === 0 || drawnByScript(inputs);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const inputsOf = (value: unknown): Record<string, unknown> =>
  isRecord(value) ? value : {};

/** The categories a tile's breakdown draws, each in a colour of its own; the rest are one line. */
export const BREAKDOWN_SHOWN = 8;

/** What a tile unfolds into: a `model.field` dimension, and the order its categories keep. */
export type Breakdown = { by: string; order: string[] };

/**
 * What the tile at `index` unfolds into, as mb build resolved it from the
 * breakdowns metric_values.yml gives its metric. Null when the page asks for
 * none, or a script draws the block.
 */
export function tileBreakdown(
  inputs: Readonly<Record<string, unknown>>,
  index: number,
): Breakdown | null {
  if (drawnByScript(inputs)) return null;
  const metrics: unknown[] = Array.isArray(inputs.metrics)
    ? inputs.metrics
    : [];
  const { by, order } = inputsOf(inputsOf(metrics[index]).breakdown);
  if (typeof by !== "string" || !/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/u.test(by))
    return null;
  const values: unknown[] = Array.isArray(order) ? order : [];
  return {
    by,
    order: values.filter((each): each is string => typeof each === "string"),
  };
}

/** Whether a block's tiles unfold: a kpi_tiles block with a breakdown on any of its metrics. */
export const tilesBreakDown = (inputs: Readonly<Record<string, unknown>>) =>
  Array.isArray(inputs.metrics) &&
  inputs.metrics.some((_, index) => tileBreakdown(inputs, index) !== null);

/**
 * Whether a kpi_tiles block reads without the page's period (`period: false`):
 * its figures and breakdowns cover every date, with no comparison and no
 * sparkline, so a snapshot metric reads its latest loaded day.
 */
export const tilesUndated = (inputs: Readonly<Record<string, unknown>>) =>
  inputs.period === false;

/** One metric over every date: a tile of a block with `period: false`. */
export const undatedScalarAql = (metric: string) =>
  `explore { measures { value: ${metric} } }`;

/**
 * Tiles one query breaks down: the same dataset, date field and dimension, all
 * whole or all limited. No date on a block that reads without the period.
 */
export type BreakdownGroup = {
  dataset: string;
  date: string | null;
  by: string;
  tiles: ({ index: number } & Figure)[];
  /** The days its tiles hold, where the caller says them. */
  range?: Range;
};

/**
 * A block's tiles as the queries their breakdowns take, in tile order. The
 * page read plans none of them: a breakdown opens closed, and reads only once
 * the reader unfolds it, as a trend's other tabs do. A metric without a values
 * date has no value to break down. Limited tiles have a query of their own: the
 * api checks no query that holds a `where`, so the whole tiles keep theirs
 * checked (`breakdownUnsplit`). With the block's `filters`, so have tiles that
 * hold other days than the rest, being set against a plan.
 */
export function breakdownGroups(
  inputs: Readonly<Record<string, unknown>>,
  dateOf: (ref: { dataset: string; metric: string }) => string | null,
  filters?: PeriodFilters,
): BreakdownGroup[] {
  const metrics: unknown[] = Array.isArray(inputs.metrics)
    ? inputs.metrics
    : [];
  const groups = new Map<string, BreakdownGroup>();
  for (const [index, value] of metrics.entries()) {
    const { dataset } = inputsOf(value);
    const figure = figureOf(value);
    const breakdown = tileBreakdown(inputs, index);
    if (breakdown === null || typeof dataset !== "string" || figure === null)
      continue;
    const { metric, where } = figure;
    // A block without the period reads every date, so its date does not matter.
    const date = tilesUndated(inputs) ? null : dateOf({ dataset, metric });
    if (date === null && !tilesUndated(inputs)) continue;
    const range =
      filters && filtersFor(filters, [metricKey({ dataset, metric })]).range;
    const key = JSON.stringify([
      dataset,
      date,
      breakdown.by,
      where !== undefined,
      range,
    ]);
    const group = groups.get(key) ?? {
      dataset,
      date,
      by: breakdown.by,
      tiles: [],
      ...(range && { range }),
    };
    group.tiles.push({ index, metric, ...(where && { where }) });
    groups.set(key, group);
  }
  return [...groups.values()];
}

/** One group's query: a row per category (`category`), and each tile's metric as `value_<tile index>`. */
export const breakdownAql = (group: BreakdownGroup, range: Range) =>
  `explore { dimensions { category: ${group.by} } measures { ${group.tiles
    .map((tile) => `value_${String(tile.index)}: ${figureAql(tile)}`)
    .join(", ")} }${
    group.date === null ? "" : ` filters { ${rangeFilter(group.date, range)} }`
  } sorts { category asc } }`;

/** A breakdown's category as its row reads it. An empty text and a missing value are two rows of the query, so they keep two names. */
export const breakdownLabel = (value: unknown) =>
  value === "" ? "Blank" : pivotLabel(value);

/**
 * Whether the dimension does not split the metric, so every category would
 * repeat its total: the query service says so, or it could not check yet and
 * the answer holds one number throughout. The api never checks a limited
 * metric, whose categories may well hold the same number: `mb check` proved the
 * breakdown splits it.
 */
export function breakdownUnsplit(
  warnings: readonly { code: string; metric?: string; field?: string }[],
  { metric, where }: Figure,
): boolean {
  const names = (value: string | undefined) =>
    value?.split(".").at(-1) === metric;
  const unchecked =
    where === undefined &&
    warnings.some(
      ({ code }) =>
        code === "warnings_incomplete" || code === "warnings_not_checked",
    );
  return warnings.some(
    (warning) =>
      (warning.code === "breakdown_not_applied" && names(warning.metric)) ||
      (unchecked && warning.code === "repeated_total" && names(warning.field)),
  );
}

/**
 * A breakdown's categories in the one order every tile of a block keeps, so a
 * category has one place and one colour: the declared ones first, then the
 * rest A to Z, and a missing value last. Past `BREAKDOWN_SHOWN` the rest go
 * by `size`, largest first, so what is left out is the smallest.
 */
export function breakdownCategories(
  found: readonly string[],
  order: readonly string[],
  size: (category: string) => number,
): string[] {
  const missing = pivotLabel(null);
  return [
    ...found
      .filter((each) => each !== missing)
      .sort(
        byValueOrder(order, (a, b) =>
          found.length > BREAKDOWN_SHOWN
            ? size(b) - size(a) || a.localeCompare(b)
            : a.localeCompare(b),
        ),
      ),
    ...(found.includes(missing) ? [missing] : []),
  ];
}

/**
 * Each shown category's colour, by its place in the palette. A declared value
 * has the colour of its place in the order, so it keeps it while others come
 * and go; the rest take the colours no declared value has, then those of
 * declared values that are not shown. Past `BREAKDOWN_SHOWN` there is none.
 */
export function breakdownColours(
  categories: readonly string[],
  order: readonly string[],
): Map<string, number> {
  const shown = categories.slice(0, BREAKDOWN_SHOWN);
  const own = new Map(
    shown.flatMap((each): [string, number][] => {
      const place = order.indexOf(each);
      return place >= 0 && place < BREAKDOWN_SHOWN ? [[each, place]] : [];
    }),
  );
  const taken = new Set(own.values());
  const free = Array.from({ length: BREAKDOWN_SHOWN }, (_, place) => place)
    .filter((place) => !taken.has(place))
    .sort(
      (a, b) => Number(a < order.length) - Number(b < order.length) || a - b,
    );
  for (const each of shown) if (!own.has(each)) own.set(each, free.shift()!);
  return own;
}

/**
 * How a metric's parts are drawn. `stack`: parts of one whole, when the metric
 * adds up over categories. `meter`: a share or a rate on a scale to 100%.
 * `dot`: an amount per something, a ratio, an average, which adds to nothing.
 */
export type BreakdownForm = "stack" | "meter" | "dot";

/** The value of a metric's tag in one family: `rate` of `unit:rate`. */
const tagOf = (tags: readonly string[], family: string) =>
  tags
    .find((each) => each.startsWith(`${family}:`))
    ?.slice(family.length + 1) ?? "";

/**
 * Whether a metric counts or adds up something (docs/standards/naming.md,
 * `unit:` and `rollup:`), so a group with no rows has none of it. A rate or an
 * average of no rows is not zero: it has no value.
 */
export const countsUp = (tags: readonly string[]) =>
  ["count", "quantity", "money"].includes(tagOf(tags, "unit")) &&
  ["sum", "last", "first", "distinct"].includes(tagOf(tags, "rollup"));

/**
 * Whether a metric counts things over a period. An amount may be unknown and a
 * snapshot may not have been taken, but a count with nothing to count is none.
 */
export const countsThings = (tags: readonly string[]) =>
  tagOf(tags, "unit") === "count" &&
  ["sum", "distinct"].includes(tagOf(tags, "rollup"));

/**
 * What a metric's number is, from its tags alone, so a drawing never works it
 * out from a name: its `unit`, its `rollup` and its direction (`higher_is_better`,
 * `lower_is_better`, or neither), and `adds_up`: whether the figures of
 * separate groups add up to the figure of the whole (a count, quantity or
 * amount that rolls up as a sum or a balance). A rate, share, average, median
 * or amount per something does not: compare it across groups of any size, and
 * never add it. A distinct count's groups overlap, so it does not add up
 * either. This is the one place that decides it.
 */
export function numberKind(tags: readonly string[]) {
  const unit = tagOf(tags, "unit");
  const rollup = tagOf(tags, "rollup");
  const direction = tagOf(tags, "direction");
  return {
    unit: unit || null,
    rollup: rollup || null,
    direction: direction || null,
    adds_up:
      ["count", "quantity", "money"].includes(unit) &&
      ["sum", "last", "first"].includes(rollup),
  };
}

/**
 * The form a metric's tags ask for (docs/standards/naming.md, `unit:` and
 * `rollup:`): a rate is a meter, unless no part reaches 20%, where the bars
 * would all read as empty, and a count, quantity or amount that rolls up
 * as a sum or a snapshot is a stack, as long as no part is below zero and the
 * parts make up the tile's own value. A distinct count's parts overlap, so
 * they do not, and neither does a filtered category.
 */
export function breakdownForm(
  tags: readonly string[],
  parts: readonly (number | null)[],
  total: number | null,
): BreakdownForm {
  const values = parts.filter((part): part is number => part !== null);
  if (tagOf(tags, "unit") === "rate")
    return values.every((part) => part >= 0) && Math.max(...values) >= 0.2
      ? "meter"
      : "dot";
  const sum = values.reduce((all, part) => all + part, 0);
  return countsUp(tags) &&
    values.every((part) => part >= 0) &&
    sum > 0 &&
    total !== null &&
    Math.abs(sum - total) <= Math.abs(total) * 0.0005
    ? "stack"
    : "dot";
}

/**
 * What a column is to the script that draws its table, as the page file says
 * (`role`): the row's governed metric name, its own value, the two ends of the
 * range it is compared with, the limits its metric calls healthy, who it is
 * compared with and how many are in that group. `mb check` holds one column to
 * each role and the ends in pairs.
 */
export const COLUMN_ROLES = [
  "metric",
  "own",
  "low",
  "high",
  "healthy_low",
  "healthy_high",
  "group",
  "count",
  "small",
  "small_reason",
] as const;
export type ColumnRole = (typeof COLUMN_ROLES)[number];

/** A column's declared role: one the contract names, else none. */
const roleOf = (value: unknown): { role?: ColumnRole } =>
  COLUMN_ROLES.find((role) => role === value) === undefined
    ? {}
    : { role: value as ColumnRole };

export type TableColumn = {
  /** What the column's cells are keyed by: a metric column's `figureAql`, a dimension's name. */
  name: string;
  kind: "dimension" | "metric" | "record" | "change";
  bar: boolean;
  dataset?: string;
  type?: string;
  show?: unknown;
  /** The column's heading when the page names one: display text, 1 to 60 characters. */
  label?: string;
  /** What the column is to the script that draws the table, when the page says. */
  role?: ColumnRole;
  /** The entity page a dimension column's value opens, and the field that holds that page's key. */
  opens?: { link: string; key: string };
  /** The field a dimension column's `key` names, read with it whether or not this reader may open the page. */
  key?: string;
  /** What a metric column is limited by, when it is not the whole metric. */
  where?: FigureFilter[];
  /** A printed table leaves the column out when every row is zero (or has no value). */
  hideWhenAllZero?: boolean;
  /** What a `change` column measures: the metric column it stands beside, and how it is said. */
  change?: {
    of: TableColumn;
    as: "percent" | "number";
    /** A group whose comparison value is below this shows no percent. */
    min?: number;
  };
};

/** The name of the column that shows a metric column's change on the comparison period. */
const changeName = (metric: string) => `change:${metric}`;

/** A table column's dimension in full: a bare name is a field of the rows' model. */
export const qualifiedField = (rows: unknown, name: string): string =>
  name.includes(".") || typeof rows !== "string" || !rows.includes(".")
    ? name
    : `${rows.slice(0, rows.lastIndexOf("."))}.${name}`;

/** A column's declared heading; `mb check` refuses an empty or long one, so a page that got past it reads the text as written. */
const headingOf = (value: unknown): { label?: string } =>
  typeof value === "string" &&
  value.trim() !== "" &&
  Array.from(value).length <= 60
    ? { label: value }
    : {};

/**
 * A table block's columns: its rows dimension first, then each declared
 * column, a metric's change right after it. A change needs a comparison, so a
 * page that compares nothing leaves those out (`comparing` false).
 */
export const columnsOf = (
  inputs: Readonly<Record<string, unknown>>,
  comparing = true,
): TableColumn[] =>
  declaredColumns(inputs).filter(({ kind }) => comparing || kind !== "change");
const declaredColumns = (
  inputs: Readonly<Record<string, unknown>>,
): TableColumn[] => {
  const columns: unknown[] = Array.isArray(inputs.columns)
    ? inputs.columns
    : [];
  return [inputs.rows, ...columns].flatMap((value: unknown): TableColumn[] => {
    if (typeof value === "string")
      return [{ name: value, kind: "dimension", bar: false }];
    const column = inputsOf(value);
    if (typeof column.metric === "string") {
      const figure = figureOf(column);
      if (figure === null) return [];
      const shown: TableColumn = {
        name: figureAql(figure),
        kind: "metric",
        bar: column.bar === true,
        dataset:
          typeof column.dataset === "string" ? column.dataset : undefined,
        ...headingOf(column.label),
        ...roleOf(column.role),
        ...(figure.where && { where: figure.where }),
        ...(column.hide_when_all_zero === true
          ? { hideWhenAllZero: true }
          : {}),
      };
      if (column.change !== "percent" && column.change !== "number")
        return [shown];
      return [
        shown,
        {
          name: changeName(shown.name),
          kind: "change",
          bar: false,
          dataset: shown.dataset,
          change: {
            of: shown,
            as: column.change,
            ...(typeof column.change_min === "number" && {
              min: column.change_min,
            }),
          },
        },
      ];
    }
    if (typeof column.dimension === "string")
      return [
        {
          name: column.dimension,
          kind: "dimension",
          bar: false,
          ...headingOf(column.label),
          ...roleOf(column.role),
          ...(typeof column.key === "string" && { key: column.key }),
          ...(typeof column.link === "string" && {
            opens: {
              link: column.link,
              key:
                typeof column.key === "string" ? column.key : column.dimension,
            },
          }),
        },
      ];
    if (typeof column.record === "string")
      return [
        {
          name: `record:${column.record}${column.show === "count" ? "_count" : ""}`,
          kind: "record",
          bar: false,
          type: column.record,
          show: column.show,
        },
      ];
    return [];
  });
};

/**
 * What a table's `sort`, in the page file or the address, calls a column: a
 * limited metric its label, as the reader sees it, a change the same of its
 * metric and `.change`, anything else its name.
 */
export const tableSortName = (column: TableColumn): string =>
  column.change !== undefined
    ? `${tableSortName(column.change.of)}.change`
    : column.where === undefined
      ? column.name
      : (column.label ?? column.name);

/** The column a table's `sort` names, by `tableSortName`. */
export const tableSortColumn = (
  columns: readonly TableColumn[],
  sort: unknown,
): TableColumn | undefined =>
  columns.find((column) => tableSortName(column) === sort);

/** Explore groups field references; a computed segment needs an ad hoc dimension first. */
export function segmentDimension(field: string, alias: string) {
  const parts = field.split(".");
  parts[parts.length - 1] = `page_segment_${alias}`;
  const reference = parts.join(".");
  return {
    reference,
    declaration: `dimension ${reference} = coalesce(${field}, '');`,
  };
}

/** A limited metric's name, field and values as one plain name, short enough that Postgres never cuts it. */
const limitedStem = (figure: string) =>
  figure
    .replace(FIGURE_WHERE, " ")
    .replaceAll(/[a-z][a-z0-9_]*\.([a-z][a-z0-9_]*) (?:==|in) /gu, "$1 ")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "_")
    .slice(0, 56)
    .replace(/_$/u, "");

/**
 * One output name per field, in order: the field's own last name part, so the
 * table's CSV heads its columns with names a person recognises. A name taken
 * earlier, or one that is not a plain identifier, gets a numbered fallback. A
 * limited metric (`figureAql`) says its filter: `visits_coverage_no_terms`. It
 * never takes a name the query reads, so no name means two numbers.
 */
export function readableAliases(names: readonly string[]): string[] {
  const taken = new Set<string>();
  const read = new Set(
    names.map((name) =>
      name.includes(FIGURE_WHERE)
        ? figureMetric(name)
        : (name.split(".").at(-1) ?? "").toLowerCase(),
    ),
  );
  return names.map((name, index) => {
    const limited = name.includes(FIGURE_WHERE);
    const last = limited
      ? limitedStem(name)
      : (name.split(".").at(-1) ?? "").toLowerCase();
    const stem = /^[a-z][a-z0-9_]*$/.test(last)
      ? last
      : `column_${String(index + 1)}`;
    let alias = stem;
    for (let n = 2; taken.has(alias) || (limited && read.has(alias)); n++)
      alias = `${stem}_${String(n)}`;
    taken.add(alias);
    return alias;
  });
}

/**
 * The public demo refuses any answer over 1 MiB, and a row-level table over a
 * year easily passes that, so an anonymous viewer reads this many rows and is
 * told the table is cut.
 */
export const ANONYMOUS_TABLE_ROWS = 2_000;

/**
 * What a table needs of its dataset: its models' fields and its dimensions,
 * and its metrics when the catalog lists them whole (`truncated` false).
 */
export type TableSchema = {
  models: readonly {
    name: string;
    fields: readonly { name: string; primary_key?: boolean }[];
  }[];
  dimensions: readonly { name: string }[];
  metrics?: readonly { name: string }[];
  truncated?: boolean;
};

/** A refusal as a page read's part line carries it. */
export type PartRefusal = {
  status: number;
  code: string;
  message: string;
  field?: string;
  value?: string | number | boolean;
  rule?: string;
  suggestion?: string;
};

/** How to display the fields of a single table's authorized query result. */
export type TableLayout = {
  dataset: string;
  key: string;
  fields: { name: string; alias: string }[];
  /**
   * The metric columns (`figureAql`, and the dataset that answers each) the
   * read left out of the table's queries: a tag masked for this reader denies
   * every aggregate of each, and `error` is that refusal. Their cells show
   * empty.
   */
  withheld?: { dataset: string; name: string; error: PartRefusal }[];
};

/**
 * A table's inputs without the metric columns named (`figureAql`), as the
 * page read plans a table some of whose metrics are withheld from the
 * reader. Its other columns keep their order, and `dataset` its rows: a table
 * that names none takes its first metric's, which may be the one left out.
 */
export function tableWithout(
  inputs: Readonly<Record<string, unknown>>,
  left: readonly { dataset: string; name: string }[],
  dataset: string,
): Readonly<Record<string, unknown>> {
  if (left.length === 0 || !Array.isArray(inputs.columns)) return inputs;
  const columns: unknown[] = inputs.columns;
  return {
    ...inputs,
    dataset,
    columns: columns.filter((value) => {
      const [column] = columnsOf({ columns: [value] });
      return (
        column?.kind !== "metric" ||
        !left.some(
          (each) =>
            each.name === column.name &&
            each.dataset === (column.dataset ?? dataset),
        )
      );
    }),
  };
}

/**
 * The plan columns a table leaves empty while its period has no complete day
 * (`plansWait`): they are in none of its queries (`tableWithout`), and its
 * other columns show the day so far.
 */
export const tableWaiting = (
  inputs: Readonly<Record<string, unknown>>,
  filters: Pick<PageFilters, "asked" | "planned" | "soFar">,
  dataset: string,
): { dataset: string; name: string }[] =>
  columnsOf(inputs).flatMap((column) => {
    if (column.kind !== "metric") return [];
    const own = column.dataset ?? dataset;
    return plansWait(filters, `${own}.${figureMetric(column.name)}`)
      ? [{ dataset: own, name: column.name }]
      : [];
  });

/**
 * The dataset a table names: its own `dataset`, else the dataset the build
 * resolved for its first metric column; undefined when it names none.
 */
export function tableDataset(
  inputs: Readonly<Record<string, unknown>>,
): string | undefined {
  if (typeof inputs.dataset === "string") return inputs.dataset;
  return columnsOf(inputs).find((column) => column.kind === "metric")?.dataset;
}

/** The figures one dataset answers for a table (`figureAql`), each once, in column order. */
export type TablePart = {
  dataset: string;
  metrics: string[];
  /**
   * The figure whose date the page's period narrows this dataset by, its
   * first. None when it answers no figure, and none on a table with
   * `period: false`, which every path reads without a period.
   */
  dated: string | undefined;
};

/**
 * The datasets a table reads: its main one first, which decides the rows and
 * may answer no metric, then one per other dataset its metric columns name.
 */
export function tableParts(
  inputs: Readonly<Record<string, unknown>>,
  main: string,
): [TablePart, ...TablePart[]] {
  const parts: [TablePart, ...TablePart[]] = [
    { dataset: main, metrics: [], dated: undefined },
  ];
  for (const column of columnsOf(inputs)) {
    if (column.kind !== "metric") continue;
    const dataset = column.dataset ?? main;
    let part = parts.find((each) => each.dataset === dataset);
    if (part === undefined) {
      part = { dataset, metrics: [], dated: undefined };
      parts.push(part);
    }
    if (!part.metrics.includes(column.name)) part.metrics.push(column.name);
    if (inputs.period !== false) part.dated ??= column.name;
  }
  return parts;
}

/** The display label a table shows in its first column instead of the row key, `model.field`. */
export const tableLabel = (
  inputs: Readonly<Record<string, unknown>>,
): string | undefined =>
  typeof inputs.label === "string" && statementLabel(inputs.label)
    ? inputs.label
    : undefined;

/**
 * Whether a dataset holds everything a table reads: its rows, label,
 * dimension columns, segments, metric columns and the fields the page's
 * filters narrow. A table that names no dataset reads from the first one
 * that does, so a filter or column another dataset lacks is never refused
 * because a dataset earlier in the catalog also holds the rows.
 */
export function tableHolds(
  inputs: Readonly<Record<string, unknown>>,
  schema: TableSchema,
  filterFields: readonly string[] = [],
): boolean {
  const model = schema.models.find((entry) =>
    entry.fields.some((field) => `${entry.name}.${field.name}` === inputs.rows),
  );
  const qualify = (name: string) =>
    name.includes(".") || !model ? name : `${model.name}.${name}`;
  const fields = new Set([
    ...schema.models.flatMap((entry) =>
      entry.fields.map((field) => `${entry.name}.${field.name}`),
    ),
    ...schema.dimensions.map((field) => field.name),
  ]);
  const columns = columnsOf(inputs);
  const label = tableLabel(inputs);
  const segments = Object.entries(inputsOf(inputs.segments)).map(
    ([name, value]) => (name === "mine" ? String(value) : name),
  );
  const dimensions = [
    ...columns
      .filter((column) => column.kind === "dimension")
      .map((column) => qualify(column.name)),
    ...columns.flatMap(({ key }) => (key === undefined ? [] : [qualify(key)])),
    ...(label === undefined ? [] : [label]),
    ...segments.map(qualify),
    ...filterFields,
  ];
  if (!dimensions.every((name) => fields.has(name))) return false;
  if (schema.metrics === undefined || schema.truncated === true) return true;
  const metrics = new Set(schema.metrics.map((metric) => metric.name));
  return columns.every(
    (column) =>
      column.kind !== "metric" || metrics.has(figureMetric(column.name)),
  );
}

/**
 * For a table that names no dataset: a refusal meaning the reader may not see
 * that dataset (status 403 or 404) is passed over as undefined; any other
 * error is thrown. The api and the screen both use it.
 */
export function passOverHidden(error: unknown): undefined {
  const status = (error as { status?: unknown } | null)?.status;
  if (status === 403 || status === 404) return undefined;
  throw error;
}

/**
 * The order a table that names no dataset tries the catalog's datasets in:
 * the first one holding everything the table reads, then the rest in catalog
 * order; when none does, the catalog's own order, so the first holding its
 * rows answers. A dataset the reader may not see (a 403 or 404) is passed
 * over; any other error is thrown, so the real one reaches the caller.
 */
export async function tableDatasetOrder(
  inputs: Readonly<Record<string, unknown>>,
  datasets: readonly string[],
  schemaOf: (dataset: string) => Promise<TableSchema>,
  filterFields: readonly string[] = [],
): Promise<string[]> {
  for (const dataset of datasets) {
    const schema = await schemaOf(dataset).catch(passOverHidden);
    if (schema !== undefined && tableHolds(inputs, schema, filterFields))
      return [dataset, ...datasets.filter((name) => name !== dataset)];
  }
  return [...datasets];
}

/**
 * What a table says of the dates it covers: always with `period: false`, and
 * where the page lists a period the rows do not follow, which `mb build` marks
 * with `dates`. The screen, the Markdown and the PDF print the same words, since
 * a reader there cannot tell otherwise.
 */
export const tableDatesText = (
  inputs: Readonly<Record<string, unknown>>,
): string | undefined =>
  inputs.period === false || inputs.dates === "all"
    ? "All dates"
    : inputs.dates === "rows"
      ? "Rows from all dates"
      : undefined;

// These built-in blocks show no figure of the selected period. A script
// drawing any of them still receives the period, as it does for a table.
// No file holds a view of an app, so it says nothing of a file's dates.
const UNDATED_BLOCKS = new Set([
  "app",
  "glossary",
  "naming",
  "prose",
  "records",
]);

function blockDates(block: Readonly<Record<string, unknown>>) {
  const entry = Object.entries(block)[0];
  if (entry === undefined) return undefined;
  const [kind, inputs] = entry;
  if (isRecord(inputs)) {
    if (
      kind === "custom" &&
      (inputs.period === false || inputs.dates === "own")
    )
      return "drawing";
    if (kind === "table" && inputs.period === false) return "all";
    if (kind === "kpi_tiles" && tilesUndated(inputs)) return "latest";
    if (drawnByScript(inputs)) return "period";
    if (kind === "table" && inputs.dates === "all") return "all";
  }
  return UNDATED_BLOCKS.has(kind) ? undefined : "period";
}

/** The date line for the blocks in this output. Undefined uses the page's
 * period and comparison; an empty list omits the line. */
export const pageDates = (
  shown: readonly Readonly<Record<string, unknown>>[],
  page?: {
    header?: PageHeader | undefined;
    filters: readonly string[];
    filter_definitions?: readonly { kind: string; name: string }[] | undefined;
  },
): readonly string[] | undefined => {
  // An excluded block can keep the selector visible for another format.
  // Only older catalogs need the selector as a fallback for a header metric.
  if (
    page?.header?.facts.some(
      (fact) =>
        "metric" in fact &&
        (fact.follows_period ??
          page.filter_definitions?.some(
            ({ kind, name }) =>
              kind === "period" && page.filters.includes(name),
          )),
    )
  )
    return undefined;
  const dates = new Set(shown.map(blockDates));
  if (dates.has("period")) return undefined;
  if (dates.has("drawing")) return ["Dates shown in the drawing"];
  if (dates.has("all")) return ["All dates"];
  if (dates.has("latest")) return ["Latest"];
  return [];
};

export type TableField = {
  name: string;
  alias: string;
  expr: string;
  declaration?: string;
};

/**
 * What a table's links say its rows are: `rows`, the field they are written with,
 * where that is a key declared for the linked page under another name
 * (`entity_keys`), such as late orders by customer: the rows are then customers,
 * and the primary key beside them is an order's. The row's own link can say so, or
 * that of a column that opens its page by the same field. `model`, the key of the
 * rows' model, where the row links in any other way; none where no link decides.
 * A table whose links were left out for its reader says it in `keyed`, so the same
 * page has the same rows for everyone.
 */
export const tableKeyed = (
  inputs: Readonly<Record<string, unknown>>,
): "rows" | "model" | undefined => {
  const { rows, link, keyed } = inputs;
  if (keyed === "rows" || keyed === "model") return keyed;
  if (typeof rows !== "string") return undefined;
  const named = rows.slice(rows.lastIndexOf(".") + 1);
  const byRows = [
    link,
    ...columnsOf(inputs).flatMap(({ opens }) =>
      opens?.key === rows ? [opens.link] : [],
    ),
  ].some((page) => {
    const parameter =
      typeof page === "string" ? /\[([^\]]+)\]/u.exec(page)?.[1] : undefined;
    return parameter !== undefined && named !== parameter;
  });
  if (byRows) return "rows";
  return typeof link === "string" ? "model" : undefined;
};

/**
 * A table block's query on its main dataset, or null when the dataset does
 * not hold the block's rows dimension. It reads the metric columns that
 * dataset answers; `tableColumnsQuery` reads each other dataset's. `date` is
 * the date field of the first metric it reads, null when that has none or it
 * reads no metric.
 */
export function tableQuery(
  inputs: Readonly<Record<string, unknown>>,
  schema: TableSchema,
  options: {
    /** The page is for one entity. */
    entity: boolean;
    recordKey?: string;
    anonymous: boolean;
    date: string | null;
    range: Range;
  },
): {
  aql: string;
  key: string;
  aliases: TableField[];
  measures: TableField[];
  limit: number;
  page_size: number;
} | null {
  const columns = columnsOf(inputs);
  const main = tableDataset(inputs);
  const metrics = columns.filter(
    (column) => column.kind === "metric" && (column.dataset ?? main) === main,
  );
  const model = schema.models.find((entry) =>
    entry.fields.some((field) => `${entry.name}.${field.name}` === inputs.rows),
  );
  if (!model && !schema.dimensions.some((field) => field.name === inputs.rows))
    return null;
  const qualify = (name: string) =>
    name.includes(".") || !model ? name : `${model.name}.${name}`;
  // A table that offers several splits groups by the chosen one alone, and one
  // whose rows hold another page's key opens that page by it, not by its own.
  const keyed = tableKeyed(inputs);
  const entityRows =
    tableSplitsOf(inputs).length === 0 &&
    keyed !== "rows" &&
    (options.entity ||
      keyed === "model" ||
      (Array.isArray(inputs.actions) && inputs.actions.length > 0) ||
      columns.some((column) => column.kind === "record"));
  const primaryKey = entityRows
    ? model?.fields.find((field) => field.primary_key)?.name
    : undefined;
  const key = options.recordKey ?? qualify(primaryKey ?? String(inputs.rows));
  const segments = inputsOf(inputs.segments);
  const mine = options.anonymous ? undefined : segments.mine;
  const label = tableLabel(inputs);
  const dimensions = [
    ...new Set([
      ...columns
        .filter((column) => column.kind === "dimension")
        .map((column) => column.name),
      key,
      ...(label === undefined ? [] : [label]),
      ...columns.flatMap(({ key: opened }) =>
        opened === undefined ? [] : [opened],
      ),
      ...Object.keys(segments).filter((name) => name !== "mine"),
      ...(typeof mine === "string" ? [mine] : []),
    ]),
  ];
  // The query's output names head the CSV download, so they read as words.
  const outputs = readableAliases([
    ...dimensions,
    ...metrics.map((column) => column.name),
  ]);
  const output = (index: number) => {
    const alias = outputs[index];
    if (alias === undefined)
      throw new Error(
        `The table has no output name for field ${String(index)}.`,
      );
    return alias;
  };
  const aliases = dimensions.map((name, index): TableField => {
    const alias = output(index);
    const segment =
      Object.hasOwn(segments, name) || mine === name
        ? segmentDimension(qualify(name), alias)
        : undefined;
    return {
      name,
      alias,
      expr: segment?.reference ?? qualify(name),
      ...(segment !== undefined && { declaration: segment.declaration }),
    };
  });
  const measures = metrics.map((column, index) => ({
    name: column.name,
    alias: output(dimensions.length + index),
    expr: column.name,
  }));
  // A cut table keeps the highest keys first, with every other dimension
  // breaking ties, so each visit keeps the same rows.
  const keyAlias = aliases.find((field) => field.name === key)?.alias;
  const order =
    options.anonymous && keyAlias !== undefined
      ? ` sorts { ${[
          `${keyAlias} desc`,
          ...aliases
            .filter((field) => field.alias !== keyAlias)
            .map((field) => `${field.alias} asc`),
        ].join(", ")} }`
      : "";
  const aql = [
    ...aliases.flatMap((field) =>
      field.declaration === undefined ? [] : [field.declaration],
    ),
    `explore { dimensions { ${aliases.map((field) => `${field.alias}: ${field.expr}`).join(", ")} } ${measures.length ? `measures { ${measures.map((field) => `${field.alias}: ${field.expr}`).join(", ")} }` : ""} ${options.date === null ? "" : `filters { ${rangeFilter(options.date, options.range)} }`}${order} }`,
  ].join("\n");
  return {
    aql,
    key,
    aliases,
    measures,
    // One row past the cap tells a cut table from one that fits.
    limit: options.anonymous ? ANONYMOUS_TABLE_ROWS + 1 : 50_000,
    page_size: 1000,
  };
}

type TableRows = readonly Readonly<Record<string, unknown>>[];

/** Named metrics as a query's measures, after the names already taken. */
const measuresOf = (names: readonly string[], metrics: readonly string[]) =>
  readableAliases([...names, ...metrics])
    .slice(names.length)
    .map((alias, index) => ({ name: metrics[index] ?? "", alias }));
const measureList = (fields: readonly { name: string; alias: string }[]) =>
  `measures { ${fields.map(({ name, alias }) => `${alias}: ${name}`).join(", ")} }`;
const periodFilter = (date: string | null, range: Range) =>
  date === null ? "" : ` filters { ${rangeFilter(date, range)} }`;

/**
 * The query of a table's metric columns from a dataset other than its main
 * one: one row per value of `key`, the main query's row key, which
 * `joinTableRows` joins on. `date` is the first metric's date field.
 */
export function tableColumnsQuery(
  key: string,
  metrics: readonly string[],
  options: {
    anonymous: boolean;
    date: string | null;
    range: Range;
    /** Fields read beside the key, such as the label of a row only this query finds. */
    beside?: readonly string[];
    /** False where a cut answer shows nothing, so which rows it keeps does not matter. */
    sorted?: boolean;
  },
): {
  aql: string;
  fields: { name: string; alias: string }[];
  limit: number;
  page_size: number;
} {
  const names = [...new Set([key, ...(options.beside ?? [])])];
  const dimensions = readableAliases(names).map((alias, index) => ({
    name: names[index] ?? key,
    alias,
  }));
  const alias = dimensions[0]?.alias ?? "key";
  const measures = measuresOf(names, metrics);
  return {
    // A cut answer keeps the highest keys first, as a cut table does.
    aql: `explore { dimensions { ${dimensions.map((field) => `${field.alias}: ${field.name}`).join(", ")} } ${measureList(measures)}${periodFilter(options.date, options.range)}${options.anonymous && options.sorted !== false ? ` sorts { ${alias} desc }` : ""} }`,
    fields: [...dimensions, ...measures],
    limit: options.anonymous ? ANONYMOUS_TABLE_ROWS + 1 : 50_000,
    page_size: 1000,
  };
}

/**
 * The query of a table's Total row for one dataset's metrics: the same
 * period without the rows, so a rate or a distinct count is worked out over
 * every row and never added up.
 */
export function tableTotalQuery(
  metrics: readonly string[],
  options: { date: string | null; range: Range },
): { aql: string; fields: { name: string; alias: string }[] } {
  const fields = measuresOf([], metrics);
  return {
    aql: `explore { ${measureList(fields)}${periodFilter(options.date, options.range)} }`,
    fields,
  };
}

/** A total to show: a number, or null for a text or date metric, which has none. */
export const tableTotal = (value: unknown): number | string | null =>
  (typeof value === "number" && Number.isFinite(value)) ||
  (typeof value === "string" && isDecimal(value))
    ? value
    : null;

/**
 * What a table's Total row covers, from its `totals`: `all` (`totals: true`)
 * is each metric over everything the page's filters select, `rows`
 * (`totals: rows`) each metric over the rows the table shows, and null is no
 * Total row.
 */
export type TableTotals = "all" | "rows";
export function tableTotals(
  inputs: Readonly<Record<string, unknown>>,
): TableTotals | null {
  if (inputs.totals === true) return "all";
  if (inputs.totals === "rows") return "rows";
  return null;
}

/**
 * The most rows a Total of the shown rows covers. Their keys go to each
 * dataset as one page filter, which holds at most this many values.
 */
export const TABLE_ROWS_TOTAL_MAX = 1_000;

/**
 * The most bytes those keys may hold together. The keys become literals of
 * the compiled SQL, whose row and masking proofs read at most 120,000 bytes.
 */
export const TABLE_ROWS_TOTAL_BYTES = 64 * 1024;

/** The heading of a table's Total row: `Total`, or the rows a shown-rows total covers. */
export const tableTotalLabel = (rows?: number): string =>
  rows === undefined
    ? "Total"
    : `Total of ${rows === 1 ? "1 row" : `${rows.toLocaleString("en")} rows`}`;

/**
 * The page filter that narrows a Total of the shown rows to them: the row
 * key is one of the shown rows' keys. Instead the reason in words when no
 * such filter holds the rows: more than `TABLE_ROWS_TOTAL_MAX` of them, keys
 * past `TABLE_ROWS_TOTAL_BYTES`, a row without a key, or a key whose shown
 * value is not the value a filter compares with: one masked for the reader,
 * a date or time, or an integer JSON cannot hold exactly. `type` is the key
 * column's semantic type in the answer.
 */
export function tableRowsFilter(
  key: string,
  rows: TableRows,
  { masked, type }: { masked: boolean; type?: string | null },
):
  | { filter: { field: string; operator: "is"; values: (string | boolean)[] } }
  | { missing: string } {
  if (masked)
    return {
      missing:
        "No total of these rows: their key is masked for you. Ask for access to it.",
    };
  if (rows.length > TABLE_ROWS_TOTAL_MAX)
    return {
      missing: `No total: it covers at most ${TABLE_ROWS_TOTAL_MAX.toLocaleString("en")} rows, and this table has more. Narrow the period or a filter.`,
    };
  if (type === "date" || type === "datetime" || type === "json")
    return {
      missing:
        "No total of these rows: their key is a date or a structure, which names no row exactly. totals: true covers everything the filters select.",
    };
  const values = new Map<string, string | boolean>();
  let bytes = 0;
  for (const row of rows) {
    const value = row[key];
    if (Number.isInteger(value) && !Number.isSafeInteger(value))
      return {
        missing:
          "No total of these rows: a key is too large a number to name its row exactly.",
      };
    if (typeof value === "boolean") values.set(JSON.stringify(value), value);
    else if (
      (typeof value === "string" && value !== "") ||
      (typeof value === "number" && Number.isFinite(value))
    )
      values.set(JSON.stringify(String(value)), String(value));
    else
      return {
        missing: "No total of these rows: a row has no key to narrow it by.",
      };
  }
  const encoder = new TextEncoder();
  for (const value of values.values())
    bytes += encoder.encode(String(value)).length;
  if (bytes > TABLE_ROWS_TOTAL_BYTES)
    return {
      missing:
        "No total: the keys of these rows are too long to ask for together. Narrow the period or a filter.",
    };
  return {
    filter: { field: key, operator: "is", values: [...values.values()] },
  };
}

/** What a table says when the query of its shown rows' Total was refused. */
export const tableRowsRefused = (message: string): string =>
  `No total of these rows: ${message}`;

/** Why a table's datasets cannot be joined without showing a wrong number. */
export class TableJoinError extends Error {}

/**
 * Refuses to join on a key a policy tag masks to a value several rows share,
 * such as its last four characters. A hashed key still tells rows apart.
 */
export function refuseSharedKeyMask(
  masked: readonly { field: string; mask: unknown }[] | undefined,
  alias: string,
): void {
  if (
    masked?.some(
      ({ field, mask }) =>
        field === alias && mask !== "sha256" && mask !== "sha256_number",
    )
  )
    throw new TableJoinError(
      "The row key is masked for you, so this table cannot match groups across answers. Ask for access to the row key.",
    );
}

/** A confirmed unapplied grouping invalidates the table. Identical values alone are valid. */
export function unappliedTableSplit(
  inputs: Readonly<Record<string, unknown>>,
  warnings:
    readonly { code: string; metric?: string; field?: string }[] | undefined,
) {
  if (
    !tableSplitsOf(inputs).length &&
    inputs.breakdown === undefined &&
    !columnsOf(inputs).some((column) => column.change)
  )
    return undefined;
  const warning = warnings?.find(
    (item) => item.code === "breakdown_not_applied",
  );
  return warning === undefined
    ? undefined
    : `The table cannot group ${warning.metric ?? "this metric"} by ${warning.field ?? "this field"}.`;
}

/** Check every answer before matching key values, including a comparison of one dataset. */
export function checkTableJoinKeys(
  key: string,
  parts: readonly {
    fields: readonly { name: string; alias: string }[];
    answer: { masked_fields?: readonly { field: string; mask: unknown }[] };
  }[],
) {
  if (parts.length < 2) return;
  const masks = new Set(
    parts.map(({ answer, fields }) => {
      const alias = fields.find((field) => field.name === key)?.alias;
      if (alias === undefined)
        throw new TableJoinError(
          "The table's row key is missing from an answer.",
        );
      refuseSharedKeyMask(answer.masked_fields, alias);
      return (
        answer.masked_fields?.find((field) => field.field === alias)?.mask ??
        null
      );
    }),
  );
  if (masks.size > 1)
    throw new TableJoinError(
      "The row key is masked differently across answers, so this table cannot match its groups.",
    );
}

/**
 * Adds each other dataset's metrics to the main rows with the same key. The
 * main rows decide which rows show: a row without a match keeps empty (null)
 * cells, and a match without a main row is left out. Keys must be unique on
 * both sides, and an answer cut at its limit may not lack a key, so a number
 * never lands on a second row or goes missing unsaid.
 */
export function joinTableRows(
  key: string,
  main: TableRows,
  others: readonly {
    dataset: string;
    metrics: readonly string[];
    rows: TableRows;
    /** The answer's row limit, which a cut answer reaches. */
    limit: number;
  }[],
): Record<string, unknown>[] {
  const idOf = (row: Readonly<Record<string, unknown>>) =>
    JSON.stringify(row[key] ?? null);
  const byKey = (rows: TableRows, dataset?: string) => {
    const found = new Map(rows.map((row) => [idOf(row), row]));
    if (found.size !== rows.length)
      throw new TableJoinError(
        dataset === undefined
          ? "This table has several rows with the same key, so columns from another dataset cannot be placed on one row. Remove the dimension columns finer than its rows."
          : `${dataset} has several rows with the same key, so its columns cannot be placed on one row.`,
      );
    return found;
  };
  const joined = new Map(
    [...byKey(main)].map(([id, row]) => [
      id,
      { ...row } as Record<string, unknown>,
    ]),
  );
  for (const { dataset, metrics, rows, limit } of others) {
    const found = byKey(rows, dataset);
    for (const [id, row] of joined) {
      const match = found.get(id);
      if (match === undefined && rows.length >= limit)
        throw new TableJoinError(
          `${dataset} has more rows than a table reads, so some of its columns would be missing. Narrow the period or a filter.`,
        );
      for (const metric of metrics) row[metric] = match?.[metric] ?? null;
    }
  }
  return [...joined.values()];
}

/**
 * What a table's changes read of the comparison period, one entry per dataset
 * that answers one: the metrics that show a change, and the fields that name a
 * row only that period has. Empty when no column shows a change.
 *
 * The main dataset decides the rows, so when any column shows a change it is
 * asked too, by its first metric if none of its own does: a group with nothing
 * this period still shows. `changing` are the metrics a Total compares, none
 * for a dataset asked for its rows alone. `dated` says which datasets have a
 * date to compare by; without one both periods are the same number, and no
 * change is shown.
 */
export function tableComparison(
  inputs: Readonly<Record<string, unknown>>,
  main: string,
  key: string,
  dated: (dataset: string) => boolean,
): (TablePart & { changing: string[]; beside: string[] })[] {
  const changing = columnsOf(inputs).flatMap(({ change }) =>
    change === undefined ? [] : [change.of],
  );
  if (changing.length === 0) return [];
  return tableParts(inputs, main).flatMap(({ dataset, metrics, dated: by }) => {
    const own = changing.filter((each) => (each.dataset ?? main) === dataset);
    const shown = metrics.filter((name) =>
      own.some((each) => each.name === name),
    );
    const read =
      shown.length > 0 ? shown : dataset === main ? metrics.slice(0, 1) : [];
    if (read.length === 0 || !dated(dataset)) return [];
    return [
      {
        dataset,
        metrics: read,
        dated: by,
        changing: shown,
        beside: dataset === main ? rowNames(inputs, key) : [],
      },
    ];
  });
}

/**
 * The fields beside its key that name a table's row: the rows dimension and
 * the label. None when the table shows more of a row than that, because a row
 * only the comparison period has could not fill those columns.
 */
function rowNames(
  inputs: Readonly<Record<string, unknown>>,
  key: string,
): string[] {
  if (!namesOnly(inputs)) return [];
  const rows = typeof inputs.rows === "string" ? inputs.rows : key;
  const label = tableLabel(inputs);
  return [rows, ...(label === undefined ? [] : [label])].filter(
    (name) => name !== key,
  );
}
const namesOnly = (inputs: Readonly<Record<string, unknown>>) =>
  Object.keys(inputsOf(inputs.segments)).length === 0 &&
  columnsOf(inputs)
    .slice(1)
    .every(({ kind }) => kind === "metric" || kind === "change");

/** One dataset's comparison period, as its query answered it. */
export type TableCompared = {
  dataset: string;
  metrics: readonly string[];
  rows: TableRows;
  /** The answer reached its row limit, so a key it lacks may still have a value. */
  cut: boolean;
  /**
   * The same columns over the period's complete days (`PageFilters.whole`): a
   * change sets these against `rows`, not the shown number. None where the
   * shown number is over complete days itself.
   */
  whole?: { rows: TableRows; cut: boolean } | undefined;
};

/**
 * The rows only the comparison period has, to show beside the main ones: their
 * names, and no value for this period yet. A cut main answer cannot prove a
 * group absent. A cut comparison can still supply the groups it returned.
 */
export function tableLostRows(
  inputs: Readonly<Record<string, unknown>>,
  key: string,
  main: { rows: TableRows; cut: boolean },
  compared: TableCompared | undefined,
): Record<string, unknown>[] {
  if (compared === undefined || main.cut || !namesOnly(inputs)) return [];
  const known = new Set(main.rows.map((row) => rowId(row, key)));
  return compared.rows
    .filter((row) => !known.has(rowId(row, key)))
    .map((row) =>
      Object.fromEntries(
        Object.entries(row).filter(
          ([name]) => !compared.metrics.includes(name),
        ),
      ),
    );
}
/** The current and comparison-only groups within the public table's row allowance. */
export function tableRowUnion(
  inputs: Readonly<Record<string, unknown>>,
  key: string,
  main: TableRows,
  previous: TableCompared | undefined,
  limit: number,
  anonymous: boolean,
) {
  const lost = tableLostRows(
    inputs,
    key,
    { rows: main, cut: main.length >= limit },
    previous,
  );
  const rows = [...main, ...lost];
  const capped = anonymous && (rows.length >= limit || previous?.cut === true);
  return { rows: capped ? rows.slice(0, limit - 1) : rows, capped };
}
const rowId = (row: Readonly<Record<string, unknown>>, key: string) =>
  JSON.stringify(row[key] ?? null);

const asNumber = (value: unknown): number | null =>
  (typeof value === "number" && Number.isFinite(value)) ||
  (typeof value === "string" && isDecimal(value))
    ? Number(value)
    : null;

/** What a change needs to know of its metric: its `unit:` and `rollup:` tags and its number format. */
export type ChangeFacts = { tags: readonly string[]; format: string | null };

/**
 * A change on the comparison period as a table holds it: a share of the
 * comparison value (`percent`), or a difference, which a rate always shows, in
 * points. Callers pass zero for a proven missing additive group. A reported
 * null has no known change.
 */
export function tableChange(
  { as, min }: { as: "percent" | "number"; min?: number },
  value: unknown,
  before: unknown,
  { format }: ChangeFacts,
): number | null {
  const current = asNumber(value);
  const earlier = asNumber(before);
  if (current === null || earlier === null) return null;
  if (as === "number" || percentFormat(format)) return current - earlier;
  return min !== undefined && earlier < min
    ? null
    : relativeChange(current, earlier);
}

/**
 * The rows with each change column filled from the comparison period. A metric
 * that counts something reads 0, not empty, where only the comparison period
 * has a value, so the change beside it has a number to belong to.
 */
export function withTableChanges(
  columns: readonly TableColumn[],
  key: string,
  main: string,
  rows: TableRows,
  compared: readonly TableCompared[],
  factsOf: (column: TableColumn) => ChangeFacts,
  secondary: readonly { dataset: string; rows: TableRows }[] = [],
): Record<string, unknown>[] {
  const present = new Map(
    secondary.map(
      ({ dataset, rows }) =>
        [dataset, new Set(rows.map((row) => rowId(row, key)))] as const,
    ),
  );
  const before = new Map(
    compared.map((each) => {
      const found = new Map(each.rows.map((row) => [rowId(row, key), row]));
      if (found.size !== each.rows.length) throw severalRows();
      const whole = each.whole && {
        found: new Map(each.whole.rows.map((row) => [rowId(row, key), row])),
        cut: each.whole.cut,
      };
      if (whole && whole.found.size !== each.whole?.rows.length)
        throw severalRows();
      return [each.dataset, { found, cut: each.cut, whole }];
    }),
  );
  if (
    compared.length > 0 &&
    new Set(rows.map((row) => rowId(row, key))).size !== rows.length
  )
    throw severalRows();
  const changes = columns.flatMap((column) =>
    column.change === undefined
      ? []
      : [
          {
            name: column.name,
            change: column.change,
            facts: factsOf(column.change.of),
            earlier: before.get(column.dataset ?? main),
          },
        ],
  );
  return rows.map((row) => {
    const filled: Record<string, unknown> = { ...row };
    for (const { name, change, facts, earlier } of changes) {
      const metric = change.of.name;
      const id = rowId(row, key);
      const match = earlier?.found.get(id);
      const done = earlier?.whole?.found.get(id);
      if (
        earlier === undefined ||
        (match === undefined && earlier.cut) ||
        (done === undefined && earlier.whole?.cut === true)
      ) {
        filled[name] = null;
        continue;
      }
      const missingValue = countsUp(facts.tags) ? 0 : null;
      const ids = present.get(change.of.dataset ?? main);
      const currentPresent =
        ids === undefined ? Object.hasOwn(row, metric) : ids.has(id);
      const value = currentPresent ? row[metric] : missingValue;
      const then = match === undefined ? missingValue : match[metric];
      const over =
        earlier.whole === undefined
          ? value
          : done === undefined
            ? missingValue
            : done[metric];
      filled[name] = tableChange(change, over, then, facts);
      if (!currentPresent && match !== undefined) filled[metric] = value;
    }
    return filled;
  });
}
const severalRows = () =>
  new TableJoinError(
    "This table has several rows with the same key, so a change on the comparison period cannot be placed on one row. Remove the dimension columns finer than its rows.",
  );

/** Every change of a Total row, from the totals of both periods by metric. */
export const tableTotalChanges = (
  columns: readonly TableColumn[],
  totals: Readonly<Record<string, unknown>>,
  before: Readonly<Record<string, unknown>>,
  factsOf: (column: TableColumn) => ChangeFacts,
): Record<string, number | null> =>
  Object.fromEntries(
    columns.flatMap(({ name, change }) =>
      change === undefined || !Object.hasOwn(before, change.of.name)
        ? []
        : [
            [
              name,
              tableChange(
                change,
                totals[change.of.name],
                before[change.of.name],
                factsOf(change.of),
              ),
            ],
          ],
    ),
  );

// A value's text as a table sorts and searches it.
export const tableText = (value: unknown): string => {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  // Undefined for a function or symbol, which reads as "".
  const json = JSON.stringify(value) as string | undefined;
  return json ?? "";
};
/** A row's sort value, worked out once rather than at every comparison. */
export type TableSortKey = { text: string; number: number | null };
export const tableSortKey = (value: unknown): TableSortKey => {
  const text = tableText(value);
  const number = text === "" ? Number.NaN : Number(text);
  return { text, number: Number.isFinite(number) ? number : null };
};
/** Numbers compare as numbers when both sides are one, anything else as text. */
export const compareTableKeys = (a: TableSortKey, b: TableSortKey) =>
  a.number !== null && b.number !== null
    ? a.number - b.number
    : a.text.localeCompare(b.text);

/**
 * How two stored values stand by the project's `value_order`: the declared ones
 * first, in that order, then the rest by `otherwise`. One rule for a tile's
 * breakdown, a pivot's rows and columns and a table sorted by the field.
 */
export const byValueOrder = (
  order: readonly string[] | undefined,
  otherwise: (left: string, right: string) => number,
) => {
  const places = new Map((order ?? []).map((value, place) => [value, place]));
  return (left: string, right: string) =>
    (places.get(left) ?? places.size) - (places.get(right) ?? places.size) ||
    otherwise(left, right);
};

/**
 * A table's rows in order: by a value, then by their key. Rows without that
 * value come last whichever way the others run, so a blank never tops a list of
 * what runs out first. `order` is the project's `value_order` of the field the
 * rows are sorted by.
 */
export const orderTableRows = <T extends Readonly<Record<string, unknown>>>(
  rows: readonly T[],
  value: (row: T) => unknown,
  {
    key,
    descending,
    order,
  }: {
    key: string;
    descending: boolean;
    order?: readonly string[] | undefined;
  },
): T[] => {
  const declared = byValueOrder(order, () => 0);
  return rows
    .map((row) => ({
      row,
      by: tableSortKey(value(row)),
      tie: tableSortKey(row[key]),
    }))
    .sort(
      (left, right) =>
        Number(left.by.text === "") - Number(right.by.text === "") ||
        (descending ? -1 : 1) *
          (declared(left.by.text, right.by.text) ||
            compareTableKeys(left.by, right.by)) ||
        compareTableKeys(left.tie, right.tie),
    )
    .map(({ row }) => row);
};

/**
 * The record key a table's rows carry for a reader: the key of the page's
 * record type for the rows' entity, for a signed-in reader only.
 */
export const tableRecordKey = (
  inputs: Readonly<Record<string, unknown>>,
  recordTypes:
    | readonly { entity?: string | undefined; key?: string | undefined }[]
    | undefined,
  anonymous: boolean,
): string | undefined =>
  anonymous || tableSplitsOf(inputs).length > 0
    ? undefined
    : recordTypes?.find((type) => type.entity === inputs.rows)?.key;

/**
 * Whether the page read answers a table's first page. The read plans the
 * table without a record key, so a record key that changes the query leaves
 * the table to read its own, and the read plans nothing for it.
 */
export function readPlansTable(
  inputs: Readonly<Record<string, unknown>>,
  schema: TableSchema,
  options: Parameters<typeof tableQuery>[2],
): boolean {
  if (options.recordKey === undefined) return true;
  const keyed = tableQuery(inputs, schema, options);
  const plain = tableQuery(inputs, schema, {
    ...options,
    recordKey: undefined,
  });
  return keyed?.aql === plain?.aql;
}

/** The views a map block can show; the first in its `views` list is where it opens. */
export const MAP_VIEWS = ["points", "heatmap", "clusters"] as const;
export type MapView = (typeof MAP_VIEWS)[number];

/** A place a map shows in street detail (`places`); the map opens on the first. */
export type MapPlace = {
  name: string;
  bounds: { west: number; south: number; east: number; north: number };
};

/**
 * A map block's views, in its own order, `points` alone when it names none.
 * A map with a heat layer draws its points over the heat, so it offers no
 * heatmap of the points themselves (`mb check` refuses one, pages.map_heat_views).
 */
export function mapViews(inputs: Readonly<Record<string, unknown>>): MapView[] {
  const listed: unknown[] = Array.isArray(inputs.views) ? inputs.views : [];
  const heated = mapHeatOf(inputs) !== null;
  const views = [
    ...new Set(
      listed.flatMap((view) =>
        heated && view === "heatmap"
          ? []
          : (MAP_VIEWS.find((each) => each === view) ?? []),
      ),
    ),
  ];
  return views.length === 0 ? ["points"] : views;
}

/**
 * A map's heat layer: a second set of places, each weighted by one metric,
 * drawn as heat under the map's points. Its own `points`, `latitude` and
 * `longitude` name the places, `label` names one in a table, and `dataset`
 * holds them and the metric.
 */
export type MapHeat = {
  points: string;
  latitude: string;
  longitude: string;
  label?: string;
  /** The metric that weights each place, as the catalog resolves it. */
  metric: { dataset: string; metric: string };
  /** The dataset the heat reads: its own `dataset`, else its metric's. */
  dataset: string;
};

/**
 * A map block's heat layer, or null when it has none or names it in a way no
 * query can read: a dimension that is no `model.field`, or no metric.
 */
export function mapHeatOf(
  inputs: Readonly<Record<string, unknown>>,
): MapHeat | null {
  const heat = inputs.heat;
  if (typeof heat !== "object" || heat === null || Array.isArray(heat))
    return null;
  const { points, latitude, longitude, label, metric, dataset } =
    heat as Record<string, unknown>;
  const field = (value: unknown): value is string =>
    typeof value === "string" && FIGURE_FIELD.test(value);
  if (!field(points) || !field(latitude) || !field(longitude)) return null;
  if (label !== undefined && !field(label)) return null;
  // The catalog names the metric with its dataset; a page file may write
  // `dataset.metric` or a bare name beside the heat's own dataset.
  const named =
    typeof metric === "string"
      ? metric.includes(".")
        ? {
            dataset: metric.slice(0, metric.indexOf(".")),
            metric: metric.slice(metric.indexOf(".") + 1),
          }
        : typeof dataset === "string"
          ? { dataset, metric }
          : null
      : typeof metric === "object" &&
          metric !== null &&
          typeof (metric as Record<string, unknown>).metric === "string" &&
          typeof (metric as Record<string, unknown>).dataset === "string"
        ? {
            dataset: (metric as { dataset: string }).dataset,
            metric: (metric as { metric: string }).metric,
          }
        : null;
  // Every name reaches AQL, so each is a plain name, as the catalog writes it.
  const name = (value: string) => /^[a-z][a-z0-9_]*$/u.test(value);
  if (
    named === null ||
    !name(named.metric) ||
    !name(named.dataset) ||
    (typeof dataset === "string" && !name(dataset)) ||
    // The heat runs on its metric's own dataset, the one the reader's access
    // is decided on: a `dataset` that names another draws no heat.
    (typeof dataset === "string" && dataset !== named.dataset)
  )
    return null;
  return {
    points,
    latitude,
    longitude,
    ...(typeof label === "string" && { label }),
    metric: named,
    dataset: named.dataset,
  };
}

/**
 * A heat layer's query: one row per place that has a latitude and a
 * longitude, with its label when set, weighted by the metric over `range` on
 * its values date (no period filter when it has none), heaviest first. It is
 * the points' query over the heat's own fields, so the same cap holds: the
 * heaviest MAP_POINTS places, or a table's rows for an anonymous reader.
 */
export const mapHeatQuery = (
  heat: MapHeat,
  options: { date: string | null; range: Range; anonymous?: boolean },
) =>
  mapQuery(
    {
      points: heat.points,
      latitude: heat.latitude,
      longitude: heat.longitude,
      ...(heat.label !== undefined && { label: heat.label }),
    },
    heat.metric.metric,
    options,
  );

/**
 * The most points a map reads for one metric: the points with the highest
 * values, so a map over more places than it can draw keeps the ones that
 * matter. One more row tells a cut map from one that fits.
 */
export const MAP_POINTS = 5_000;

/** How many points a map reads for one reader: an anonymous one reads as many as a table does. */
export const mapPointLimit = (anonymous: boolean) =>
  anonymous ? Math.min(MAP_POINTS, ANONYMOUS_TABLE_ROWS) : MAP_POINTS;

/** The output names of a map's query, one per field it reads. */
export type MapFields = {
  key: string;
  latitude: string;
  longitude: string;
  label?: string;
  category?: string;
  value: string;
};

/**
 * Whether the page read answers a map's metric at `index`. The map opens on
 * its first metric, and the reader's choice lives only in the browser, so the
 * read plans that metric alone; another reads on its own once picked, as a
 * trend's tab does.
 */
export const mapMetricPlanned = (index: number) => index === 0;

/** The dataset a map's query reads: its own `dataset`, else its metric's. */
export const mapDataset = (
  inputs: Readonly<Record<string, unknown>>,
  ref: { dataset: string },
) => (typeof inputs.dataset === "string" ? inputs.dataset : ref.dataset);

/**
 * A map block's query for one metric: one row per point that has a latitude
 * and a longitude, with its label and category when set, and the metric over
 * `range` on the metric's values date (no period filter when the metric has
 * none), highest first with the points that have no value last. Null when the
 * block does not name its points, latitude and longitude. `limit` is one more
 * than the points the reader gets, so a cut map is told from one that fits.
 */
export function mapQuery(
  inputs: Readonly<Record<string, unknown>>,
  metric: string,
  options: { date: string | null; range: Range; anonymous?: boolean },
): { aql: string; fields: MapFields; limit: number; page_size: number } | null {
  const { points, latitude, longitude, label, category } = inputs;
  if (
    typeof points !== "string" ||
    typeof latitude !== "string" ||
    typeof longitude !== "string"
  )
    return null;
  const dimensions: (readonly [keyof MapFields, string])[] = [
    ["key", points],
    ["latitude", latitude],
    ["longitude", longitude],
    ...(typeof label === "string" ? [["label", label] as const] : []),
    ...(typeof category === "string" ? [["category", category] as const] : []),
  ];
  // The output names head the CSV download, so they read as the fields' own.
  const aliases = readableAliases([
    ...dimensions.map(([, field]) => field),
    metric,
  ]);
  const alias = (index: number) => {
    const name = aliases[index];
    if (name === undefined)
      throw new Error(`The map has no output name for field ${String(index)}.`);
    return name;
  };
  const fields = Object.fromEntries([
    ...dimensions.map(([role], index) => [role, alias(index)]),
    ["value", alias(dimensions.length)],
  ]) as MapFields;
  // A point with no place cannot be drawn: the query leaves it out, so the
  // table in a Markdown export and the map list the same points.
  const placed = [latitude, longitude].map((field) => `${field} is not null`);
  const filter = ` filters { ${[...(options.date === null ? [] : [rangeFilter(options.date, options.range)]), ...placed].join(", ")} }`;
  return {
    aql: `explore { dimensions { ${dimensions.map(([, field], index) => `${alias(index)}: ${field}`).join(", ")} } measures { ${fields.value}: ${metric} }${filter} sorts { ${fields.value} desc nulls last, ${fields.key} asc } }`,
    fields,
    limit: mapPointLimit(options.anonymous === true) + 1,
    page_size: 1000,
  };
}

/**
 * What a map's points are made of (`mix`): the dimension that splits its first
 * metric, what the choice is called, and the least difference that stands out.
 * Null when it names none.
 */
export function mapMixOf(
  inputs: Readonly<Record<string, unknown>>,
): { by: string; label: string; atLeast: number } | null {
  const mix = inputs.mix;
  if (typeof mix !== "object" || mix === null || Array.isArray(mix))
    return null;
  const { by, label, at_least } = mix as Record<string, unknown>;
  // It reaches AQL, so it is a plain `model.field`, as the catalog writes it.
  if (typeof by !== "string" || !FIGURE_FIELD.test(by)) return null;
  return {
    by,
    label: typeof label === "string" ? label : "Stands out for",
    // Points of share, as the reader sees them.
    atLeast: (typeof at_least === "number" ? at_least : 3) / 100,
  };
}

/**
 * The metric that says how much each of a map's points rests on (`count`), such
 * as orders, and the least of it before a rate, an average or a mix is shown.
 * Null when the map names none.
 */
export function mapCountOf(inputs: Readonly<Record<string, unknown>>): {
  metric: { dataset: string; metric: string };
  label: string;
  atLeast: number;
} | null {
  const count = inputs.count;
  if (typeof count !== "object" || count === null || Array.isArray(count))
    return null;
  const { metric, label, at_least } = count as Record<string, unknown>;
  // The page catalog names a metric with its dataset.
  if (typeof metric !== "object" || metric === null) return null;
  const { dataset, metric: name } = metric as Record<string, unknown>;
  if (
    typeof dataset !== "string" ||
    typeof name !== "string" ||
    typeof label !== "string"
  )
    return null;
  return {
    metric: { dataset, metric: name },
    label,
    atLeast: typeof at_least === "number" ? at_least : 30,
  };
}

/** The most rows a map's mix reads: a point and a value of the split each. */
export const MAP_MIX_ROWS = 10_000;

/**
 * A map's mix: the points' query split once more, by the mix's dimension, so
 * each point's parts can be set against those of all points together.
 */
export function mapMixQuery(
  inputs: Readonly<Record<string, unknown>>,
  metric: string,
  options: { date: string | null; range: Range; anonymous?: boolean },
): (NonNullable<ReturnType<typeof mapQuery>> & { by: string }) | null {
  const mix = mapMixOf(inputs);
  if (mix === null) return null;
  // The split takes the category's place in the query, and its name in the answer.
  const built = mapQuery({ ...inputs, category: mix.by }, metric, options);
  const by = built?.fields.category;
  if (built === null || by === undefined) return null;
  const most = options.anonymous === true ? mapPointLimit(true) : MAP_MIX_ROWS;
  return { ...built, by, limit: most + 1 };
}

/**
 * A map's photos: each point's key beside its `image` dimension, in the map's
 * own dataset. The caller narrows it to the points its list shows, so a photo
 * is read only once someone looks at it. Null when the block names no image.
 */
export function mapPhotosQuery(
  inputs: Readonly<Record<string, unknown>>,
): { aql: string; key: string; image: string; field: string } | null {
  const { points, image } = inputs;
  if (typeof points !== "string" || typeof image !== "string") return null;
  return {
    aql: `explore { dimensions { point: ${points}, photo: ${image} } }`,
    key: "point",
    image: "photo",
    field: points,
  };
}

/**
 * A pivot's parts for one metric: its cells, and with totals on its row,
 * column and grand totals. A total is a query of its own, never a sum of
 * cells, since a metric need not add up.
 */
export type PivotPart = "cells" | "rows" | "columns" | "grand";

/** A pivot shows this many column values and row values at most; its CSV keeps every cell. */
export const PIVOT_MAX_COLUMNS = 30;
export const PIVOT_MAX_ROWS = 200;

/** The row and column values a pivot's grid shows, declared ones first, cut to its caps. */
export const pivotShown = (
  rows: readonly string[],
  columns: readonly string[],
  order: {
    rows?: readonly string[] | undefined;
    columns?: readonly string[] | undefined;
  } = {},
) => {
  // The project's `value_order` goes first and the rest stay as they came.
  const shown = (
    values: readonly string[],
    declared: readonly string[] | undefined,
    cap: number,
  ) => [...values].sort(byValueOrder(declared, () => 0)).slice(0, cap);
  return {
    rows: shown(rows, order.rows, PIVOT_MAX_ROWS),
    columns: shown(columns, order.columns, PIVOT_MAX_COLUMNS),
  };
};

/** A pivot as the page catalog resolves it: two `model.field` dimensions and its metrics. */
export type Pivot = {
  rows: string;
  columns: string;
  /** Each with its short name, when the metric has one. */
  metrics: { metric: string; dataset: string; label?: string }[];
  /** The block's own `dataset`, which the page catalog sets when one dataset answers it. */
  dataset: string | null;
  totals: boolean;
  heat: boolean;
};

const PIVOT_DIMENSION = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/u;
const PIVOT_NAME = /^[a-z][a-z0-9_]*$/u;

/** A pivot block's inputs, or null when a dimension or metric is not a plain name. */
export function pivotOf(
  inputs: Readonly<Record<string, unknown>>,
): Pivot | null {
  const { rows, columns, dataset } = inputs;
  if (
    typeof rows !== "string" ||
    typeof columns !== "string" ||
    !PIVOT_DIMENSION.test(rows) ||
    !PIVOT_DIMENSION.test(columns)
  )
    return null;
  const listed: unknown[] = Array.isArray(inputs.metrics) ? inputs.metrics : [];
  const metrics = listed.flatMap((value) => {
    const ref = inputsOf(value);
    return typeof ref.metric === "string" &&
      typeof ref.dataset === "string" &&
      PIVOT_NAME.test(ref.metric)
      ? [
          {
            metric: ref.metric,
            dataset: ref.dataset,
            ...(typeof ref.label === "string" && { label: ref.label }),
          },
        ]
      : [];
  });
  if (metrics.length === 0 || metrics.length !== listed.length) return null;
  return {
    rows,
    columns,
    metrics,
    dataset: typeof dataset === "string" ? dataset : null,
    totals: inputs.totals === true,
    heat: inputs.heat !== false,
  };
}

/**
 * The one dataset a pivot reads: its own `dataset`, else the dataset every
 * metric names. Null when its metrics name several and it names none: the
 * pivot never guesses, and `mb check` refuses it (`pages.pivot_dataset`).
 */
export function pivotDataset(pivot: Pivot): string | null {
  if (pivot.dataset !== null) return pivot.dataset;
  const named = new Set(pivot.metrics.map((ref) => ref.dataset));
  return named.size === 1 ? ([...named][0] ?? null) : null;
}

/** The parts each of a pivot's metrics reads, cells first. */
export const pivotParts = (pivot: Pick<Pivot, "totals">): PivotPart[] =>
  pivot.totals ? ["cells", "rows", "columns", "grand"] : ["cells"];

/**
 * Whether the page read answers a pivot's metric at `index`. The pivot opens
 * on its first metric the reader is not withheld from, and the reader's pick
 * lives only in the browser, so the read plans that one alone; another reads
 * once it is picked, as a trend's other tabs do. `withheld` holds the
 * indexes whose parts the read refused as withheld.
 */
export const pivotMetricPlanned = (
  index: number,
  withheld: ReadonlySet<number> = new Set(),
) => {
  let opens = 0;
  while (withheld.has(opens)) opens += 1;
  return index === opens;
};

/**
 * The output names of a pivot's rows (`r`), columns (`c`) and value (`v`):
 * each field's own last name part, so the CSV download heads its columns
 * with words, as a table's does.
 */
export function pivotAliases(
  pivot: Pick<Pivot, "rows" | "columns">,
  metric: string,
): { r: string; c: string; v: string } {
  const [r = "row", c = "column", v = "value"] = readableAliases([
    pivot.rows,
    pivot.columns,
    metric,
  ]);
  return { r, c, v };
}

/** The text a row or column heading reads: its value, or "No value" when it has none. */
export const pivotLabel = (value: unknown) =>
  value === null || value === undefined || value === ""
    ? "No value"
    : typeof value === "string"
      ? value
      : typeof value === "number" || typeof value === "boolean"
        ? String(value)
        : JSON.stringify(value);

/**
 * A pivot value as the screen and the Markdown write it: a number through the
 * metric's format, anything else, such as text or a date, as its text, and
 * nothing as empty.
 */
export const pivotText = (
  value: unknown,
  format: string | null,
  brand: NumberBrand,
): string => {
  if (value === null || value === undefined) return "";
  if (typeof value === "number" && Number.isFinite(value))
    return formatValue(value, format, brand);
  if (typeof value === "string" && isDecimal(value))
    return formatValue(value, format, brand);
  return pivotLabel(value);
};

/**
 * A field's last name part in words: the heading of a pivot's axes and of a
 * table's columns, where a record column is `record:<type>`.
 */
export const pivotHeading = (name: string) =>
  sentence(name.split(/[.:]/).at(-1) ?? name);

/**
 * The cells of a cut answer without its last row, which the cut may have left
 * partial. The answer is sorted by row; when that row is the only one, all the
 * cells are kept so the grid is never empty.
 */
export function pivotWholeRows<T extends { r?: unknown }>(cells: T[]): T[] {
  const last = pivotLabel(cells[cells.length - 1]?.r);
  const whole = cells.filter((cell) => pivotLabel(cell.r) !== last);
  return whole.length > 0 ? whole : cells;
}

/** The most cells a pivot reads; its CSV and the grid's source stop here. */
export const PIVOT_MAX_CELLS = 50_000;

/**
 * The public demo refuses any answer over 1 MiB, so an anonymous viewer reads
 * this many cells of a pivot and is told it is cut, as a table's rows are
 * (`ANONYMOUS_TABLE_ROWS`).
 */
export const ANONYMOUS_PIVOT_CELLS = 2_000;

/**
 * One part of a pivot's metric: the cells by rows and columns, or a total by
 * one of them or by neither, over the metric's values date when it has one.
 * Output names come from `pivotAliases`.
 */
export function pivotQuery(
  pivot: Pick<Pivot, "rows" | "columns">,
  metric: string,
  date: string | null,
  range: Range,
  part: PivotPart,
  options: { anonymous?: boolean } = {},
): { aql: string; limit: number; page_size: number } {
  const alias = pivotAliases(pivot, metric);
  const dimensions = {
    cells: [`${alias.r}: ${pivot.rows}`, `${alias.c}: ${pivot.columns}`],
    rows: [`${alias.r}: ${pivot.rows}`],
    columns: [`${alias.c}: ${pivot.columns}`],
    grand: [],
  }[part];
  const sorts = dimensions.map((entry) => `${entry.split(":")[0] ?? ""} asc`);
  const aql = [
    "explore {",
    ...(dimensions.length ? [`dimensions { ${dimensions.join(", ")} }`] : []),
    `measures { ${alias.v}: ${metric} }`,
    ...(date === null ? [] : [`filters { ${rangeFilter(date, range)} }`]),
    ...(sorts.length ? [`sorts { ${sorts.join(", ")} }`] : []),
    "}",
  ].join(" ");
  // A grid past its caps still downloads, so the cells read up to the same
  // bound as a table; the browser pages through only what the grid shows.
  return {
    aql,
    // One cell past the cap tells a cut pivot from one that fits.
    limit:
      part === "grand"
        ? 1
        : options.anonymous
          ? ANONYMOUS_PIVOT_CELLS + 1
          : PIVOT_MAX_CELLS,
    page_size: 1000,
  };
}
