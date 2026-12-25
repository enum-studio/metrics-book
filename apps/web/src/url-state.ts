import type { SearchSchemaInput } from "@tanstack/react-router";
import {
  ALERT_METRIC,
  alertRuleStarter,
  type AlertRuleStarter,
} from "./settings/alert-rule-starters";
import { isSecretArea, type SecretArea } from "./settings/secret-areas";

/**
 * Each screen's state in its URL, so a link opens what the sender saw. A link
 * may leave any key out; a value a person mistyped reads as the default. The
 * router hands these whatever the address held (it parses `?up=2` as 2 and
 * `?metrics=true` as true), so each value is read as unknown; the marker
 * tells the router a link's search is this input, not the parsed state.
 */
type Input<T> = { [K in keyof T]?: unknown } & SearchSchemaInput;

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value !== ""
    ? value
    : typeof value === "number"
      ? String(value)
      : undefined;

const oneOf =
  <T extends string>(allowed: readonly T[], otherwise: T) =>
  (value: unknown): T =>
    allowed.find((each) => each === value) ?? otherwise;

/** Lineage's depth each way: 0 to 5, 1 unless the URL says otherwise. */
const depth = (value: unknown): number =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= 0 &&
  value <= 5
    ? value
    : 1;

export const LINEAGE_LEVELS = ["models", "columns"] as const;
export const USAGE_RANGES = ["24h", "7d", "31d"] as const;
/** What the Ops load chart shows. Absent from the URL means CPU. */
export const USAGE_MEASURES = ["cpu", "memory", "disk", "queries"] as const;

export type SearchState = {
  q: string;
  type?:
    | "name"
    | "block"
    | "report"
    | "metric"
    | "term"
    | "dataset"
    | "field"
    | "model";
};
export const MODEL_VIEWS = [
  "documentation",
  "columns",
  "tests",
  "sql",
  "preview",
  "lineage",
] as const;
export type ModelView = (typeof MODEL_VIEWS)[number];
export type LineageState = {
  view?: ModelView;
  /** The Quality tab, which sits after the views on a model or raw table. */
  tab?: "quality";
  compare?: string;
  up: number;
  down: number;
  metrics: boolean;
  level: (typeof LINEAGE_LEVELS)[number];
};
/** The Values tab: a key left out means the metric's own default from metric_values.yml. */
export type ValuesState = {
  period?: string;
  grain?: string;
  breakdown?: string;
  member?: string;
  compare?: boolean;
  lines?: boolean;
};
export type CatalogState = { area?: string };
/** The home: the team the sidebar's switcher chose, so a link opens the same team. */
export type HomeState = { team?: string };
export const curationSearch = (search: Input<{ team?: string }>) => ({
  team: text(search.team),
});
export const DATA_SOURCE_VIEWS = ["overview", "resources", "history"] as const;
export type DataSourceView = (typeof DATA_SOURCE_VIEWS)[number];
export const DATA_SOURCE_VIEW_LABELS = {
  overview: "Overview",
  resources: "Resources",
  history: "Load history",
} satisfies Record<DataSourceView, string>;
/**
 * A pipeline's tab is `tab`, and `only=failed` narrows Load history to failed
 * runs. `view` is the older key for the tab, still read from bookmarks, the
 * sidebar and lineage links; `tab` wins when both are set.
 */
export type DataSourceState = {
  tab?: DataSourceView;
  view?: DataSourceView;
  only?: "failed";
};
const dataSourceTab = (value: unknown) =>
  value === "resources" || value === "history" ? value : undefined;
export const dataSourceSearch = (
  search: Input<DataSourceState>,
): DataSourceState => {
  const tab = dataSourceTab(search.tab);
  const view = dataSourceTab(search.view);
  return {
    ...(tab && { tab }),
    ...(view && { view }),
    ...(search.only === "failed" && { only: "failed" as const }),
  };
};
/** The period the data sources look at: today unless the address says another. */
export const SOURCE_PERIODS = ["yesterday", "7d", "30d", "day"] as const;
export type SourcePeriodKey = (typeof SOURCE_PERIODS)[number];
export type SourcesState = { period?: SourcePeriodKey; day?: string };
export const sourcesSearch = (search: Input<SourcesState>): SourcesState => {
  const day =
    typeof search.day === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(search.day)
      ? search.day
      : undefined;
  const period = SOURCE_PERIODS.find((entry) => entry === search.period);
  if (period === "day" || (period === undefined && day))
    return day ? { period: "day", day } : {};
  return period ? { period } : {};
};
/** Reverse ETL groups its syncs by state unless the URL says by destination. */
export type ReverseEtlIndexState = { by?: "destination" };
export const reverseEtlIndexSearch = (
  search: Input<ReverseEtlIndexState>,
): ReverseEtlIndexState =>
  search.by === "destination" ? { by: "destination" } : {};
export const REVERSE_ETL_VIEWS = ["overview", "mapping", "history"] as const;
export type ReverseEtlView = (typeof REVERSE_ETL_VIEWS)[number];
export const REVERSE_ETL_VIEW_LABELS = {
  overview: "Overview",
  mapping: "Field mapping",
  history: "Delivery history",
} satisfies Record<ReverseEtlView, string>;
export type ReverseEtlState = { view?: ReverseEtlView };
export const reverseEtlSearch = (
  search: Input<ReverseEtlState>,
): ReverseEtlState =>
  search.view === "mapping" || search.view === "history"
    ? { view: search.view }
    : {};
/** A report's tabs in the catalog, in order. Absent from the URL means the report itself. */
export const REPORT_TABS = ["report", "reads", "definition"] as const;
export type ReportTab = (typeof REPORT_TABS)[number];
export type ReportState = { tab?: Exclude<ReportTab, "report"> };
export type UsageState = {
  range: (typeof USAGE_RANGES)[number];
  measure?: Exclude<(typeof USAGE_MEASURES)[number], "cpu">;
};

export type AlertRulesState = {
  metric?: string;
  starter?: AlertRuleStarter;
  /** One alert opened, by the rule name its notifications carry. */
  alert?: string;
  /** The first day of the period it opens on, as its notification names it. */
  period?: string;
};
/** A rule name as notifications carry it: personal_…, team_… or a project rule's. */
const ALERT_NAME = /^[a-z0-9][a-z0-9_-]{0,199}$/u;
/** A real calendar day, written YYYY-MM-DD. */
const calendarDay = (value: unknown): string | undefined =>
  typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}$/u.test(value) &&
  !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) &&
  new Date(`${value}T00:00:00Z`).toISOString().startsWith(value)
    ? value
    : undefined;
export const alertRulesSearch = (
  search: Input<AlertRulesState>,
): AlertRulesState => {
  const metric = search.metric;
  const starter = alertRuleStarter(search.starter)?.id;
  const alert =
    typeof search.alert === "string" && ALERT_NAME.test(search.alert)
      ? search.alert
      : undefined;
  return {
    ...(typeof metric === "string" &&
    metric.length <= 1024 &&
    ALERT_METRIC.test(metric)
      ? { metric }
      : {}),
    ...(starter && { starter }),
    // Named even when dropped: the router keeps the address's own value under
    // a key this answer leaves out.
    alert,
    period: alert ? calendarDay(search.period) : undefined,
  };
};

/** The Secrets page's type filter. No name and no search text ever joins it. */
export type SecretsState = { type?: SecretArea };
export const secretsSearch = (search: Input<SecretsState>): SecretsState =>
  isSecretArea(search.type) ? { type: search.type } : {};

export const searchSearch = (search: Input<SearchState>): SearchState => {
  const type = (
    [
      "name",
      "block",
      "report",
      "metric",
      "term",
      "dataset",
      "field",
      "model",
    ] as const
  ).find((type) => type === search.type);
  return { q: text(search.q) ?? "", ...(type === undefined ? {} : { type }) };
};

export const lineageSearch = (search: Input<LineageState>): LineageState => ({
  ...(MODEL_VIEWS.some((view) => view === search.view)
    ? { view: oneOf(MODEL_VIEWS, "documentation")(search.view) }
    : {}),
  compare:
    typeof search.compare === "string" && search.compare !== ""
      ? search.compare
      : undefined,
  up: depth(search.up),
  down: depth(search.down),
  metrics: search.metrics === true,
  level: oneOf(LINEAGE_LEVELS, "models")(search.level),
  ...(search.tab === "quality" ? { tab: "quality" as const } : {}),
});

/** A metric's overview: absent means Overview, `quality` the Quality tab. */
export type MetricState = { tab?: "quality" };
export const metricSearch = (search: Input<MetricState>): MetricState =>
  search.tab === "quality" ? { tab: "quality" } : {};

/** The Quality page: its chart's lines and who fixes the gaps it lists. */
export const QUALITY_WHO = ["git", "app", "measured"] as const;
export type QualityWho = (typeof QUALITY_WHO)[number];
export type QualityState = { chart?: "types"; who?: QualityWho };
export const qualitySearch = (search: Input<QualityState>): QualityState => {
  const who = QUALITY_WHO.find((each) => each === search.who);
  return {
    ...(search.chart === "types" ? { chart: "types" as const } : {}),
    ...(who === undefined ? {} : { who }),
  };
};

export const valuesSearch = (search: Input<ValuesState>): ValuesState => ({
  period: text(search.period),
  grain: text(search.grain),
  breakdown: text(search.breakdown),
  member: text(search.member),
  compare: typeof search.compare === "boolean" ? search.compare : undefined,
  ...(typeof search.lines === "boolean" ? { lines: search.lines } : {}),
});

export const catalogSearch = (search: Input<CatalogState>): CatalogState => ({
  ...(typeof search.area === "string" && search.area !== ""
    ? { area: search.area }
    : {}),
});
/** The metrics and terms lists: the open folder and the words typed. */
export type ListState = CatalogState & { q?: string };
export const listSearch = (search: Input<ListState>): ListState => {
  const q = text(search.q)?.trim();
  return {
    ...catalogSearch(search),
    ...(q && q.length <= 200 ? { q } : {}),
  };
};
export const homeSearch = (search: Input<HomeState>): HomeState =>
  text(search.team) === undefined ? {} : { team: text(search.team) };
export const reportSearch = (search: Input<ReportState>): ReportState =>
  search.tab === "reads" || search.tab === "definition"
    ? { tab: search.tab }
    : {};

export const QUESTION_TABS = ["you", "mine", "open", "all"] as const;
export type QuestionsState = { tab: (typeof QUESTION_TABS)[number] };
export const questionsSearch = (
  search: Input<QuestionsState>,
): QuestionsState => ({ tab: oneOf(QUESTION_TABS, "you")(search.tab) });

/**
 * The Sent page's tab: a person's own sends, or everyone's. Absent, none was
 * chosen, and the page decides which it opens on.
 */
export type SentState = { show?: "mine" | "everyone" };
export const sentSearch = (search: Input<SentState>): SentState =>
  search.show === "mine" || search.show === "everyone"
    ? { show: search.show }
    : {};

/** The Saved page's open folder: `all` (absent), `pinned` or a folder id. */
export type SavedPageState = { folder?: string };
export const savedPageSearch = (
  search: Input<SavedPageState>,
): SavedPageState => {
  const folder = text(search.folder);
  return folder === undefined || folder === "all" ? {} : { folder };
};

export const usageSearch = (search: Input<UsageState>): UsageState => {
  const measure = oneOf(USAGE_MEASURES, "cpu")(search.measure);
  return {
    range: oneOf(USAGE_RANGES, "24h")(search.range),
    ...(measure === "cpu" ? {} : { measure }),
  };
};

/** The dataset page's tabs, in order. Absent from the URL means overview. */
export const DATASET_TABS = [
  "overview",
  "fields",
  "access",
  "quality",
] as const;
export type DatasetTab = (typeof DATASET_TABS)[number];

/**
 * The table selected on a dataset's diagram, whose full field list shows
 * below it. A link made before the key was `table` says `model`.
 */
export type DatasetState = { table?: string };
export const datasetSearch = (
  search: Input<DatasetState & { model?: string }>,
): DatasetState => {
  const table = text(search.table) ?? text(search.model);
  return table === undefined ? {} : { table };
};

/**
 * A page's filter bar: one key per filter of shell.yml, so any key stays. Each
 * holds text or a list of text; anything else in the address is dropped. An
 * empty text stays: `country=` is a dimension whose default was cleared.
 */
export const pagesSearch = (
  search: Record<string, unknown>,
): Record<string, string | string[]> => {
  const kept: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(search)) {
    const one = text(value);
    const many = Array.isArray(value)
      ? value.map(text).filter((each) => each !== undefined)
      : [];
    if (one !== undefined) kept[key] = one;
    else if (many.length > 0) kept[key] = many;
    else if (value === "") kept[key] = "";
  }
  return kept;
};

/**
 * The page filters a link to another page carries. A block's own choices
 * (`trend.net_sales.grain`, `table.orders.country.by`) name a block of the
 * page they were made on, so they stay there.
 */
export const otherPageSearch = (search: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(pagesSearch(search)).filter(
      ([key]) => !/^(?:trend|table)\./u.test(key),
    ),
  );

/** An area page of the Metrics Book: the page filters, plus `show=all` to lift the tier cut. */
export const bookAreaSearch = (
  search: Record<string, unknown>,
): Record<string, string | string[]> & { show?: "all" } => {
  const { show, ...rest } = pagesSearch(search);
  return show === "all" ? { ...rest, show } : rest;
};

/** dbt models: the open folder, the search across the project and one health filter. */
export const MODEL_FILTERS = ["failing", "not_built", "undocumented"] as const;
export type ModelFilter = (typeof MODEL_FILTERS)[number];
export type ModelsState = { path?: string; q?: string; only?: ModelFilter };
export const modelsSearch = (search: Input<ModelsState>): ModelsState => {
  const path = text(search.path)?.replace(/^\/+|\/+$/gu, "");
  const q = text(search.q)?.trim();
  const only = MODEL_FILTERS.find((each) => each === search.only);
  return {
    ...(path && path.length <= 512 && { path }),
    ...(q && q.length <= 200 && { q }),
    ...(only && { only }),
  };
};
