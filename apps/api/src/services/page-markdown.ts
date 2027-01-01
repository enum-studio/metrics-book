import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  metricLinks,
  metricLinkWords,
  namedReferences,
  percentFormat,
  valueDescription,
  valueName,
  type NumberBrand,
} from "@metrics-book/charts";
import {
  waterfallOf,
  waterfallRanges,
  waterfallRequests,
  waterfallRows,
  waterfallValue,
  waterfallFormats,
  waterfallChange,
} from "@metrics-book/charts/waterfall";
import {
  filtersOfBlock,
  metricsOfBlock,
} from "@metrics-book/charts/drawn-refs";
import {
  filtersFor,
  guideRanges,
  lastCompleteDay,
  metricKey,
  pageFilters,
  plansWait,
  rangeFilter,
  tableSplitKeys,
  tableSplitsOf,
  trendComparisonName,
  trendGrain,
  coveredDays,
  unfinishedWords,
  trendRanges,
  type FilterSearch,
  type PageFilters,
  type Range,
} from "@metrics-book/charts/page-filters";
import {
  appliesNotText,
  appliesWhen,
  type AppliesWhen,
  fieldRulesOut,
  HEADER_BLOCK,
  headerDimensions,
  headerLabel,
  headerQuery,
  mapDataset,
  mapHeatOf,
  mapHeatQuery,
  mapQuery,
} from "@metrics-book/charts/page-queries";
import {
  columnsOf,
  figureAql,
  figureFilter,
  figureMetric,
  figureOf,
  scalarAql,
  scalarsAql,
  seriesAql,
  tableSortColumn,
  type FigureFilter,
} from "@metrics-book/charts/page-queries";
import {
  bottomLine,
  ratioChange,
  statementChange,
  statementColumnsAql,
  statementCompares,
  statementGrain,
  statementGroups,
  statementLines,
  statementShare,
  statementSteps,
  statementValues,
} from "@metrics-book/charts/profit-and-loss";
import {
  joinTableRows,
  orderTableRows,
  checkTableJoinKeys,
  unappliedTableSplit,
  pageDates,
  tableColumnsQuery,
  tableComparison,
  tableDataset,
  passOverHidden,
  tableDatasetOrder,
  tableDatesText,
  TableJoinError,
  tableLabel,
  tableRowUnion,
  tableParts,
  tableQuery,
  tableWaiting,
  tableWithout,
  tableRecordKey,
  tableRowsFilter,
  tableRowsRefused,
  tableText,
  tableTotal,
  tableTotalChanges,
  tableTotalLabel,
  tableTotalQuery,
  tableTotals as totalsOver,
  withTableChanges,
  type TableColumn,
  type TablePart,
} from "@metrics-book/charts/page-queries";
import {
  ANONYMOUS_ANSWER_BYTES,
  ANONYMOUS_PAGE_DEADLINE_MS,
  demoRefusal,
  demoResultTooLarge,
} from "../http/anonymous-refusals.js";
import {
  breakdownAql,
  breakdownGroups,
  breakdownLabel,
  breakdownUnsplit,
  pivotAliases,
  pivotDataset,
  pivotHeading,
  pivotLabel,
  pivotText,
  pivotWholeRows,
  pivotOf,
  pivotQuery,
  pivotShown,
  tilesBreakDown,
  tilesUndated,
  undatedScalarAql,
  type PivotPart,
} from "@metrics-book/charts/page-queries";
import {
  BREAKDOWN_PARTS,
  checkTableRowKeys,
  firstParts,
  openRowsPrefix,
  partsKey,
  partsText,
  rowIsOpen,
  tableBreakdown,
  tableBreakdownQueries,
  tablePartsNotes,
  tablePartsWhole,
  tableRowParts,
  tableRowsStand,
  type PartsGap,
  type TableBreakdown,
} from "@metrics-book/charts/table-breakdown";
import type { CatalogBlock } from "../access/page-catalog.js";
import type { TableOpenRows } from "./block-choices.js";
import type { Principal } from "../access/principal.js";
import { linkTo } from "./links.js";
import type { Ui } from "./ui.js";
import { refuseOtherCurrency } from "./page-filter-refusals.js";
import { refuseMissingValues } from "./page-filter-values.js";
import type { GuideJob, GuideSection, PageAnswer } from "./pages.js";
import type { QueryAnswer, QueryService } from "./query.js";
import { ALERTS_PART } from "./alert-names.js";
import type { PageRead } from "./page-read.js";
import type { Logger } from "../log.js";
import { answerApart } from "./apart-answer.js";
import { unstoredQuery } from "./query-unstored.js";
import { LINEAGE_UNTAGGED } from "./lineage-untagged.js";
import { notInTheFile, viewNotInTheFile } from "./live-files.js";
import { blockMarkdown } from "./page-markdown-words.js";
import { MAP_CREDITS } from "./map-tiles.js";
import { unappliedFigures } from "./page-unapplied.js";
import { ServiceError } from "./service-error.js";
import type { CatalogService } from "./catalog.js";
import type { RecordAnswer, RecordService } from "./records.js";
import type { AlertService, createAlertService } from "./alerts.js";
import type { DatasetAnswer, MetricAnswer } from "./catalog-shapes.js";
import type { AreaAnswer, BookAnswer } from "./book.js";
import {
  explainBridge,
  explainDrivers,
  type ExplainReaders,
  MAX_LINES,
  rangeValueAql,
  readValue,
} from "./metric-explain.js";

type AlertAnswer = Awaited<ReturnType<AlertService["evaluate"]>>[number];

/** A cell this file sets in bold or italics: a class, so no data can be one. */
class Emphasis {
  readonly markdown: string;
  constructor(mark: "*" | "**", text: string) {
    this.markdown = `${mark}${cell(text)}${mark}`;
  }
}
const oneLine = (text: string) => text.replaceAll(/[\r\n]+/g, " ");
/**
 * Text as Markdown that reads as exactly that text: no value of the data, a
 * name or a label may format the file, hide an address behind a link or add a
 * table column. A bare address stays as it is, and a viewer may link it.
 * An underscore inside a word and a lone ampersand format nothing, so a column
 * name stays the name a query takes.
 */
const cell = (value: unknown): string => {
  if (value === null || value === undefined) return "";
  if (value instanceof Emphasis) return value.markdown;
  return oneLine(
    typeof value === "string" ? value : JSON.stringify(value),
  ).replaceAll(
    /[\\`*~[\]<>|]|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])|&(?=#?[\p{L}\p{N}]+;)|(?<=^|\s)#(?=#*\s*$)/gu,
    "\\$&",
  );
};
/** The same where the text opens a line, which a heading or a list also does. */
const lineStart = (value: unknown): string =>
  cell(value)
    .trim()
    .replace(/^(\d*)(?=[#+\-=.)])/u, "$1\\");
/** A value in a code span, where a backslash is a character of the value. */
const code = (value: string): string => {
  const text = oneLine(value);
  if (text === "") return "an empty value";
  const runs = (text.match(/`+/gu) ?? []).map((run) => run.length);
  const fence = "`".repeat(Math.max(0, ...runs) + 1);
  // Markdown drops one space at each end, unless the text is spaces alone.
  const pad = /^[` ]|[` ]$/u.test(text) && text.trim() !== "" ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
};
const recordKey = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  )
    return String(value);
  throw new Error("A record table key must be a scalar value.");
};
const prose = (value: unknown): string => {
  if (typeof value !== "string")
    throw new Error("A page prose input is not text");
  return value;
};
const markdownRow = (row: readonly unknown[]) =>
  `| ${row.map(cell).join(" | ")} |`;
export const markdownTable = (
  headers: readonly unknown[],
  rows: readonly (readonly unknown[])[],
) => [headers, headers.map(() => "---"), ...rows].map(markdownRow).join("\n");

type Definition = { key: string; definition: string | null };

/** A change as text: one decimal of a percent, or empty without a comparison. One that rounds to zero reads "0.0%", never "-0.0%". */
export const changeText = (current: unknown, prior: unknown) => {
  if (
    current === null ||
    current === undefined ||
    prior === null ||
    prior === undefined ||
    Number(prior) === 0
  )
    return "";
  const percent =
    ((Number(current) - Number(prior)) / Math.abs(Number(prior))) * 100;
  const text = percent.toFixed(1);
  return `${Number(text) === 0 ? "0.0" : text}%`;
};
const share = (value: number | null) =>
  value === null ? "" : ` (${(value * 100).toFixed(1)}%)`;
const minutes = (value: number | null) =>
  value === null ? "" : `, ${String(Math.max(1, Math.round(value)))} min`;
const fetchPath = (path: string) => `get_page("${path}")`;
/** ", now 12.5, change 3.0%" for a metric with a value, else nothing. */
const valueText = (metric: {
  value: string | null;
  comparison: string | null;
}) => {
  if (metric.value === null) return "";
  const change = changeText(metric.value, metric.comparison);
  return `, now ${cell(metric.value)}${change ? `, change ${change}` : ""}`;
};
/** The dates the values read, and a note when the cap left values out. */
const periodText = (answer: {
  period?: BookAnswer["period"];
  values_truncated?: boolean;
}) =>
  answer.period === undefined
    ? ""
    : `Values: ${answer.period.from} to ${answer.period.to}${answer.period.comparison_from === null ? "" : `, change against ${answer.period.comparison_from} to ${String(answer.period.comparison_to)}`}.${answer.values_truncated ? " Some values were not read: the answer reads at most 20 datasets." : ""}`;
type Unperiodized<T> = Omit<T, "period" | "values_truncated" | "values_read"> &
  Partial<Pick<BookAnswer, "period" | "values_truncated">>;

/** get_page("book"): the start guide, then the areas, then the other guides, each a path to fetch. */
export function renderBookMarkdown(book: Unperiodized<BookAnswer>) {
  const [start, ...others] = book.guides;
  const guide = (entry: BookAnswer["guides"][number]) =>
    `- ${entry.title}: ${entry.subtitle}${entry.headline === null || entry.headline.value === null ? "" : ` Headline: \`${entry.headline.dataset}.${entry.headline.metric}\`${valueText(entry.headline)}.`} Read it with ${fetchPath(entry.path)}${minutes(entry.reading_minutes)}.`;
  return (
    [
      "# Metrics Book",
      "The guides explain how the business works and how its metrics relate. Read the start guide first, then the area your question belongs to.",
      periodText(book),
      ...(start ? ["## Start guide", guide(start)] : []),
      ...(book.areas.length
        ? [
            "## Areas",
            book.areas
              .map(
                (area) =>
                  `- ${area.label}: ${area.line ?? ""} Question: ${area.question}${area.headline.length ? ` Headline: ${area.headline.map((metric) => `${metric.label ?? metric.metric} (\`${metric.dataset}.${metric.metric}\`${valueText(metric)})`).join(", ")}.` : ""} ${String(area.metric_count)} metrics. Read it with ${fetchPath(`book/areas/${area.name}`)}${minutes(area.reading_minutes)}.`,
              )
              .join("\n"),
          ]
        : []),
      ...(others.length
        ? ["## Other guides", others.map(guide).join("\n")]
        : []),
    ]
      .filter(Boolean)
      .join("\n\n") + "\n"
  );
}

/**
 * get_page("guides"): the Guides tree as the shell lists it for this reader,
 * each guide a path to fetch; a job names its in-app address only while the
 * pages section is served (`inApp`). The Metrics Book section points at
 * get_page("book") for the business guides and areas.
 */
export function renderGuidesMarkdown(
  sections: readonly GuideSection[],
  jobs: readonly GuideJob[],
  inApp: boolean,
) {
  return (
    [
      "# Guides",
      "Guides show a person how to use this app, screen by screen. Before you explain to a person how to do something in the app, read the guide for that screen.",
      ...(sections.length === 0 ? ["No guide is listed for you."] : []),
      ...sections.flatMap((section) => [
        `## ${section.title}`,
        ...(section.key === "book"
          ? [
              `The business guides and areas are read with ${fetchPath("book")}${section.pages.length > 0 ? "; these guides explain how to read the Metrics Book" : ""}.`,
            ]
          : []),
        section.pages
          .map(
            (entry) =>
              `- ${entry.title}: ${entry.subtitle}${entry.screens.length ? ` Screens: ${entry.screens.map((screen) => code(screen)).join(", ")}.` : ""} Read it with ${fetchPath(entry.path)}${minutes(entry.reading_minutes)}.`,
          )
          .join("\n"),
      ]),
      ...(jobs.length === 0
        ? []
        : [
            "## Common jobs",
            jobs
              .map(
                (job) =>
                  `- ${job.title}: ${job.line} Read it with ${fetchPath(job.path)}${inApp ? `; in the app it opens at \`/pages/${job.path}#${job.anchor}\`` : ""}.`,
              )
              .join("\n"),
          ]),
    ]
      .filter(Boolean)
      .join("\n\n") + "\n"
  );
}

/** get_page("book/areas/<area>"): its question, its sum, and its metrics by tier, critical first. */
export function renderAreaMarkdown(area: Unperiodized<AreaAnswer>) {
  const sum = area.sum;
  const sumValue = sum === null ? "" : valueText(sum.metric).slice(2);
  return (
    [
      `# ${area.label}`,
      area.line ?? "",
      `Question: ${area.question}`,
      area.owner ? `Steered by: ${area.owner}.` : "",
      periodText(area),
      ...(sum
        ? [
            "## Where it sits",
            `${sum.terms
              .map((term, index) =>
                term.visible
                  ? `${term.sign === -1 ? "- " : index ? "+ " : ""}${term.label}`
                  : "Not visible to you",
              )
              .join(
                " ",
              )} = ${sum.metric.label ?? sum.metric.metric}${sumValue ? ` (${sumValue})` : ""}`,
          ]
        : []),
      ...area.tiers.flatMap((tier) => [
        `## ${tier.heading}`,
        tier.metrics
          .map(
            (metric) =>
              `- ${metric.label ?? metric.metric} (\`${metric.dataset}.${metric.metric}\`${metric.importance ? `, ${metric.importance}` : ""}${valueText(metric)}): ${metric.summary ?? ""}`,
          )
          .join("\n"),
      ]),
    ]
      .filter(Boolean)
      .join("\n\n") + "\n"
  );
}
/** A hint as a quote under what it explains: the text a reader opens from the (?). */
const hintText = (hint: string) =>
  hint
    .trim()
    .split(/\r\n|\r|\n/u)
    .map((line) => `> ${line}`.trimEnd())
    .join("\n");
export function renderPageMarkdown(
  page: Pick<PageAnswer, "title" | "subtitle"> & {
    hint?: string;
    /** An entity page's header, on one line under the title as on the screen. */
    facts?: string;
  },
  filters: string,
  sections: { title?: string; hint?: string; blocks: string[] }[],
  metrics: Map<string, Definition>,
  stored: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map(),
  /** What a stored value means, as `describe(value, field)` gives it. */
  describe: (value: string, field: string) => string | undefined = () =>
    undefined,
) {
  const byText = ([left]: [string, unknown], [right]: [string, unknown]) =>
    left.localeCompare(right);
  // Only a value whose name differs from the stored value needs saying here.
  const named = [...stored]
    .sort(byText)
    .map(
      ([field, values]) =>
        [
          field,
          [...values].filter(([value, name]) => name !== value).sort(byText),
        ] as const,
    )
    .filter(([, values]) => values.length > 0);
  const meanings = [...stored].sort(byText).flatMap(([field, values]) =>
    [...values].sort(byText).flatMap(([value, name]) => {
      const text = describe(value, field);
      return text === undefined ? [] : [[field, value, name, text] as const];
    }),
  );
  return (
    [
      `# ${page.title}`,
      page.facts ?? "",
      page.subtitle,
      page.hint ?? "",
      filters,
      ...sections.flatMap((section) => [
        section.title ? `## ${section.title}` : "",
        section.hint ?? "",
        ...section.blocks,
      ]),
      ...(metrics.size
        ? [
            "## Metrics on this page",
            [...metrics]
              .map(
                ([name, metric]) =>
                  `- ${metric.key} (\`${name}\`): ${metric.definition ?? ""}`,
              )
              .join("\n"),
          ]
        : []),
      ...(named.length
        ? [
            "## Stored values",
            "This page shows names. A filter or a query takes the stored value.",
            named
              .map(
                ([field, values]) =>
                  `- \`${field}\`: ${values
                    .map(([value, name]) => `${cell(name)} is ${code(value)}`)
                    .join(", ")}`,
              )
              .join("\n"),
          ]
        : []),
      ...(meanings.length
        ? [
            "## What values mean",
            meanings
              .map(
                ([field, value, name, text]) =>
                  `- \`${field}\` ${cell(name)} (${code(value)}): ${cell(text)}`,
              )
              .join("\n"),
          ]
        : []),
    ]
      .filter(Boolean)
      .join("\n\n") + "\n"
  );
}

type Deps = {
  queries: Pick<
    QueryService,
    | "queryDataset"
    | "queryPageDataset"
    | "readQueryPage"
    | "weekStarts"
    | "fieldsMissed"
    | "metricWithholding"
  >;
  catalog: Pick<
    CatalogService,
    "getMetric" | "catalogTree" | "getTerm" | "getDataset" | "metricEdges"
  >;
  records: Pick<RecordService, "listByKeys">;
  alerts: Pick<ReturnType<typeof createAlertService>, "evaluate">;
  now?: () => Date;
  /** What the project serves; the page link follows it. */
  ui: Ui;
  /** The locale and currency a formatted number is written in. */
  brand: NumberBrand;
  /**
   * The page read the screen and the browser use. A signed-in reader's
   * Markdown takes each query it shares with the read from the read.
   */
  pageRead?: Pick<PageRead, "start">;
  /** Where a page read that fails is named, so one that always fails is seen. */
  logger?: Pick<Logger, "warn">;
};

type MarkdownQuery = Parameters<QueryService["queryDataset"]>[1];
/** The fields that make a query what it is; a query with any other is never shared. */
const SHARED_QUERY_FIELDS = new Set([
  "dataset",
  "aql",
  "input",
  "limit",
  "page_size",
]);
/** The kinds of block whose answer a Markdown page can link as a CSV. */
const LINKED_KINDS = new Set(["table", "map", "pivot"]);

/** A value with its object keys in one order, so equal values print alike. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, entry]) => [key, canonical(entry)]),
  );
}
/** A query's identity: two queries with one key send anfra the same query. */
function queryKey(query: {
  dataset: string;
  aql: string;
  input?: unknown;
  limit?: number;
  page_size?: number;
}) {
  return JSON.stringify([
    query.dataset,
    query.aql,
    canonical(query.input ?? null),
    query.limit ?? null,
    query.page_size ?? null,
  ]);
}
const object = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {};
/** A metric a block names, with the filter and label the page gives it. */
type FigureRef = {
  dataset: string;
  metric: string;
  where?: readonly FigureFilter[];
  label?: string;
  /** What the tile applies to (`applies_when`). */
  applies?: AppliesWhen;
};
/** A tile as its row of the table, or left out: it has no number and does not apply. */
type TileText = { row: unknown[] } | { out: FigureRef };
/** Two tiles of one block are the same tile when all they name is. */
const tileKey = (ref: FigureRef) => JSON.stringify(canonical(ref));
const refs = (value: unknown): FigureRef[] => {
  if (Array.isArray(value)) return value.flatMap(refs);
  const entry = object(value);
  const figure = figureOf(entry);
  const applies = appliesWhen(entry);
  return typeof entry.dataset === "string" && typeof entry.metric === "string"
    ? figure === null
      ? []
      : [
          {
            dataset: entry.dataset,
            ...figure,
            ...(applies !== undefined && { applies }),
          },
        ]
    : Object.values(entry).flatMap(refs);
};
/** A figure as Markdown names it: the metric, after the page's own label and with its filter in words. */
const figureText = (
  ref: FigureRef,
  nameOf: (value: string, field: string) => string,
  metric = ref.metric,
) => {
  const filter = figureFilter(ref, nameOf);
  return ref.label === undefined
    ? metric
    : `${ref.label} (${metric}${filter === null ? "" : `, ${filter}`})`;
};

/**
 * Limits and faults that answer below 429: an answer over its size, a mart that
 * is not built or a full disk, and a result that could not be kept.
 */
const ENDS_THE_READ = new Set([
  "answer_over_share",
  "answer_too_large",
  "engine_query_failed",
  "result_publication_failed",
]);

/** A request refused for what it asks, not for a limit, an outage or a failed audit. */
const refusal = (error: unknown): error is ServiceError =>
  error instanceof ServiceError &&
  error.status < 429 &&
  !ENDS_THE_READ.has(error.code);

/** A block the reader may not see (403) or that names nothing there (404). */
function refusedBlock(error: unknown) {
  return (
    error instanceof Error &&
    "status" in error &&
    (error.status === 403 || error.status === 404)
  );
}

/** A column the block reads is locked for everyone (lineage-untagged.ts). */
const locked = (error: unknown) =>
  error instanceof ServiceError && error.code === LINEAGE_UNTAGGED;

/**
 * What stands in a block's place when it could not be shown. It names the
 * block's kind and never a metric, column or tag, since the reader may not be
 * allowed to know those. A request refused for what it asks keeps the service's
 * own sentence, which the reader's own query would have answered.
 */
function missingBlock(kind: string, error: unknown) {
  const block = `_Not shown: ${kind.replaceAll("_", " ")}._`;
  if (locked(error))
    return `${block} A column it reads is locked for everyone (\`${LINEAGE_UNTAGGED}\`) until the project declares who may see it. Query its metric for the column and the fix.`;
  if (refusedBlock(error))
    return `${block} You may not read it, or something it names is gone.`;
  return `${block} ${error instanceof ServiceError ? `${error.message} (\`${error.code}\`)` : ""}`.trimEnd();
}

const ANONYMOUS_EXPORT_WORK = 256;
/**
 * How many of one export's queries a signed-in reader has in flight at once:
 * the page read's own per-read cap, since anfra compiles on one thread.
 */
const MARKDOWN_QUERY_LANES = 3;
/** How many of one export's catalog reads run at once, beside its queries. */
const MARKDOWN_READ_LANES = 4;

/**
 * A gate that lets `size` operations run at once and starts the rest in the
 * order they asked.
 */
function lanes(size: number) {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async function inLane<T>(operation: () => Promise<T>): Promise<T> {
    if (running >= size)
      await new Promise<void>((resolve) => waiting.push(resolve));
    else running += 1;
    try {
      return await operation();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running -= 1;
    }
  };
}
/** How long the Markdown waits to learn which figures its filters miss. */
const UNAPPLIED_WAIT_MS = 2_000;

/** How many of a map's points its Markdown lists: the top ones by its first metric. */
const MAP_MARKDOWN_POINTS = 50;

/** The stored value behind each name, by field. */
type StoredNames = Map<string, Map<string, string>>;

/** The page's readers all keep the caller's principal, including record and alert reads. */
export function createPageMarkdown(deps: Deps) {
  return async function pageMarkdown(
    principal: Principal,
    page: PageAnswer,
    filters: FilterSearch = {},
    parameter?: string,
    context?: {
      requestId: string;
      responseSignal?: AbortSignal;
      /** The rows the reader has open, by the table's own inputs. */
      openRows?: ReadonlyMap<object, TableOpenRows>;
    },
  ) {
    const anonymous = principal.kind === "anonymous";
    // The stored value behind each name this page wrote, by field: what an
    // agent filters by.
    const stored: StoredNames = new Map();
    // A block's own until it is kept, as its definitions are: a refused block
    // says only that it is missing.
    const blockNames = new AsyncLocalStorage<StoredNames>();
    function shownAs<T>(value: T, field: string): T | string {
      if (typeof value !== "string" && typeof value !== "boolean") return value;
      const held = String(value);
      const name = valueName(held, field, page.value_names);
      // A value with a description is listed too, so its meaning is.
      if (
        name !== held ||
        valueDescription(held, field, page.value_names) !== undefined
      ) {
        const into = blockNames.getStore() ?? stored;
        const values = into.get(field) ?? new Map<string, string>();
        into.set(field, values.set(held, name));
      }
      return name;
    }
    const figureName = (ref: FigureRef, metric?: string) =>
      figureText(ref, shownAs, metric);
    const deadline = anonymous
      ? AbortSignal.any([
          AbortSignal.timeout(ANONYMOUS_PAGE_DEADLINE_MS),
          ...(context?.responseSignal ? [context.responseSignal] : []),
        ])
      : undefined;
    let work = 0;
    let bytes = 0;
    function reserve(count = 1) {
      if (!deadline) return;
      if (deadline.aborted)
        throw demoRefusal(
          "demo_busy",
          work,
          "The public export deadline ended.",
        );
      work += count;
      if (work > ANONYMOUS_EXPORT_WORK)
        throw new ServiceError(
          400,
          "demo_result_too_large",
          "The page exceeds the public demo's export work allowance.",
          undefined,
          {
            field: "export_work",
            value: work,
            rule: `An anonymous export can perform at most ${String(ANONYMOUS_EXPORT_WORK)} units of work.`,
            suggestion: "Export a smaller page or sign in.",
          },
        );
    }
    function countBytes(text: string) {
      if (!anonymous) return;
      bytes += Buffer.byteLength(text);
      if (bytes > ANONYMOUS_ANSWER_BYTES) throw demoResultTooLarge(bytes);
    }
    // A signed-in reader's blocks are read side by side, each kind of read
    // on its own few lanes. An anonymous export reads one thing at a time,
    // so its work allowance and deadline count exactly what it read.
    let shared: ReturnType<typeof sharedRead> | null = null;
    const queryLane = anonymous ? null : lanes(MARKDOWN_QUERY_LANES);
    const readLane = anonymous ? null : lanes(MARKDOWN_READ_LANES);
    function read<T>(operation: () => Promise<T>): Promise<T> {
      reserve();
      return readLane === null ? operation() : readLane(operation);
    }
    /** Reads that run their own queries, such as alert checks, hold a query lane. */
    function inQueryLane<T>(operation: () => Promise<T>): Promise<T> {
      return queryLane === null ? operation() : queryLane(operation);
    }
    /**
     * Each entry's read: side by side for a signed-in reader, where every
     * read ends before a failure is raised, so none is left running after its
     * block is given up: the first in entry order that is no refusal, else
     * the first refusal.
     */
    async function mapReads<T, Result>(
      entries: readonly T[],
      operation: (entry: T) => Promise<Result>,
    ) {
      if (!anonymous) {
        const settled = await Promise.allSettled(entries.map(operation));
        const failed = settled.filter((entry) => entry.status === "rejected");
        // A failed audit, a limit or an outage is reported before a refusal,
        // which a caller may leave a block or a total out for.
        const first =
          failed.find(({ reason }) => !refusal(reason)) ?? failed[0];
        if (first) throw first.reason;
        return settled.flatMap((entry) =>
          entry.status === "fulfilled" ? [entry.value] : [],
        );
      }
      const results = [];
      for (const entry of entries) results.push(await operation(entry));
      return results;
    }
    /**
     * One block's query. Only an answer whose CSV link the Markdown prints
     * (`linked`) is stored; every other answer is read once and stored
     * nowhere.
     */
    /**
     * The page read of this page, started beside the Markdown: the planned
     * queries the screen sends, merged, top of the page first, on the read's
     * own lanes and rate-limit batches. Each answer is filed under the query its
     * part stands for, the one its block sends on its own, so a block takes
     * an answer only when it would send that very query. A part the read
     * refuses, or does not plan, is the block's own query as before.
     */
    function sharedRead(pageRead: Pick<PageRead, "start">) {
      const stop = new AbortController();
      const signal = context?.responseSignal
        ? AbortSignal.any([stop.signal, context.responseSignal])
        : stop.signal;
      const answers = new Map<
        string,
        {
          answer: Promise<QueryAnswer<string | null> | null>;
          settle: (answer: QueryAnswer<string | null> | null) => void;
        }
      >();
      const keys = new Map<string, string>();
      const partKey = (block: string, part: string) =>
        JSON.stringify([block, part]);
      // An alerts block's place on the page, by its inputs, as the read names it.
      const places = new Map<object, string>();
      for (const [section, { blocks }] of page.sections.entries())
        for (const [index, block] of blocks.entries())
          if (block.alerts !== undefined)
            places.set(block.alerts, `${String(section)}.${String(index)}`);
      const alerts = new Map<
        string,
        {
          rules: readonly string[];
          answer: Promise<AlertAnswer[] | null>;
          settle: (answer: AlertAnswer[] | null) => void;
        }
      >();
      const started = pageRead
        .start(
          principal,
          page.path,
          { filters, ...(parameter !== undefined && { parameter }) },
          context?.requestId ?? randomUUID(),
          {
            // Markdown writes figures, never sparks, and links a CSV only for
            // a table, map or pivot: every other answer is read once and not
            // stored, as Markdown's own queries are.
            figuresOnly: true,
            // The screen reads entity details outside the selected period.
            // Markdown reads them separately under the export's bounds.
            skipHeader: true,
            // Only the alerts blocks Markdown writes.
            alerts: (block) => {
              const [section, index] = block.split(".").map(Number);
              const inputs =
                page.sections[section ?? -1]?.blocks[index ?? -1]?.alerts;
              return (
                inputs !== undefined &&
                (inputs.exports ?? page.exports).includes("markdown")
              );
            },
            stores: ({ block }) => {
              if (block === HEADER_BLOCK) return false;
              const [section, index] = block.split(".").map(Number);
              const entry = page.sections[section ?? -1]?.blocks[index ?? -1];
              if (entry === undefined) return true;
              return Object.entries(entry).some(
                ([kind, inputs]) =>
                  LINKED_KINDS.has(kind) && page.csv && inputs.csv !== false,
              );
            },
          },
        )
        .then(
          (read) => {
            for (const ask of read.asks) {
              const key = queryKey(
                ask.kind === "scalar"
                  ? {
                      dataset: ask.dataset,
                      aql: scalarAql(ask.metric, ask.date, ask.range),
                      input: ask.input,
                    }
                  : ask,
              );
              keys.set(partKey(ask.block, ask.part), key);
              if (answers.has(key)) continue;
              let settle: (
                answer: QueryAnswer<string | null> | null,
              ) => void = () => undefined;
              const answer = new Promise<QueryAnswer<string | null> | null>(
                (resolve) => (settle = resolve),
              );
              answers.set(key, { answer, settle });
            }
            for (const { block, rules } of read.alerts) {
              let settle: (answer: AlertAnswer[] | null) => void = () =>
                undefined;
              const answer = new Promise<AlertAnswer[] | null>(
                (resolve) => (settle = resolve),
              );
              alerts.set(block, { rules, answer, settle });
            }
            void read
              .run((line) => {
                if (!("block" in line)) return;
                if (line.part === ALERTS_PART && alerts.has(line.block)) {
                  // A refusal is left to the block's own evaluation, which
                  // refuses as the read did.
                  alerts
                    .get(line.block)
                    ?.settle("alerts" in line ? line.alerts : null);
                  return;
                }
                const key = keys.get(partKey(line.block, line.part));
                if (key === undefined) return;
                answers.get(key)?.settle("answer" in line ? line.answer : null);
              }, signal)
              // A read that fails or is stopped leaves its blocks to their
              // own queries. A failure is named, without its values, so a
              // read that always fails is seen rather than doubling the work.
              .catch((error: unknown) => {
                if (signal.aborted) return;
                deps.logger?.warn(
                  "Markdown's page read failed; blocks query alone",
                  {
                    error: error instanceof Error ? error.name : typeof error,
                    ...(error instanceof ServiceError && { code: error.code }),
                  },
                );
              })
              .finally(() => {
                for (const entry of answers.values()) entry.settle(null);
                for (const entry of alerts.values()) entry.settle(null);
              });
            return true;
          },
          // A read refused as a whole leaves every block to its own query;
          // any other failure is raised by the first block that asks.
          (error: unknown) =>
            error instanceof ServiceError ? false : { failed: error },
        );
      return {
        /** The read's answer to this very query, or null to send it. */
        async answer(input: MarkdownQuery) {
          if (
            Object.keys(input).some((field) => !SHARED_QUERY_FIELDS.has(field))
          )
            return null;
          const read = await started;
          if (read === false) return null;
          if (read !== true) throw read.failed;
          return (await answers.get(queryKey(input))?.answer) ?? null;
        },
        /**
         * The read's answer to an alerts block, or null to evaluate it: only
         * when the read evaluated exactly these rules for it.
         */
        async alerts(inputs: object, rules: readonly string[]) {
          const block = places.get(inputs);
          const read = await started;
          if (block === undefined || read !== true) return null;
          const entry = alerts.get(block);
          if (
            entry === undefined ||
            entry.rules.length !== rules.length ||
            entry.rules.some((rule, at) => rule !== rules[at])
          )
            return null;
          return entry.answer;
        },
        /** Stops what the read still runs once the Markdown is written. */
        stop: () => {
          stop.abort();
        },
      };
    }
    async function query(input: MarkdownQuery, linked = false, again = false) {
      reserve();
      // Asked again, to see whether the data is still the same.
      const read = again ? null : await shared?.answer(input);
      // A linked block needs a stored answer to link; an unstored one, sent
      // for another block with the same query, is asked again and stored.
      if (read && (!linked || read.result_id !== null)) return read;
      const governed = linked
        ? deps.queries.queryDataset
        : unstoredQuery(deps.queries);
      const run = (
        ...[principal, input, options]: Parameters<typeof governed>
      ) =>
        answerApart(
          input.aql,
          // One of the queries asked apart is joined whole, whatever page
          // of the one query the block shows.
          (aql) =>
            governed(
              principal,
              { ...input, aql, ...(aql !== input.aql && { page_size: 1000 }) },
              options,
            ),
          reserve,
        );
      // Release each child answer's lease after reading it; the next query
      // shares the parent admission but has its own answer and execution ID.
      if (queryLane !== null) return queryLane(() => run(principal, input, {}));
      if (!deadline) return run(principal, input, {});
      const child = new AbortController();
      try {
        return await run(principal, input, {
          requestId: context?.requestId,
          responseSignal: AbortSignal.any([deadline, child.signal]),
        });
      } finally {
        child.abort();
      }
    }

    refuseOtherCurrency(page, filters);
    await refuseMissingValues(page, filters, {
      dataset: (name) =>
        read(() => deps.catalog.getDataset(principal, { name })),
      query: (input) => query(input),
      refused: refusal,
    });
    const { days } = page;
    const barred = pageFilters(page.filter_definitions ?? [], filters, {
      ...days,
      weekStarts: deps.queries.weekStarts,
      shown: page.filters,
    });
    // A guide has no filter bar: it reads 90 days against the same days a year
    // before (G4), whatever the shell's period filter says. Either way both
    // periods end on the metrics' last complete day.
    const periodsFor = (metrics: readonly string[]): PageFilters =>
      page.kind === "guide"
        ? {
            ...barred,
            compare: "prior_year",
            soFar: false,
            ...guideRanges(days, metrics),
          }
        : filtersFor(barred, metrics);
    const pagePeriods = periodsFor([]);
    /** A block's periods: tiles and listed figures have their own (`figurePeriods`). */
    const blockPeriods = (kind: string, inputs: CatalogBlock[string]) =>
      page.kind === "guide"
        ? periodsFor(kind === "kpi_tiles" ? [] : metricsOfBlock(kind, inputs))
        : filtersOfBlock(kind, inputs, barred);
    /** A figure's own periods, in its block's (`within`) or on the page. */
    const figurePeriods = (
      ref: { dataset: string; metric: string },
      within?: PageFilters,
    ) =>
      within === undefined || page.kind === "guide"
        ? periodsFor([metricKey(ref)])
        : filtersFor(within, [metricKey(ref)]);
    /** Said beside a number that ends before the period does, being set against a plan. */
    const ended = ({
      asked,
      range,
      soFar,
    }: Pick<PageFilters, "asked" | "range" | "soFar">) =>
      asked === undefined
        ? ""
        : soFar === true
          ? " (no complete day yet)"
          : ` (to ${range.end})`;
    /** Said beside a change that leaves out an unfinished day its number holds. */
    const until = ({ whole }: Pick<PageFilters, "whole">) =>
      whole === undefined ? "" : ` to ${whole.end}`;
    const input = structuredClone(pagePeriods.input);
    const entity = page.parameter;
    if (entity)
      input.filters.push({
        field: entity.dimension,
        operator: "is",
        values: [parameter ?? entity.value],
      });
    const metrics = new Map<string, Definition>();
    const details = new Map<string, MetricAnswer>();
    // The apps whose views this file has said it does not hold.
    const viewsSaid = new Set<string>();
    // A metric being described already is waited for, not described again,
    // so blocks read side by side describe it once, as one after another do.
    // A refusal is not kept: the next block asks again, as it always has.
    const describing = new Map<string, Promise<MetricAnswer>>();
    function metric(ref: {
      dataset: string;
      metric: string;
    }): Promise<MetricAnswer> {
      const name = `${ref.dataset}.${ref.metric}`;
      const detail = details.get(name);
      if (detail) return Promise.resolve(detail);
      let pending = describing.get(name);
      if (pending === undefined) {
        pending = read(() => deps.catalog.getMetric(principal, { name }))
          .then((answer) => {
            details.set(name, answer);
            return answer;
          })
          .finally(() => describing.delete(name));
        describing.set(name, pending);
      }
      return pending;
    }
    async function value(
      ref: Omit<FigureRef, "label">,
      range: Range,
      /**
       * Told when the number is no missing one: a policy tag masks it, or the
       * metric has no date and was never read.
       */
      notMissing?: () => void,
    ) {
      const detail = await metric(ref);
      const date = detail.values?.date;
      if (!date) {
        notMissing?.();
        return null;
      }
      const answer = await query({
        dataset: ref.dataset,
        aql: scalarAql(figureAql(ref), date, range),
        input,
      });
      if (answer.masked_fields?.length) notMissing?.();
      return (
        answer.result.records[0]?.[answer.result.fields.indexOf("value")] ??
        null
      );
    }
    /** A tile of a block with `period: false`: the metric over every date. */
    async function undatedValue(
      ref: Omit<FigureRef, "label">,
      masked?: () => void,
    ) {
      await metric(ref);
      const answer = await query({
        dataset: ref.dataset,
        aql: undatedScalarAql(figureAql(ref)),
        input,
      });
      if (answer.masked_fields?.length) masked?.();
      return (
        answer.result.records[0]?.[answer.result.fields.indexOf("value")] ??
        null
      );
    }
    async function waterfallTable(inputs: CatalogBlock[string]) {
      const spec = waterfallOf(inputs);
      if (!spec) return "";
      // The balance follows the page filters in the planner, including on
      // a guide whose other, undated figures use the fixed guide window.
      const ranges = waterfallRanges(
        spec,
        filtersOfBlock("waterfall", inputs, barred),
      );
      if (!ranges) return "No completed days.";
      const requests = waterfallRequests(spec, ranges);
      const numbers = new Map(
        await mapReads(requests, async ({ ref, part, range }) => {
          const detail = await metric(ref);
          const date = detail.values?.date;
          if (!date) return [part, undefined] as const;
          const answer = await query({
            dataset: ref.dataset,
            aql: scalarAql(figureAql(ref), date, range),
            input,
          }).catch((error: unknown) => {
            // Keep the other authorized rows. A failed audit, limit or
            // outage still ends the export, as for the other blocks.
            if (!anonymous && (locked(error) || refusal(error))) return null;
            throw error;
          });
          if (answer === null) return [part, undefined] as const;
          const { fields, records } = answer.result;
          const at = fields.indexOf("value");
          if (
            at < 0 ||
            records.length > 1 ||
            answer.has_more ||
            answer.masked_fields?.length
          )
            return [part, undefined] as const;
          const raw = records[0]?.[at];
          if (records.length === 0 || raw === null)
            return [part, null] as const;
          return [part, waterfallValue(raw)] as const;
        }),
      );
      const descriptor = (ref: { dataset: string; metric: string }) =>
        details.get(`${ref.dataset}.${ref.metric}`);
      const rows = waterfallRows(
        spec,
        ranges,
        (part) => numbers.get(part),
        (ref) => descriptor(ref)?.label ?? ref.metric,
      );
      const formats = waterfallFormats(
        spec,
        rows,
        (ref) => descriptor(ref)?.format ?? null,
      );
      const over = (range: Range) => `${range.start} to ${range.end}`;
      const comparison = ranges.comparison;
      const table = markdownTable(
        [
          "Movement",
          over(ranges.range),
          ...(comparison ? [over(comparison), `Change${until(ranges)}`] : []),
        ],
        rows.map((row, index) => [
          row.label,
          pivotText(row.current, formats[index] ?? null, deps.brand),
          ...(comparison
            ? [
                pivotText(row.comparison, formats[index] ?? null, deps.brand),
                pivotText(
                  waterfallChange(row.base, row.comparison),
                  "0.0%",
                  deps.brand,
                ),
              ]
            : []),
        ]),
      );
      // A block's own title heads it (page-markdown-words.ts).
      const title = typeof inputs.title === "string" ? undefined : spec.label;
      return [
        ...(title ? [`### ${cell(title)}`] : []),
        table,
        ...(rows.some((row) => row.withheld)
          ? ["Some values are unavailable."]
          : []),
      ].join("\n\n");
    }
    /** The bridge and drivers read through this page's own reserved, deadlined readers. */
    const explainReaders: ExplainReaders = {
      edges: (ref) =>
        read(() =>
          deps.catalog.metricEdges(principal, {
            name: `${ref.dataset}.${ref.metric}`,
          }),
        ),
      movesWith: async (ref) => (await metric(ref)).moves_with ?? [],
      value: async (ref, range) => {
        const aql = rangeValueAql(ref, range);
        if (aql === null) return null;
        return readValue(await query({ dataset: ref.dataset, aql, input }));
      },
    };
    /**
     * A map as a table of its top points by its first metric, through the
     * query the map itself sends: label, latitude, longitude and the metric.
     * The query sorts by the metric, so its first rows are the top.
     */
    async function mapTable(inputs: CatalogBlock[string], ref: FigureRef) {
      const applied = blockPeriods("map", inputs);
      const date = (await metric(ref)).values?.date ?? null;
      const built = mapQuery(inputs, ref.metric, {
        date,
        range: applied.range,
        anonymous,
      });
      if (built === null) return "";
      const linked = !anonymous && page.csv && inputs.csv !== false;
      const answer = await query(
        {
          dataset: mapDataset(inputs, ref),
          aql: built.aql,
          input,
          // The query the map reads, so `total_rows` counts every point it has
          // and the table holds only the first page.
          limit: built.limit,
          page_size: MAP_MARKDOWN_POINTS,
        },
        linked,
      );
      const { fields } = built;
      const at = (name: string) => answer.result.fields.indexOf(name);
      // The columns carry the query's output names, as the map's CSV does.
      const columns = [
        fields.label ?? fields.key,
        fields.latitude,
        fields.longitude,
        fields.value,
      ];
      const field = inputs.label ?? inputs.points;
      const label = typeof field === "string" ? field : "";
      const rows = answer.result.records.map((row) =>
        columns.map((name, index) =>
          index === 0 ? shownAs(row[at(name)], label) : row[at(name)],
        ),
      );
      // The query stops one point past its cap, so a total above the cap is
      // only a lower bound.
      const cap = built.limit - 1;
      const points =
        answer.total_rows > cap
          ? `more than ${cap.toLocaleString("en-US")}`
          : String(answer.total_rows);
      return `${markdownTable(columns, rows)}\n\nTop ${String(rows.length)} of ${points} points by ${cell(figureName(ref))}.${linked && answer.result_id !== null ? ` CSV: /api/v1/query-results/${answer.result_id}.csv` : ""}${await heatTable(inputs, linked)}${
        // Its streets are Protomaps' and OpenStreetMap's work.
        Array.isArray(inputs.places) && inputs.places.length > 0
          ? `\n\nMap: ${MAP_CREDITS.map(({ label, url }) => `[${label}](${url})`).join(" ")}`
          : ""
      }`;
    }
    /**
     * A map's heat layer as a second table: its top places by the metric that
     * weights them, through the query the map's heat sends. A refused heat
     * says only that it is not shown, as a refused block does, since the
     * reader may not know its metric.
     */
    async function heatTable(inputs: CatalogBlock[string], linked: boolean) {
      const applied = blockPeriods("map", inputs);
      const heat = mapHeatOf(inputs);
      if (heat === null || inputs.draw !== undefined) return "";
      try {
        const date = (await metric(heat.metric)).values?.date ?? null;
        const built = mapHeatQuery(heat, {
          date,
          range: applied.range,
          anonymous,
        });
        if (built === null) return "";
        const answer = await query(
          {
            dataset: heat.dataset,
            aql: built.aql,
            input,
            limit: built.limit,
            page_size: MAP_MARKDOWN_POINTS,
          },
          linked,
        );
        const { fields } = built;
        const at = (name: string) => answer.result.fields.indexOf(name);
        const columns = [
          fields.label ?? fields.key,
          fields.latitude,
          fields.longitude,
          fields.value,
        ];
        const label = heat.label ?? heat.points;
        const rows = answer.result.records.map((row) =>
          columns.map((name, index) =>
            index === 0 ? shownAs(row[at(name)], label) : row[at(name)],
          ),
        );
        const cap = built.limit - 1;
        const places =
          answer.total_rows > cap
            ? `more than ${cap.toLocaleString("en-US")}`
            : String(answer.total_rows);
        return `\n\nHeat under the points:\n\n${markdownTable(columns, rows)}\n\nTop ${String(rows.length)} of ${places} places by ${cell(figureName(heat.metric))}, drawn as heat.${linked && answer.result_id !== null ? ` CSV: /api/v1/query-results/${answer.result_id}.csv` : ""}`;
      } catch (error) {
        if (!(refusal(error) || refusedBlock(error) || locked(error)))
          throw error;
        return `\n\n${missingBlock("map heat", error)}`;
      }
    }
    /**
     * A profit and loss statement as one table: each line as a reader sees
     * it, costs negative, a column per grain step, the period's total, the
     * share of the base line and the change on the comparison, read through
     * the queries the page read plans: one per dataset and period.
     */
    async function statementTable(
      inputs: CatalogBlock[string],
      checkPending: (part: string) => void,
    ) {
      const lines = statementLines(inputs);
      if (lines.length === 0) return "";
      const applied = blockPeriods("profit_and_loss", inputs);
      const details = await mapReads(lines, async (line) =>
        line.ref === null ? null : metric(line.ref),
      );
      const groups = statementGroups(
        lines,
        (index) => details[index]?.values?.date ?? null,
      );
      const grain = statementGrain(inputs);
      const comparison =
        statementCompares(inputs) && applied.comparison !== null
          ? applied.comparison
          : null;
      const number = (value: unknown) =>
        typeof value === "number" || typeof value === "string"
          ? Number(value)
          : null;
      const current = lines.map((): number | null => null);
      const previous = lines.map((): number | null => null);
      const complete = lines.map((): number | null => null);
      const byStep = lines.map(() => new Map<string, number | null>());
      const buckets = new Set<string>();
      // A line masked for the requester reads null: the note says so.
      const masked = new Map<number, string>();
      const noteMasked = (
        group: (typeof groups)[number],
        entries: readonly { field: string; tag: string }[] | undefined,
      ) => {
        for (const entry of entries ?? []) {
          const at = /^value_(\d+)$/.exec(entry.field)?.[1];
          const index = at === undefined ? undefined : group.lines[Number(at)];
          if (index !== undefined) masked.set(index, entry.tag);
        }
      };
      for (const group of groups) {
        const metrics = group.lines.map(
          (index) => lines[index]?.ref?.metric ?? "",
        );
        const totals = async (into: (number | null)[], range: Range) => {
          // Beside a plan no day may be complete yet: a count of no days reads 0.
          if (range.end < range.start) return;
          const answer = await query({
            dataset: group.dataset,
            aql: scalarsAql(metrics, group.date, range),
            input,
          });
          noteMasked(group, answer.masked_fields);
          const row = answer.result.records[0] ?? [];
          for (const [at, index] of group.lines.entries())
            into[index] = number(
              row[answer.result.fields.indexOf(`value_${String(at)}`)],
            );
        };
        await totals(current, applied.range);
        if (comparison !== null) await totals(previous, comparison);
        if (comparison !== null && applied.whole !== undefined)
          await totals(complete, applied.whole);
        const answer = await query({
          dataset: group.dataset,
          aql: statementColumnsAql(metrics, group.date, applied.range, grain),
          input,
          limit: 1000,
          page_size: 1000,
        });
        noteMasked(group, answer.masked_fields);
        const { fields, records } = answer.result;
        for (const row of records) {
          const at = row[fields.indexOf("bucket")];
          if (typeof at !== "string") continue;
          const step = at.slice(0, 10);
          buckets.add(step);
          for (const [column, index] of group.lines.entries())
            byStep[index]?.set(
              step,
              number(row[fields.indexOf(`value_${String(column)}`)]),
            );
        }
      }
      const steps =
        grain === "month"
          ? statementSteps(applied.range, grain)
          : [...buckets].sort();
      const shown = statementValues(lines, (index) => current[index] ?? null);
      const before = statementValues(lines, (index) => previous[index] ?? null);
      const changing =
        applied.whole === undefined
          ? shown
          : statementValues(lines, (index) => complete[index] ?? null);
      const columns = steps.map((step) =>
        statementValues(lines, (index) => byStep[index]?.get(step) ?? null),
      );
      const base = lines.find((line) => line.base);
      const bottom = bottomLine(lines);
      const formatOf = (index: number): string | null => {
        const line = lines[index];
        if (line === undefined) return null;
        return (
          details[index]?.format ??
          line.children.map(formatOf).find((each) => each !== null) ??
          null
        );
      };
      const percent = (value: number | null) =>
        value === null ? "" : pivotText(value, "0.0%", deps.brand);
      const nameOf = (line: (typeof lines)[number]) =>
        line.label ?? details[line.index]?.label ?? line.ref?.metric ?? "";
      // A rate's change is in points of the rate: 0.012 reads +1.2 pp, as on the tiles.
      const points = (value: number | null) =>
        value === null
          ? ""
          : `${value > 0 ? "+" : ""}${pivotText(value * 100, "0.0", deps.brand)} pp`;
      const width =
        1 +
        columns.length +
        1 +
        (base === undefined ? 0 : 1) +
        (comparison === null ? 0 : 1);
      const rows = lines.flatMap((line) => {
        // A band is its name alone, bold; a band with no name is no row.
        if (line.kind === "section")
          return line.label === null || line.label === ""
            ? []
            : [
                [
                  new Emphasis("**", line.label),
                  ...Array<string>(width - 1).fill(""),
                ],
              ];
        const write = (value: number | null) =>
          pivotText(value, formatOf(line.index), deps.brand);
        const name = `${"· ".repeat(line.depth)}${nameOf(line)}`;
        if (line.kind === "ratio")
          return [
            [
              new Emphasis("*", name),
              ...columns.map((column) => write(column[line.index] ?? null)),
              write(shown[line.index] ?? null),
              ...(base === undefined ? [] : [""]),
              ...(comparison === null
                ? []
                : [
                    points(
                      ratioChange(
                        changing[line.index] ?? null,
                        before[line.index] ?? null,
                        details[line.index]?.tags.includes(
                          "direction:lower_is_better",
                        ) ?? false,
                      ).change,
                    ),
                  ]),
            ],
          ];
        const { change } = statementChange(
          changing[line.index] ?? null,
          before[line.index] ?? null,
          line.effective,
        );
        return [
          [
            line.total || line.index === bottom
              ? new Emphasis("**", name)
              : name,
            ...columns.map((column) => write(column[line.index] ?? null)),
            write(shown[line.index] ?? null),
            ...(base === undefined
              ? []
              : [
                  percent(
                    statementShare(
                      shown[line.index] ?? null,
                      shown[base.index] ?? null,
                    ),
                  ),
                ]),
            ...(comparison === null ? [] : [percent(change)]),
          ],
        ];
      });
      const baseName = base === undefined ? "" : nameOf(base);
      const table = `${markdownTable(
        [
          "Line",
          ...steps,
          "Total",
          ...(base === undefined ? [] : [`% of ${baseName}`]),
          ...(comparison === null
            ? []
            : [
                applied.compare === "prior_year"
                  ? `Change vs last year${until(applied)}`
                  : `Change vs previous period${until(applied)}`,
              ]),
        ],
        rows,
      )}\n\nAmounts taken off show as negative, so each column adds down to the bottom line. A change is on the line's own amount; a rate's, in points.${[
        ...masked,
      ]
        .sort(([a], [b]) => a - b)
        .map(
          ([index, tag]) =>
            `\n- ${cell(lines[index] === undefined ? "" : nameOf(lines[index]))} is masked for you by the policy tag ${cell(tag)}`,
        )
        .join("")}`;
      checkPending(table);
      return table;
    }
    /**
     * What each tile unfolds into on the screen: one table per query, a row
     * per category and a column per tile, through the same query.
     */
    /** Whether the page's entity has this tile's number at all, by its own field. */
    async function rulesOut(ref: FigureRef) {
      if (ref.applies === undefined) return false;
      const held = await entityFields();
      return (
        held !== null &&
        held.has(ref.applies.field) &&
        fieldRulesOut(ref.applies, held.get(ref.applies.field)) === true
      );
    }
    /** The tiles as a table, and the ones left out named in a line under it. */
    function tileTable(
      columns: string[],
      tiles: readonly TileText[],
      checkPending: (part: string) => void,
    ) {
      const out = tiles.flatMap((tile) =>
        "out" in tile ? [cell(figureName(tile.out))] : [],
      );
      const rows = tiles.flatMap((tile) => ("row" in tile ? [tile.row] : []));
      if (out.length === 0) return markdownTable(columns, rows);
      const line = `_${appliesNotText(out)}._`;
      checkPending(line);
      return rows.length === 0
        ? line
        : `${markdownTable(columns, rows)}\n\n${line}`;
    }
    /** A block's inputs without the tiles that were left out. */
    function withoutTiles(
      inputs: CatalogBlock[string],
      tiles: readonly TileText[],
    ): CatalogBlock[string] {
      const out = new Set(
        tiles.flatMap((tile) => ("out" in tile ? [tileKey(tile.out)] : [])),
      );
      return out.size === 0 || inputs.metrics === undefined
        ? inputs
        : {
            ...inputs,
            metrics: inputs.metrics.filter(
              (entry) => !refs(entry).some((ref) => out.has(tileKey(ref))),
            ),
          };
    }
    async function tileBreakdowns(
      inputs: CatalogBlock[string],
      named: ReturnType<typeof refs>,
      checkPending: (part: string) => void,
    ): Promise<string[]> {
      if (!tilesBreakDown(inputs)) return [];
      const details = new Map(
        await mapReads(
          named,
          async (ref) =>
            [`${ref.dataset}.${ref.metric}`, await metric(ref)] as const,
        ),
      );
      const detailOf = (ref: { dataset: string; metric: string }) =>
        details.get(`${ref.dataset}.${ref.metric}`);
      const groups = breakdownGroups(
        inputs,
        (ref) => detailOf(ref)?.values?.date ?? null,
        blockPeriods("kpi_tiles", inputs),
      );
      const nameOf = ({ index, metric }: { index: number; metric: string }) =>
        refs(inputs.metrics?.[index]).map((ref) => figureName(ref))[0] ??
        metric;
      return mapReads(groups, async (group) => {
        const heading = pivotHeading(group.by);
        let answer;
        try {
          answer = await query({
            dataset: group.dataset,
            aql: breakdownAql(group, group.range ?? pagePeriods.range),
            input,
            limit: 1000,
            page_size: 1000,
          });
        } catch (error) {
          // A breakdown by a value masked for this reader is refused; the
          // tiles' own numbers still stand, as on the screen.
          if (!refusedBlock(error)) throw error;
          const note = `The breakdown by ${heading.toLowerCase()} is not available to you.`;
          checkPending(note);
          return note;
        }
        const { fields, records } = answer.result;
        // A count over entities no category holds answers a row of nothing.
        const rows = records.filter((row) =>
          row.some((value) => value !== null),
        );
        const at = (row: readonly unknown[], name: string) =>
          row[fields.indexOf(name)];
        if (answer.has_more) {
          const note = `There are more than 1,000 values of ${heading.toLowerCase()}, so the breakdown by it is left out.`;
          checkPending(note);
          return note;
        }
        // A metric the dimension does not split would repeat its total on
        // every row, so it is named under the table instead.
        const unsplit = new Set(
          group.tiles.filter((tile) => breakdownUnsplit(answer.warnings, tile)),
        );
        const tiles = group.tiles.filter((tile) => !unsplit.has(tile));
        const table = [
          `#### By ${heading.toLowerCase()}`,
          ...(tiles.length === 0
            ? []
            : [
                markdownTable(
                  [heading, ...tiles.map((tile) => nameOf(tile))],
                  rows.map((row) => [
                    breakdownLabel(shownAs(at(row, "category"), group.by)),
                    ...tiles.map(({ index, metric: name }) =>
                      pivotText(
                        at(row, `value_${String(index)}`),
                        detailOf({ dataset: group.dataset, metric: name })
                          ?.format ?? null,
                        deps.brand,
                      ),
                    ),
                  ]),
                ),
              ]),
          ...group.tiles
            .filter((tile) => unsplit.has(tile))
            .map(
              (tile) =>
                `${cell(nameOf(tile))} is not split by ${heading.toLowerCase()}.`,
            ),
        ].join("\n\n");
        checkPending(table);
        return table;
      });
    }
    /** The filter that picks each table's split, by the table's inputs. */
    const splitKeys = new Map<object, string>(
      Object.entries(tableSplitKeys(page.sections)).flatMap(([place, key]) => {
        const [section = -1, block = -1] = place.split(".").map(Number);
        const table = page.sections[section]?.blocks[block]?.table;
        return table === undefined ? [] : [[table, key] as const];
      }),
    );
    /** A table query's whole answer, its rows by the fields' names. */
    async function everyRow(
      {
        fields,
        ...sent
      }: MarkdownQuery & { fields: { name: string; alias: string }[] },
      linked: boolean,
      again = false,
    ) {
      const answer = await query({ ...sent, input }, linked, again);
      const rows: Record<string, unknown>[] = [];
      const add = (result: QueryAnswer["result"]) => {
        for (const row of result.records)
          rows.push(
            Object.fromEntries(
              fields.map(({ name, alias }) => [
                name,
                row[result.fields.indexOf(alias)],
              ]),
            ),
          );
      };
      add(answer.result);
      const id = answer.result_id;
      let cursor = answer.next_cursor;
      while (id !== null && cursor !== null) {
        const at = { cursor, page_size: 1000 };
        const next = await read(() =>
          deps.queries.readQueryPage(principal, id, at),
        );
        add(next.result);
        cursor = next.next_cursor;
      }
      return { answer, rows, fields };
    }
    /**
     * The parts of a table's open rows, through the queries the screen sends
     * when a row opens, each decided, masked and audited as any other. A
     * string is what stands in their place: a refusal, or too many to read.
     */
    async function openParts(
      inputs: CatalogBlock[string],
      breakdown: TableBreakdown,
      {
        dataset,
        key,
        rows,
      }: {
        dataset: string;
        key: string;
        rows: readonly Record<string, unknown>[];
      },
      linked: boolean,
      { comparison, range, whole }: ReturnType<typeof blockPeriods>,
    ) {
      const columns = columnsOf(inputs, comparison !== null);
      try {
        checkTableRowKeys(rows, key);
        const [part] = tableParts(inputs, dataset);
        const date = await tableDate(part);
        const facts = new Map(
          await mapReads(
            columns.filter(({ kind }) => kind === "metric"),
            async ({ name, dataset: own = dataset }) => {
              const metricOf = { dataset: own, metric: figureMetric(name) };
              const { tags, format } = await metric(metricOf);
              return [name, { tags, format }] as const;
            },
          ),
        );
        const factsOf = ({ name }: TableColumn) =>
          facts.get(name) ?? { tags: [], format: null };
        const reads = await mapReads(
          tableBreakdownQueries(
            inputs,
            breakdown,
            { dataset, key, date },
            { anonymous, range, comparison, whole },
          ).map(({ part, metrics, ...sent }) => ({ part, metrics, sent })),
          async ({ part, metrics, sent }) => ({
            metrics,
            limit: sent.limit,
            // The parts' own CSV, which holds every part of every row.
            ...(await everyRow(
              sent,
              linked && part === BREAKDOWN_PARTS.current,
            )),
          }),
        );
        if (!tablePartsWhole(inputs, breakdown, key, reads))
          return partsText.cut(
            `\`${breakdown.by}\``,
            tableDatesText(inputs) !== undefined,
          );
        const found = tableRowParts(
          inputs,
          breakdown,
          { dataset, key, rows },
          reads,
          { changes: columns.filter(({ change }) => change), factsOf },
        );
        const tagsOf = (name: string) => facts.get(name)?.tags ?? [];
        const csv = linked ? (reads[0]?.answer.result_id ?? null) : null;
        if (found.gaps.size === 0)
          return { ...found, tagsOf, csv, moved: false };
        // The rows may be from before a publish and the parts from after it,
        // so the rows are read again before a difference is said.
        const metrics = [
          ...new Set([...found.gaps.values()].flat().map((gap) => gap.column)),
        ];
        const again = await everyRow(
          {
            dataset,
            ...tableColumnsQuery(key, metrics, { anonymous, date, range }),
          },
          false,
          true,
        );
        return tableRowsStand({ key, rows }, found.gaps, again.rows)
          ? { ...found, tagsOf, csv, moved: false }
          : {
              parts: found.parts,
              gaps: new Map<string, readonly PartsGap[]>(),
              tagsOf,
              csv,
              moved: true,
            };
      } catch (error) {
        const refused = partsText.refused(`\`${breakdown.by}\``);
        const unjoined = error instanceof TableJoinError;
        // A failed audit, a limit or an outage still ends the export.
        if (!unjoined && !notShown(error)) throw error;
        // Why they are refused names fields and tags, which the reader of a
        // public demo is not told.
        if (anonymous) return refused;
        if (unjoined) return error.message;
        return `${refused.slice(0, -1)}: ${
          locked(error)
            ? `a column they read is locked for everyone (\`${LINEAGE_UNTAGGED}\`) until the project declares who may see it.`
            : (error as Error).message
        }`;
      }
    }
    /**
     * Every row of a table whose metric columns come from several datasets,
     * through the queries the screen sends, joined on the row key. Each is
     * decided, masked and audited as any other.
     */
    async function joinedRows(
      inputs: CatalogBlock[string],
      schema: DatasetAnswer,
      parts: ReturnType<typeof tableParts>,
      linked: boolean,
      applied: ReturnType<typeof blockPeriods>,
    ) {
      const dates = await mapReads(parts, tableDate);
      const options = {
        entity: entity !== null,
        recordKey: tableRecordKey(inputs, page.record_types, anonymous),
        anonymous,
        range: applied.range,
      };
      const [{ dataset }, ...rest] = parts;
      const dateOf = (name: string) =>
        dates[parts.findIndex((part) => part.dataset === name)] ?? null;
      const built = tableQuery(inputs, schema, {
        ...options,
        date: dates[0] ?? null,
      });
      if (built === null)
        throw new Error("The table's dataset does not hold its rows.");
      const { aql, key, limit, page_size } = built;
      const fields = [...built.aliases, ...built.measures];
      const queries = rest.map(({ dataset, metrics }, index) => ({
        dataset,
        ...tableColumnsQuery(key, metrics, {
          ...options,
          date: dates[index + 1] ?? null,
        }),
      }));
      const { comparison: before, whole } = applied;
      const changing =
        before === null
          ? []
          : tableComparison(
              inputs,
              dataset,
              key,
              (name) => dateOf(name) !== null,
            ).map(({ dataset, metrics, dated, changing, beside }) => {
              const options = { anonymous, date: dateOf(dataset), beside };
              return {
                metrics,
                dated,
                changing,
                query: {
                  dataset,
                  ...tableColumnsQuery(key, metrics, {
                    ...options,
                    range: before,
                  }),
                },
                whole: whole && {
                  dataset,
                  ...tableColumnsQuery(key, metrics, {
                    ...options,
                    range: whole,
                  }),
                },
              };
            });
      const [main, ...beside] = await mapReads(
        [
          { dataset, aql, limit, page_size, fields },
          ...queries,
          ...changing.map((each) => each.query),
          ...changing.flatMap((each) => each.whole ?? []),
        ],
        (sent) => everyRow(sent, linked),
      );
      if (main === undefined) throw new Error("The table's rows are missing.");
      const others = beside.slice(0, queries.length);
      const compared = changing.map(
        ({ metrics, dated, changing, query }, index) => {
          const then = beside[queries.length + index]?.rows ?? [];
          const done =
            beside[queries.length + changing.length + index]?.rows ?? [];
          return {
            dataset: query.dataset,
            metrics,
            dated,
            changing,
            rows: then,
            cut: then.length >= query.limit,
            ...(whole && {
              whole: {
                rows: done,
                cut: done.length >= query.limit,
              },
            }),
          };
        },
      );
      const keyAlias = fields.find(({ name }) => name === key)?.alias ?? "";
      const answers = [main, ...beside];
      for (const { answer } of answers) {
        const problem = unappliedTableSplit(inputs, answer.warnings);
        if (problem !== undefined) throw new TableJoinError(problem);
      }
      checkTableJoinKeys(key, answers);
      const { rows: found, capped } = tableRowUnion(
        inputs,
        key,
        main.rows,
        compared.find((each) => each.dataset === dataset),
        limit,
        anonymous,
      );
      // A table of one dataset, read whole for a Total of its rows, joins nothing.
      const joined =
        rest.length === 0
          ? found
          : joinTableRows(
              key,
              found,
              rest.map((part, index) => ({
                ...part,
                rows: others[index]?.rows ?? [],
                limit,
              })),
            );
      const factsOf = await changeFacts(inputs, dataset, before !== null);
      const rows =
        before === null
          ? joined
          : withTableChanges(
              columnsOf(inputs),
              key,
              dataset,
              joined,
              compared,
              factsOf,
              rest.map((part, index) => ({
                ...part,
                rows: others[index]?.rows ?? [],
              })),
            );
      const csv = [main, ...others].flatMap(({ answer }, index) =>
        linked && answer.result_id !== null
          ? [
              `${parts[index]?.dataset ?? ""} /api/v1/query-results/${answer.result_id}.csv`,
            ]
          : [],
      );
      const keyMasked =
        main.answer.masked_fields?.some(({ field }) => field === keyAlias) ??
        false;
      const keyType = main.answer.columns.find(
        ({ name }) => name === keyAlias,
      )?.semantic_type;
      return {
        key,
        rows,
        csv,
        capped,
        masked: keyMasked,
        type: keyType ?? null,
        compared,
        factsOf,
      };
    }
    /** What each changing column's metric is, for its change (`tableChange`). */
    async function changeFacts(
      inputs: CatalogBlock[string],
      main: string,
      comparing: boolean,
    ) {
      const facts = new Map(
        await mapReads(
          columnsOf(inputs, comparing).flatMap(({ change }) =>
            change === undefined ? [] : [change.of],
          ),
          async ({ name, dataset = main }) => {
            const { tags, format } = await metric({
              dataset,
              metric: figureMetric(name),
            });
            return [name, { tags, format }] as const;
          },
        ),
      );
      return ({ name }: TableColumn) =>
        facts.get(name) ?? { tags: [], format: null };
    }
    /** The date field a table's query on one dataset filters, or null without one. */
    async function tableDate({ dataset, dated }: TablePart) {
      if (dated === undefined) return null;
      return (
        (await metric({ dataset, metric: figureMetric(dated) })).values?.date ??
        null
      );
    }
    /**
     * A table's Total row by metric: one query per dataset, without the rows,
     * or for a Total of the shown rows narrowed to their keys by one filter
     * more. Each is decided, masked and audited as any other query.
     */
    async function tableTotals(
      parts: readonly TablePart[],
      range: Range,
      narrow?: (typeof input)["filters"][number],
    ) {
      const narrowed =
        narrow === undefined
          ? input
          : { ...input, filters: [...input.filters, narrow] };
      const totals = await mapReads(
        parts.filter(({ metrics }) => metrics.length > 0),
        async (part) => {
          const { aql, fields } = tableTotalQuery(part.metrics, {
            date: await tableDate(part),
            range,
          });
          const { result } = await query({
            dataset: part.dataset,
            aql,
            input: narrowed,
          });
          return fields.map(({ name, alias }): [string, unknown] => [
            name,
            tableTotal(result.records[0]?.[result.fields.indexOf(alias)]),
          ]);
        },
      );
      return new Map(totals.flat());
    }
    async function renderBlock(
      kind: string,
      inputs: CatalogBlock[string],
      named: ReturnType<typeof refs>,
    ): Promise<string | null> {
      const applied = blockPeriods(kind, inputs);
      let pending = 0;
      function checkPending(part: string) {
        if (!anonymous) return;
        pending += Buffer.byteLength(part) + 2;
        if (bytes + pending > ANONYMOUS_ANSWER_BYTES)
          throw demoResultTooLarge(bytes + pending);
      }
      let text = "";
      if (kind === "app") {
        // Said once for each app, in the page's order: nothing was awaited yet.
        const said = viewNotInTheFile(inputs.view ?? "", page, cell);
        if (said === undefined || viewsSaid.has(said.app)) return null;
        viewsSaid.add(said.app);
        text = said.line;
      } else if (kind === "prose") text = prose(inputs.text);
      else if (kind === "kpi_tiles" && tilesUndated(inputs)) {
        // Read without the page's period: the latest figure, with no change.
        const tiles = await mapReads(named, async (ref): Promise<TileText> => {
          const read = { masked: false };
          const latest = await undatedValue(ref, () => (read.masked = true));
          if (latest === null && !read.masked && (await rulesOut(ref)))
            return { out: ref };
          const row = [figureName(ref), latest];
          checkPending(markdownRow(row));
          return { row };
        });
        text = tileTable(["Metric", "Latest"], tiles, checkPending);
        const parts = await tileBreakdowns(
          withoutTiles(inputs, tiles),
          named,
          checkPending,
        );
        text = [text, ...parts].join("\n\n");
      } else if (kind === "kpi_tiles") {
        const tiles = await mapReads(named, async (ref): Promise<TileText> => {
          const read = { notMissing: false };
          const own = figurePeriods(ref, applied);
          const [current, prior, whole] = await mapReads(
            [own.range, own.comparison, own.whole],
            (range) =>
              range
                ? value(ref, range, () => (read.notMissing = true))
                : Promise.resolve(null),
          );
          // Only a tile without a number is left out, so none can be hidden.
          if (
            current === null &&
            prior === null &&
            !read.notMissing &&
            (await rulesOut(ref))
          )
            return { out: ref };
          const base = own.whole === undefined ? current : (whole ?? null);
          const change =
            base !== null && prior !== null && Number(prior) !== 0
              ? `${String(((Number(base) - Number(prior)) / Math.abs(Number(prior))) * 100)}%${until(own)}`
              : "";
          const row = [`${figureName(ref)}${ended(own)}`, current, change];
          checkPending(markdownRow(row));
          return { row };
        });
        text = tileTable(["Metric", "Value", "Change"], tiles, checkPending);
        const parts = await tileBreakdowns(
          withoutTiles(inputs, tiles),
          named,
          checkPending,
        );
        text = [text, ...parts].join("\n\n");
      } else if (kind === "waterfall") {
        text = await waterfallTable(inputs);
      } else if (kind === "notice" && named[0]) {
        const current = await value(named[0], applied.range);
        if (current !== null && Number(current) !== 0)
          text = prose(inputs.text).replaceAll("{value}", cell(current));
      } else if (kind === "trend") {
        const trend = trendRanges(inputs, applied);
        const { grain } = trend;
        // Days the period holds and no whole step does are not in the table.
        const covered = coveredDays(inputs, applied, trend) !== null;
        const perMetric = await mapReads(named, async (ref) => {
          const detail = await metric(ref);
          const date = detail.values?.date;
          if (!date) return [];
          const ranges = [
            { label: "Current", range: trend.range },
            ...(inputs.compare !== false && trend.comparison !== null
              ? [
                  {
                    label: trendComparisonName(
                      grain,
                      applied.compare,
                      trendGrain(inputs, applied),
                    ),
                    range: trend.comparison,
                  },
                ]
              : []),
          ];
          return mapReads(ranges, async ({ label, range }) => {
            const answer = await query({
              dataset: ref.dataset,
              // The series the screen sends, so the page read answers it.
              aql: seriesAql(figureAql(ref), date, range, grain),
              input,
              limit: 1000,
              page_size: 1000,
            });
            // Its columns read as the metric's own: the period, then the metric.
            const columns = answer.result.fields.map((field) =>
              field === "bucket"
                ? "period"
                : field === "value"
                  ? (ref.label ?? ref.metric)
                  : field,
            );
            // The last step that is not whole says so beside its period, as
            // the chart does: "to date" or how many of its days it holds.
            const bucket = answer.result.fields.indexOf("bucket");
            const step = answer.result.records.at(-1)?.[bucket];
            let marked: string | null = null;
            if (label === "Current" && typeof step === "string") {
              const words = unfinishedWords(step, grain, {
                period: applied.period,
                range,
                steppedBack: applied.steppedBack,
                soFar: applied.soFar,
                through: applied.through,
              });
              if (words !== null) marked = `${step} ${words}`;
            }
            const records =
              marked === null
                ? answer.result.records
                : answer.result.records.map((record, index) =>
                    index === answer.result.records.length - 1
                      ? record.map((each, at) =>
                          at === bucket ? marked : each,
                        )
                      : record,
                  );
            const days = covered ? `, ${range.start} to ${range.end}` : "";
            const table = `### ${cell(figureName(ref, `${ref.dataset}.${ref.metric}`))} (${label}${days})\n\n${markdownTable(columns, records)}`;
            checkPending(table);
            return table;
          });
        });
        text = perMetric.flat().join("\n\n");
      } else if (kind === "table") {
        if (typeof inputs.rows !== "string") return null;
        const first = named[0];
        const declared = tableDataset(inputs);
        const catalog =
          declared === undefined
            ? (
                await read(() => deps.catalog.catalogTree(principal))
              ).datasets.map((entry) => entry.name)
            : [declared];
        const schemas = new Map<string, Promise<DatasetAnswer>>();
        const schemaOf = (dataset: string) => {
          let schema = schemas.get(dataset);
          if (schema === undefined) {
            schema = read(() =>
              deps.catalog.getDataset(principal, { name: dataset }),
            );
            schemas.set(dataset, schema);
          }
          return schema;
        };
        // The dataset the screen and the API read choose: the first holding
        // everything the table reads, its filtered fields too.
        const candidates =
          declared === undefined
            ? await tableDatasetOrder(
                inputs,
                catalog,
                schemaOf,
                input.filters.map((filter) => filter.field),
              )
            : catalog;
        for (const dataset of candidates) {
          // An unnamed table passes over only a dataset the reader may not see.
          const schema =
            declared === undefined
              ? await schemaOf(dataset).catch((error: unknown) => {
                  passOverHidden(error);
                  return undefined;
                })
              : await schemaOf(dataset);
          if (schema === undefined) continue;
          const model = schema.models.find((entry) =>
            entry.fields.some(
              (field) => `${entry.name}.${field.name}` === inputs.rows,
            ),
          );
          if (
            !model &&
            !schema.dimensions.some((field) => field.name === inputs.rows)
          )
            continue;
          // A plan with no complete day to be compared over is in no query, and
          // its cells stay empty. Each dataset keeps the date it is read by.
          const waiting = tableWaiting(inputs, applied, dataset);
          const readable = tableWithout(
            inputs,
            waiting,
            dataset,
          ) as typeof inputs;
          const dated = new Map(
            tableParts(inputs, dataset).map((part) => [
              part.dataset,
              part.dated,
            ]),
          );
          const [main, ...joining] = tableParts(readable, dataset);
          const dateOwn = (part: typeof main) => ({
            ...part,
            dated: dated.get(part.dataset),
          });
          const parts: ReturnType<typeof tableParts> = [
            dateOwn(main),
            ...joining.map(dateOwn),
          ];
          const over = totalsOver(inputs);
          // A Total of the shown rows needs every row's key, so such a table
          // reads its rows whole, as a table of several datasets does.
          // So does one that shows a change, which is placed on its row by key.
          const shownColumns = columnsOf(inputs, applied.comparison !== null);
          const changing = shownColumns.flatMap(({ name, change }) =>
            change === undefined ? [] : [{ name, of: change.of }],
          );
          const grouped =
            tableSplitsOf(inputs).length > 0 ||
            columnsOf(inputs).some((column) => column.change !== undefined);
          const breakdown = tableBreakdown(inputs);
          const openRows =
            breakdown === undefined
              ? undefined
              : context?.openRows?.get(inputs);
          const opens =
            openRows !== undefined &&
            (openRows.all || openRows.named.length > 0);
          // A row is not opened without every row's key. And a table whose rows
          // open and that declares no sort is sorted here, as on the screen: a
          // mask can allow a metric and let no query sort by it.
          const joins =
            grouped ||
            waiting.length > 0 ||
            parts.length > 1 ||
            over === "rows" ||
            opens ||
            (breakdown !== undefined && inputs.sort === undefined);
          const detail =
            first && !joins
              ? await metric({ dataset, metric: first.metric })
              : null;
          const date =
            parts[0].dated === undefined ? undefined : detail?.values?.date;
          const qualify = (field: string) =>
            field.includes(".") || !model ? field : `${model.name}.${field}`;
          type Column =
            | {
                kind: "dimension" | "metric" | "change";
                name: string;
                /** Display labels do not change the measure used for sorting. */
                heading?: string;
                limited?: boolean;
                alias: string;
                expression: string;
              }
            | {
                kind: "record";
                name: string;
                type: string;
                show: "latest" | "count";
              };
          const columns = [
            inputs.rows,
            ...(Array.isArray(inputs.columns) ? inputs.columns : []),
          ]
            .filter(
              (column) =>
                !anonymous ||
                typeof column === "string" ||
                !("record" in column),
            )
            .flatMap((column, index): Column[] => {
              const alias = `column_${String(index)}`;
              if (typeof column === "string" || "dimension" in column) {
                const field =
                  typeof column === "string" ? column : column.dimension;
                return [
                  {
                    kind: "dimension",
                    name: field,
                    heading:
                      typeof column === "string" ? undefined : column.label,
                    alias,
                    expression: qualify(field),
                  },
                ];
              }
              if ("metric" in column) {
                const name = figureAql(column);
                const shown: Column = {
                  kind: "metric",
                  name,
                  heading: figureName(column),
                  limited: column.where !== undefined,
                  alias,
                  expression: name,
                };
                const change = changing.find((each) => each.of.name === name);
                return change === undefined
                  ? [shown]
                  : [
                      shown,
                      {
                        kind: "change",
                        name: change.name,
                        heading: `${shown.heading ?? name} change`,
                        alias: "",
                        expression: "",
                      },
                    ];
              }
              return [
                {
                  kind: "record",
                  name: `record:${column.record}${column.show === "count" ? "_count" : ""}`,
                  type: column.record,
                  show: column.show,
                },
              ];
            });
          const recordColumns = columns.filter(
            (column) => column.kind === "record",
          );
          const key =
            page.record_types.find((type) => type.entity === inputs.rows)
              ?.key ??
            qualify(
              model?.fields.find((field) => field.primary_key)?.name ??
                inputs.rows,
            );
          const dimensions = columns.flatMap((column) =>
            column.kind === "dimension"
              ? [`${column.alias}: ${column.expression}`]
              : [],
          );
          if (recordColumns.length) dimensions.push(`record_key: ${key}`);
          // The label reads in the first column instead of the row key.
          const label = tableLabel(inputs);
          if (label !== undefined) dimensions.push(`row_label: ${label}`);
          const measures = columns.flatMap((column) =>
            column.kind === "metric"
              ? [`${column.alias}: ${column.expression}`]
              : [],
          );
          // The rows open in the table's declared order, as on the screen.
          const declaredSort = tableSortColumn(shownColumns, inputs.sort)?.name;
          const fallback =
            (grouped || breakdown !== undefined) &&
            declaredSort === undefined &&
            (inputs.sort === undefined || inputs.sort !== label);
          const sort = fallback
            ? (shownColumns.find((column) => column.kind === "metric")?.name ??
              inputs.rows)
            : (declaredSort ?? inputs.sort);
          const sortsChange = changing.some(({ name }) => name === sort);
          const sortAlias =
            label !== undefined && sort === label
              ? "row_label"
              : columns.flatMap((column) =>
                  column.kind !== "record" && column.name === sort
                    ? [column.alias]
                    : [],
                )[0];
          const sortMetric = columns.some(
            (column) => column.kind === "metric" && column.name === sort,
          );
          // anfra takes two limited measures of one metric for the same one when
          // it sorts, and orders by the first: the sorted one goes first.
          if (
            sortMetric &&
            columns.some((column) => column.kind === "metric" && column.limited)
          ) {
            const at = measures.findIndex((measure) =>
              measure.startsWith(`${sortAlias ?? ""}: `),
            );
            measures.unshift(...measures.splice(at, 1));
          }
          const direction =
            !fallback &&
            (inputs.direction === "asc" || inputs.direction === "desc")
              ? inputs.direction
              : fallback || sortMetric || sortsChange
                ? "desc"
                : "asc";
          const sorts =
            sortAlias === undefined
              ? ""
              : ` sorts { ${sortAlias} ${direction} }`;
          const linked = !anonymous && page.csv && inputs.csv !== false;
          /** A change in words a reader cannot mistake for the metric's own value. */
          const saidChange = (name: string, value: unknown) => {
            if (typeof value !== "number") return "";
            const change = shownColumns.find(
              (column) => column.name === name,
            )?.change;
            if (change === undefined || joined === null) return "";
            return percentFormat(joined.factsOf(change.of).format)
              ? `${String(value * 100)} pp`
              : change.as === "percent"
                ? `${String(value * 100)}%`
                : value;
          };
          const size =
            typeof inputs.page_size === "number" ? inputs.page_size : 50;
          // Sorted by its first column's field, or by nothing, a table follows
          // the project's order of that field's values, as on the screen.
          const sortedBy =
            typeof sort === "string" ? sort : (label ?? inputs.rows);
          const order =
            sortedBy === inputs.rows || sortedBy === label
              ? page.value_names?.[qualify(sortedBy)]?.order
              : undefined;
          const descending = typeof sort === "string" && direction === "desc";
          let joined: Awaited<ReturnType<typeof joinedRows>> | null = null;
          try {
            joined = joins
              ? await joinedRows(readable, schema, parts, linked, applied)
              : null;
          } catch (error) {
            if (!(error instanceof TableJoinError)) throw error;
            text = error.message;
            break;
          }
          const answer =
            joined === null
              ? await query(
                  {
                    dataset,
                    aql: `explore { dimensions { ${dimensions.join(", ")} } ${measures.length ? `measures { ${measures.join(", ")} }` : ""} ${date ? `filters { ${rangeFilter(date, applied.range)} }` : ""}${sorts} }`,
                    input,
                    limit: 50000,
                    // The order is applied here, so every row is needed first.
                    page_size: order === undefined ? size : 1000,
                  },
                  linked,
                )
              : null;
          /** The shown rows, whichever way they were read. */
          let shown: {
            key: string | null;
            label: unknown;
            value: (column: Exclude<Column, { kind: "record" }>) => unknown;
            /** The row by its fields' names, where the table was read whole. */
            row?: Record<string, unknown>;
          }[] = [];
          let total = 0;
          let csv = "";
          if (answer !== null) {
            const problem = unappliedTableSplit(inputs, answer.warnings);
            if (problem !== undefined) {
              text = problem;
              break;
            }
            const { fields, records } = answer.result;
            const orderedBy = fields.indexOf(
              sortedBy === label
                ? "row_label"
                : (columns.flatMap((column) =>
                    column.kind === "dimension" && column.name === sortedBy
                      ? [column.alias]
                      : [],
                  )[0] ?? ""),
            );
            const inOrder =
              order === undefined
                ? records.slice(0, size)
                : orderTableRows(
                    records.map((row) => ({
                      row,
                      by: row[orderedBy],
                      key: row[fields.indexOf("record_key")],
                    })),
                    (each) => each.by,
                    { key: "key", descending, order },
                  )
                    .slice(0, size)
                    .map((each) => each.row);
            shown = inOrder.map((row) => ({
              key: recordKey(row[fields.indexOf("record_key")]),
              label: row[fields.indexOf("row_label")],
              value: (column) => row[fields.indexOf(column.alias)],
            }));
            total = answer.total_rows;
            if (linked && answer.result_id !== null)
              csv = ` CSV: /api/v1/query-results/${answer.result_id}.csv`;
          } else if (joined !== null) {
            const { key, rows } = joined;
            const ordered =
              typeof sort !== "string" && order === undefined
                ? rows
                : orderTableRows(rows, (row) => row[sortedBy], {
                    key,
                    descending,
                    order,
                  });
            shown = ordered.slice(0, size).map((row) => ({
              key: recordKey(row[key]),
              label: label === undefined ? null : row[label],
              value: (column) => row[column.name],
              row,
            }));
            total = rows.length;
            if (joined.csv.length > 0)
              csv = ` CSV of each dataset: ${joined.csv.join(", ")}`;
          }
          const partsCsv = (id: string | null | undefined) =>
            id == null
              ? ""
              : `${csv === "" ? " CSV of" : "; CSV of"} every row's parts: /api/v1/query-results/${id}.csv`;
          const keys = [
            ...new Set(
              shown.map(({ key }) => key).filter((key) => key !== null),
            ),
          ];
          const records = new Map<string, RecordAnswer[]>();
          for (const type of new Set(
            recordColumns.map((column) => column.type),
          )) {
            const result = keys.length
              ? await (readLane === null
                  ? deps.records.listByKeys(principal, type, keys)
                  : readLane(() =>
                      deps.records.listByKeys(principal, type, keys),
                    ))
              : { records: [] };
            records.set(type, result.records);
          }
          const rows = shown.map(({ key, label, value }) =>
            columns.map((column, index) => {
              if (index === 0 && typeof label === "string" && label !== "")
                return shownAs(label, qualify(tableLabel(inputs) ?? ""));
              if (column.kind === "dimension")
                return shownAs(value(column), column.expression);
              if (column.kind === "change")
                return saidChange(column.name, value(column));
              if (column.kind !== "record") return value(column);
              const joined = (records.get(column.type) ?? [])
                .filter((record) => key !== null && record.key === key)
                .sort((left, right) =>
                  right.updated_at.localeCompare(left.updated_at),
                );
              return column.show === "count"
                ? joined.length
                : joined[0]
                  ? Object.values(joined[0].fields)
                      .map((value) =>
                        typeof value === "string"
                          ? value
                          : JSON.stringify(value),
                      )
                      .join(" · ")
                  : "";
            }),
          );
          // As the screen heads them: the page's own words, else the field's.
          const headings = columns.map((column, index) => {
            if ("heading" in column && column.heading !== undefined)
              return column.heading;
            const field =
              index === 0 && label !== undefined ? label : column.name;
            // The dimension's governed label, where the page was given it.
            const governed =
              column.kind === "record"
                ? undefined
                : page.descriptions?.dimensions[qualify(field)]?.label;
            return governed ?? pivotHeading(field);
          });
          const isOpen = (row: Record<string, unknown> | undefined) =>
            openRows !== undefined &&
            row !== undefined &&
            joined !== null &&
            rowIsOpen(openRows, tableText(row[joined.key]));
          /** What to know of the open rows' parts, each a quoted line under the table. */
          const said: string[] = [];
          const anyOpen = shown.some(({ row }) => isOpen(row));
          // Nothing is read for a row the table does not show.
          const found =
            anyOpen && breakdown !== undefined && joined !== null
              ? await openParts(
                  readable,
                  breakdown,
                  { dataset, key: joined.key, rows: joined.rows },
                  linked,
                  applied,
                )
              : undefined;
          // An open row is followed by its parts, named in a column of their own.
          const withParts = anyOpen && typeof found === "object";
          if (anyOpen && typeof found === "string") said.push(found);
          if (withParts && found.moved) said.push(partsText.moved());
          /** A row's lines: itself, and its parts where it stands open. */
          const linesOf = (line: unknown[], row?: Record<string, unknown>) => {
            if (!withParts) return [line];
            const [first, ...rest] = line;
            const lines = [[first, "", ...rest]];
            if (
              !isOpen(row) ||
              row === undefined ||
              joined === null ||
              breakdown === undefined
            )
              return lines;
            const { by } = breakdown;
            const under = partsKey(row, joined.key);
            const own = found.parts.get(under) ?? [];
            const gaps = found.gaps.get(under) ?? [];
            const name = lineStart(first) || "No value";
            const say = (words: string) => said.push(`${name}: ${words}`);
            if (own.length === 0 && gaps.length === 0)
              say(
                partsText.none(
                  `\`${by}\``,
                  tableDatesText(inputs) !== undefined,
                ),
              );
            const bySort = sortMetric || sortsChange ? tableText(sort) : by;
            const ordered = orderTableRows(own, (part) => part[bySort], {
              key: by,
              descending: direction === "desc",
            });
            const { shown: drawn, more } = firstParts(ordered);
            for (const part of drawn)
              lines.push([
                first,
                tableText(part[by]) === "" ? "No value" : shownAs(part[by], by),
                ...columns
                  .slice(1)
                  .map((column) =>
                    column.kind === "metric"
                      ? part[column.name]
                      : column.kind === "change"
                        ? saidChange(column.name, part[column.name])
                        : "",
                  ),
              ]);
            if (more > 0) say(partsText.more(more));
            const heading = (name: string) =>
              headings[columns.findIndex((column) => column.name === name)] ??
              name;
            for (const { kind, columns: about } of tablePartsNotes(
              readable,
              breakdown,
              row,
              own,
              found.tagsOf,
            ))
              say(
                partsText.note(
                  kind,
                  `\`${by}\``,
                  name,
                  about?.map(heading).join(", "),
                ),
              );
            for (const { column, sum } of gaps)
              say(
                partsText.gap(
                  String(sum),
                  heading(column),
                  tableText(row[column]),
                ),
              );
            return lines;
          };
          text = markdownTable(
            withParts && breakdown !== undefined
              ? [headings[0], pivotHeading(breakdown.by), ...headings.slice(1)]
              : headings,
            rows.flatMap((line, at) => linesOf(line, shown[at]?.row)),
          );
          // A Total of the shown rows covers every row the table read, the
          // ones past the first page included.
          const narrowing =
            over === "rows" && joined !== null
              ? tableRowsFilter(joined.key, joined.rows, joined)
              : null;
          const rowsFilter =
            narrowing !== null && "filter" in narrowing && total > 0
              ? narrowing.filter
              : undefined;
          let totalMissing =
            narrowing !== null && "missing" in narrowing
              ? narrowing.missing
              : undefined;
          let totals: Map<string, unknown> | undefined;
          /** The Total of both periods, and each change between them. */
          const totalled = async (
            narrow?: (typeof input)["filters"][number],
          ) => {
            const before = applied.comparison;
            const compared =
              before === null || joined === null
                ? []
                : joined.compared.map(({ dataset, changing, dated }) => ({
                    dataset,
                    metrics: changing,
                    dated,
                  }));
            const { whole } = applied;
            const [now, then, done] = await mapReads(
              [
                { parts, range: applied.range },
                ...(before === null || compared.length === 0
                  ? []
                  : [
                      { parts: compared, range: before },
                      ...(whole ? [{ parts: compared, range: whole }] : []),
                    ]),
              ],
              ({ parts, range }) => tableTotals(parts, range, narrow),
            );
            return new Map<string, unknown>([
              ...(now ?? []),
              ...Object.entries(
                then === undefined || joined === null
                  ? {}
                  : tableTotalChanges(
                      shownColumns,
                      Object.fromEntries(done ?? now ?? []),
                      Object.fromEntries(then),
                      joined.factsOf,
                    ),
              ),
            ]);
          };
          if (over === "all") totals = await totalled();
          else if (rowsFilter !== undefined)
            try {
              totals = await totalled(rowsFilter);
            } catch (error) {
              // The rows stand without their total, which says why. A failed
              // audit, a limit or an unavailable service still ends the block.
              if (!refusal(error)) throw error;
              totalMissing = tableRowsRefused(
                locked(error)
                  ? `A column it reads is locked for everyone (\`${LINEAGE_UNTAGGED}\`) until the project declares who may see it.`
                  : error.message,
              );
            }
          if (totals !== undefined) {
            const answered = totals;
            const [line = []] = linesOf(
              columns.map((column, index) =>
                index === 0
                  ? tableTotalLabel(over === "rows" ? total : undefined)
                  : column.kind === "metric"
                    ? answered.get(column.name)
                    : column.kind === "change"
                      ? saidChange(column.name, answered.get(column.name))
                      : "",
              ),
            );
            text += `\n${markdownRow(line)}`;
          }
          if (said.length > 0)
            text += `\n\n${said.map((line) => `> ${line.replaceAll(/[\r\n]+/g, " ")}`).join("\n>\n")}`;
          if (breakdown !== undefined && openRows !== undefined) {
            const held = new Set(
              shown.map(({ row }) =>
                row === undefined || joined === null
                  ? ""
                  : tableText(row[joined.key]),
              ),
            );
            const left = partsText.left(`\`${breakdown.by}\``, {
              closed: shown.filter(({ row }) => !isOpen(row)).length,
              shown: shown.length,
              missing: openRows.all
                ? 0
                : openRows.named.filter((name) => !held.has(name)).length,
            });
            const prefix = openRowsPrefix(openRows.place);
            const key =
              joined?.key ??
              tableQuery(inputs, schema, {
                entity: entity !== null,
                recordKey: tableRecordKey(inputs, page.record_types, anonymous),
                anonymous,
                date: null,
                range: applied.range,
              })?.key ??
              inputs.rows;
            if (left !== undefined)
              text += `\n\n${left} Open a row by its \`${key}\` with the filter \`${prefix}open\`, or every row with \`${prefix}openall\` as 1.`;
          }
          const others = tableSplitsOf(inputs).filter(
            ({ rows }) => rows !== inputs.rows,
          );
          const splitKey = splitKeys.get(inputs);
          if (others.length > 0 && splitKey !== undefined)
            text += `\n\nSplit by \`${inputs.rows}\`. Read it by another with the filter \`${splitKey}\`: ${others.map(({ rows }) => `\`${rows}\``).join(", ")}.`;
          if (changing.length > 0)
            text += `\n\nChanges are${applied.whole ? ` of ${applied.whole.start} to ${applied.whole.end}` : ""} on ${applied.comparison?.start ?? ""} to ${applied.comparison?.end ?? ""}.`;
          const dates = tableDatesText(inputs);
          text += `\n\n${dates === undefined ? "" : `${dates}. `}First ${String(shown.length)} of ${String(total)} rows.${shown.length < total ? (totals === undefined ? "" : over === "all" ? " The total covers every row." : ` The total covers all ${String(total)} rows.`) : ""}${totalMissing === undefined ? "" : ` ${totalMissing}`}${csv}${typeof found === "object" ? partsCsv(found.csv) : ""}`;
          if (joined?.capped)
            text += " This demo table is limited to 2,000 groups.";
          break;
        }
      } else if (kind === "profit_and_loss") {
        text = await statementTable(inputs, checkPending);
      } else if (kind === "pivot") {
        // Each metric as its own grid, rows down and columns across, through
        // the builder the page read and the browser send.
        const pivot = pivotOf(inputs);
        const dataset = pivot === null ? null : pivotDataset(pivot);
        if (pivot === null || dataset === null) return null;
        const grids: string[] = [];
        for (const ref of pivot.metrics) {
          const detail = await metric({ dataset, metric: ref.metric });
          const date = detail.values?.date;
          const write = (value: unknown) =>
            pivotText(value, detail.format, deps.brand);
          const alias = pivotAliases(pivot, ref.metric);
          // Only the cells' answer is linked as the pivot's CSV.
          const linked = !anonymous && page.csv && inputs.csv !== false;
          const read = async (part: PivotPart) => {
            const answer = await query(
              {
                dataset,
                ...pivotQuery(
                  pivot,
                  ref.metric,
                  date ?? null,
                  applied.range,
                  part,
                  { anonymous },
                ),
                input,
              },
              linked && part === "cells",
            );
            const { fields, records } = answer.result;
            const at = (row: readonly unknown[], name: string) =>
              row[fields.indexOf(name)];
            return {
              answer,
              cells: records.map((row) => ({
                r: pivotLabel(at(row, alias.r)),
                c: pivotLabel(at(row, alias.c)),
                v: at(row, alias.v),
              })),
            };
          };
          const { answer, cells: first } = await read("cells");
          // Only the first page is read. When the answer holds more cells, its
          // last row may be cut through, so it is left out like the browser does.
          const cut = answer.result.records.length < answer.total_rows;
          const cells = cut ? pivotWholeRows(first) : first;
          const byLabel = (left: string, right: string) =>
            left.localeCompare(right, undefined, { numeric: true });
          const rows = [...new Set(cells.map((entry) => entry.r))].sort(
            byLabel,
          );
          const columns = [...new Set(cells.map((entry) => entry.c))].sort(
            byLabel,
          );
          const values = new Map(
            cells.map((entry) => [`${entry.r}\u0000${entry.c}`, entry.v]),
          );
          const { rows: shownRows, columns: shownColumns } = pivotShown(
            rows,
            columns,
            {
              rows: page.value_names?.[pivot.rows]?.order,
              columns: page.value_names?.[pivot.columns]?.order,
            },
          );
          // Each total is its own query: a rate or a distinct count does not add up.
          const totals = pivot.totals
            ? {
                rows: new Map(
                  (await read("rows")).cells.map((entry) => [entry.r, entry.v]),
                ),
                columns: new Map(
                  (await read("columns")).cells.map((entry) => [
                    entry.c,
                    entry.v,
                  ]),
                ),
                grand: (await read("grand")).cells[0]?.v,
              }
            : null;
          const body = shownRows.map((row) => [
            shownAs(row, pivot.rows),
            ...shownColumns.map((column) =>
              write(values.get(`${row}\u0000${column}`)),
            ),
            ...(totals === null ? [] : [write(totals.rows.get(row))]),
          ]);
          const grid = `### ${cell(figureName(ref))}\n\n${markdownTable(
            [
              pivotHeading(pivot.rows),
              ...shownColumns.map((column) => shownAs(column, pivot.columns)),
              ...(totals === null ? [] : ["Total"]),
            ],
            totals === null
              ? body
              : [
                  ...body,
                  [
                    "Total",
                    ...shownColumns.map((column) =>
                      write(totals.columns.get(column)),
                    ),
                    write(totals.grand),
                  ],
                ],
          )}\n\n${String(shownRows.length)} of ${String(rows.length)} rows and ${String(shownColumns.length)} of ${String(columns.length)} columns from the first ${String(answer.result.records.length)} of ${String(answer.total_rows)} cells${cells.length < first.length ? "; the last row, which may be cut partway, is left out" : ""}.${totals !== null && (cut || rows.length > shownRows.length || columns.length > shownColumns.length) ? " Totals cover every row and column." : ""}${linked && answer.result_id !== null ? ` CSV: /api/v1/query-results/${answer.result_id}.csv` : ""}`;
          checkPending(grid);
          grids.push(grid);
        }
        text = grids.join("\n\n");
      } else if (kind === "alerts") {
        const rules = Array.isArray(inputs.rules)
          ? inputs.rules.filter(
              (name): name is string => typeof name === "string",
            )
          : [];
        const answers =
          (await shared?.alerts(inputs, rules)) ??
          (await inQueryLane(() => deps.alerts.evaluate(principal, rules)));
        named.push(
          ...answers
            .filter((answer) => answer.groups.some((group) => group.triggered))
            .map((answer) => answer.metric),
        );
        text = answers
          .flatMap((answer) => [
            ...answer.groups
              .filter((group) => group.triggered)
              .map((group) => `- ${answer.rule}: ${cell(group.value)}`),
            // A metric masked for the requester evaluates to null: say so.
            ...(answer.masked_fields ?? []).map(
              (entry) =>
                `- ${answer.rule}: ${cell(entry.field)} is masked for you by the policy tag ${cell(entry.tag)}`,
            ),
          ])
          .join("\n");
      } else if (kind === "map") {
        const first = refs(inputs.metrics)[0];
        if (first === undefined) return null;
        text = await mapTable(inputs, first);
      } else if (kind === "statement") {
        let title = parameter ?? entity?.value ?? "Statement";
        if (entity && inputs.label !== undefined) {
          if (
            typeof inputs.label !== "string" ||
            !/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/u.test(inputs.label) ||
            typeof inputs.dataset !== "string"
          )
            throw new ServiceError(
              400,
              "invalid_query",
              "The statement label needs a declared entity dimension and dataset.",
            );
          const answer = await query({
            dataset: inputs.dataset,
            aql: `explore { dimensions { entity_name: ${inputs.label} } }`,
            limit: 2,
            input,
          });
          if (answer.total_rows > 1)
            throw new ServiceError(
              400,
              "invalid_query",
              "The statement label must name one value for this entity key.",
            );
          const label: unknown =
            answer.result.records[0]?.[
              answer.result.fields.indexOf("entity_name")
            ];
          if (typeof label === "string" && label !== "")
            title = shownAs(label, inputs.label);
        }
        text = `### ${cell(title)}\n\nPeriod: ${applied.range.start} to ${applied.range.end}.`;
      } else if (kind === "records") {
        if (anonymous || !entity || typeof inputs.type !== "string")
          return null;
        const type = inputs.type;
        const keys = [parameter ?? entity.value];
        const answer = await (readLane === null
          ? deps.records.listByKeys(principal, type, keys)
          : readLane(() => deps.records.listByKeys(principal, type, keys)));
        text = answer.records
          .map(
            (record) =>
              `- ${record.updated_at}: ${Object.entries(record.fields)
                .map(([key, value]) => `${key}: ${cell(value)}`)
                .join("; ")}`,
          )
          .join("\n");
      } else if (kind === "equation") {
        const first = named[0];
        if (!first) return null;
        const detail = await metric(first);
        const children = detail.where_it_sits?.children ?? [];
        const terms = children.map((child) => ({
          dataset: child.dataset ?? first.dataset,
          metric: child.metric,
        }));
        text = detail.where_it_sits?.incomplete
          ? `Not visible to you = ${first.metric}`
          : children
              .map(
                (child, index) =>
                  `${child.sign === -1 ? "- " : index ? "+ " : ""}${child.metric}`,
              )
              .join(" ") + ` = ${first.metric}`;
        const rows = await mapReads([...terms, first], async (ref) => {
          const [current, prior, whole] = await mapReads(
            [applied.range, applied.comparison, applied.whole],
            (range) => (range ? value(ref, range) : Promise.resolve(null)),
          );
          const change = changeText(
            applied.whole === undefined ? current : (whole ?? null),
            prior,
          );
          const row = [
            ref.metric,
            current,
            change ? `${change}${until(applied)}` : change,
          ];
          checkPending(markdownRow(row));
          return row;
        });
        text += `\n\n${markdownTable(["Metric", "Value", "Change"], rows)}`;
        named.push(...terms);
      } else if (kind === "bridge" || kind === "drivers") {
        const first = named[0];
        if (!first) return null;
        const root = await read(() =>
          deps.catalog.metricEdges(principal, {
            name: `${first.dataset}.${first.metric}`,
          }),
        );
        const ranges = {
          current: applied.range,
          comparison: applied.comparison,
        };
        const lines: string[] = [];
        const add = (line: string) => {
          checkPending(line);
          lines.push(line);
        };
        if (kind === "bridge") {
          const answer = await explainBridge(explainReaders, root, ranges);
          for (const line of answer.lines) {
            if (!line.visible) {
              add("- Not visible to you");
              continue;
            }
            const mark =
              line.kind === "subtotal"
                ? "(=) "
                : line.kind === "step"
                  ? line.sign === -1
                    ? "(-) "
                    : "(+) "
                  : "";
            add(
              `- ${mark}${line.short_name ?? line.label ?? line.metric}: ${cell(line.value)}${share(line.share)}`,
            );
            named.push({ dataset: line.dataset, metric: line.metric });
          }
          if (answer.truncated)
            add(
              `Some lines are left out: a bridge shows at most ${String(MAX_LINES)} lines and six levels.`,
            );
        } else {
          const answer = await explainDrivers(explainReaders, root, ranges);
          if (answer.sentence) add(answer.sentence);
          for (const term of answer.terms)
            if (term.visible)
              named.push({ dataset: term.dataset, metric: term.metric });
          if (answer.influences.length) add("### What moves it");
          for (const influence of answer.influences) {
            if (!influence.visible) {
              add("- Not visible to you");
              continue;
            }
            add(
              `- ${influence.short_name ?? influence.label ?? influence.metric}${influence.direction ? `: ${influence.direction}` : ""}.${influence.reason ? ` ${metricLinkWords(influence.reason)}` : ""}${influence.current !== null ? ` Now ${cell(influence.current)}${influence.prior !== null ? `, change ${changeText(influence.current, influence.prior)}` : ""}.` : ""}`,
            );
            named.push({
              dataset: influence.dataset,
              metric: influence.metric,
            });
          }
        }
        text = lines.join("\n");
      } else if (kind === "metric_card") {
        const docs = await mapReads(named, metric);
        text = docs
          .map((detail) =>
            [
              detail.label ?? detail.name,
              detail.definition,
              ...Object.entries(detail.documentation ?? {}).map(
                ([title, text]) => `### ${title}\n\n${text}`,
              ),
              detail.definition_hidden
                ? "Formula: Not visible to you."
                : detail.formula,
              detail.who_may_see,
              ...(detail.moves_with ?? []).map(
                (move) =>
                  `${move.label ?? move.metric}: ${move.direction}. ${move.reason}`,
              ),
            ]
              .filter(Boolean)
              .join("\n\n"),
          )
          .map(metricLinkWords)
          .join("\n\n");
        named.push(
          ...docs.flatMap((detail) =>
            (detail.moves_with ?? []).map((move) => ({
              dataset: move.dataset,
              metric: move.metric,
            })),
          ),
        );
      } else if (kind === "naming") {
        text =
          "Kind, subject, qualifier, VAT basis, currency.\n\nKind: count, total, average, median, percentile, share, rate, ratio, snapshot or plan.\n\nSubject: the business thing counted or measured.\n\nQualifier: deduction stage, then basis, then unit.\n\nMoney metrics say excl VAT or incl VAT. Currency is named only for a dataset with more than one currency.";
      } else if (kind === "glossary") {
        const tree = await read(() => deps.catalog.catalogTree(principal));
        const terms = await mapReads(
          tree.terms.filter(
            (term) => inputs.group === undefined || term.group === inputs.group,
          ),
          (term) =>
            read(() => deps.catalog.getTerm(principal, { name: term.id })),
        );
        text =
          "### Glossary\n\n" +
          terms
            .map(
              (term) =>
                `- ${term.label ?? term.name}: ${metricLinkWords(term.definition ?? "")}`,
            )
            .join("\n");
      } else if (["areas", "metrics", "metric_list"].includes(kind)) {
        const tree = await read(() => deps.catalog.catalogTree(principal));
        const groups = tree.domains.filter(
          (domain) =>
            (kind !== "metrics" ||
              domain.name?.split(".")[0] === inputs.area) &&
            (kind !== "areas" ||
              !Array.isArray(inputs.areas) ||
              inputs.areas.includes(domain.name?.split(".")[0] ?? "")),
        );
        const selected = groups
          .flatMap((domain) => domain.metrics)
          .filter(
            (entry) =>
              kind === "metric_list" ||
              !entry.tags?.includes("role:building_block"),
          );
        named.push(
          ...selected.map((entry) => ({
            dataset: entry.dataset,
            metric: entry.name,
          })),
        );
        text = selected
          .map(
            (entry) =>
              `- ${entry.label ?? entry.name}: ${metricLinkWords(entry.summary ?? "")}`,
          )
          .join("\n");
        if (kind === "areas")
          text =
            (page.areas ?? [])
              .filter(
                (area) =>
                  !Array.isArray(inputs.areas) ||
                  inputs.areas.includes(area.name),
              )
              .map(
                (area) =>
                  `### ${area.label}\n\n${area.line ?? ""}\n\n${area.question}`,
              )
              .join("\n\n") +
            "\n\n" +
            text;
      } else {
        const link = linkTo(deps.ui, "page", { path: page.path });
        text =
          link === null
            ? `Custom block: ${kind}.`
            : `Custom block: ${kind}. [Open page](<${link.replace(/[<>\\\s]/gu, (c) => encodeURIComponent(c))}>)`;
      }
      return text;
    }
    /** One block read to its text and the metrics it names, or left out. */
    type Rendered = {
      text: string;
      block?: CatalogBlock;
      definitions: {
        ref: { dataset: string; metric: string };
        detail: MetricAnswer;
      }[];
      names?: StoredNames;
    } | null;
    /** A refusal of one thing the page reads, which leaves the rest standing. */
    const notShown = (error: unknown) =>
      locked(error) || refusedBlock(error) || (!anonymous && refusal(error));
    async function readBlock(block: CatalogBlock): Promise<Rendered> {
      reserve();
      const entry = Object.entries(block)[0];
      if (!entry) return null;
      const [kind, inputs] = entry;
      if (!(inputs.exports ?? page.exports).includes("markdown")) return null;
      if (anonymous && (kind === "alerts" || kind === "records")) return null;
      const named = refs(inputs);
      try {
        const names: StoredNames = new Map();
        const drawn = await blockNames.run(names, () =>
          renderBlock(kind, inputs, named),
        );
        if (drawn === null) return null;
        const own = blockPeriods(kind, inputs);
        const { asked, soFar } = own;
        // A trend with a window has steps before the period's own days.
        const { range } =
          kind === "trend" && asked !== undefined
            ? trendRanges(inputs, own)
            : own;
        const waits =
          kind === "table" &&
          (own.planned ?? []).some((metric) => plansWait(own, metric));
        const text =
          drawn === "" ||
          inputs.period === false ||
          (range.end === pagePeriods.range.end && !waits)
            ? drawn
            : waits ||
                (asked !== undefined &&
                  soFar === true &&
                  range.start > range.end)
              ? `${drawn}\n\nNo complete day to compare with the plan yet.`
              : `${drawn}\n\nThese numbers end on ${range.end}, the last complete day of their sources.`;
        const rendered = { ...(await defined(text, named)), names };
        // A block that shows nothing now has nothing to explain. A refused
        // hint leaves the block's numbers standing.
        const hint = drawn === "" ? null : await readHint(inputs.hint);
        return {
          ...rendered,
          block,
          text:
            drawn === ""
              ? rendered.text
              : blockMarkdown(
                  inputs,
                  { hint: hint?.text, body: rendered.text },
                  { inline: cell, line: lineStart, code },
                ),
          definitions: [...(hint?.definitions ?? []), ...rendered.definitions],
        };
      } catch (error) {
        // A limit, an outage or a failed audit ends the read: a page cut by
        // one is not an answer. Any other refusal is this block's alone. An
        // anonymous export's own limits answer 400, so there only a block the
        // reader may not see is left out, and nothing says so.
        if (locked(error) || (!anonymous && refusal(error)))
          return { text: missingBlock(kind, error), definitions: [] };
        if (refusedBlock(error))
          return anonymous
            ? null
            : { text: missingBlock(kind, error), definitions: [] };
        throw error;
      }
    }
    /**
     * The text with the definition of every metric it names or links, each
     * link read as its words, or a `[[key]]` as the metric's name: the
     * definitions below give its key.
     */
    async function defined(
      text: string,
      named: { dataset: string; metric: string }[],
    ): Promise<NonNullable<Rendered>> {
      const labels = new Map<string, string>();
      const linked = new Set([
        ...[...text.matchAll(/\[\[([^\[\]\n]+)\]\]/g)].map(
          ([, key = ""]) => key,
        ),
        ...metricLinks(text).map(
          ({ dataset, metric }) => `${dataset}.${metric}`,
        ),
      ]);
      for (const name of linked) {
        const detail = await read(() =>
          deps.catalog.getMetric(principal, { name }),
        );
        if (detail.label) labels.set(name, detail.label);
        if (detail.dataset) {
          const ref = { dataset: detail.dataset, metric: detail.name };
          named.push(ref);
          details.set(`${ref.dataset}.${ref.metric}`, detail);
        }
      }
      const definitions = await mapReads(named, async (ref) => ({
        ref,
        detail: await metric(ref),
      }));
      return {
        text: namedReferences(text, (key) => labels.get(key)),
        definitions,
      };
    }
    /** A hint as a quote, or null when it links a metric this reader may not see. */
    async function readHint(hint: string | undefined): Promise<Rendered> {
      if (hint === undefined) return null;
      try {
        const read = await defined(hint, []);
        return { ...read, text: hintText(read.text) };
      } catch (error) {
        if (refusedBlock(error)) return null;
        throw error;
      }
    }
    /** The page's or a section's hint, with its metrics among the page's definitions. */
    async function keptHint(hint: string | undefined) {
      const kept: string[] = [];
      keep(await readHint(hint), kept);
      return kept[0];
    }
    /**
     * What the screen marks beside a figure, in words: by block, one sentence
     * for each filter, period or row field that does not reach a metric. A
     * check that fails or is slow says nothing, as on the screen. A withheld
     * metric's refusal is audited by its own query.
     */
    async function unappliedNotes() {
      const { fieldsMissed } = deps.queries;
      const notes = new Map<string, string[]>();
      if (fieldsMissed === undefined) return notes;
      const signal = AbortSignal.timeout(UNAPPLIED_WAIT_MS);
      const withholding = deps.queries.metricWithholding?.(principal);
      const missed = await unappliedFigures(
        {
          sections: page.sections,
          header: page.header,
          filters: pagePeriods.input.filters,
          definitions: page.filter_definitions ?? [],
          entity,
        },
        {
          date: async (ref) => (await metric(ref)).values?.date ?? null,
          withheld: async (ref) =>
            withholding?.withheld(ref.dataset, ref.metric),
          missed: (dataset, metrics, fields) =>
            fieldsMissed(principal, dataset, metrics, fields, signal),
        },
      ).catch(() => []);
      for (const { block, kind, field, filter, ...ref } of missed) {
        const detail = await metric(ref);
        const name = cell(detail.label ?? detail.name);
        const said =
          kind === "rows"
            ? field === undefined
              ? `${name} repeats one total in every row.`
              : `${name} does not split by ${cell(field)}: every row repeats one total.`
            : kind === "period"
              ? `${name} is not limited to the period.`
              : `${name} is not filtered by ${filter === undefined ? "one of the page's filters" : cell(filter)}.`;
        notes.set(block, [...(notes.get(block) ?? []), said]);
      }
      return notes;
    }
    const shown: CatalogBlock[] = [];
    /** Definitions join only after the whole block succeeds. A refused block says only that it is missing. */
    function keep(rendered: Rendered, blocks: string[]) {
      if (rendered === null) return;
      try {
        for (const { ref, detail } of rendered.definitions) {
          const key = `${ref.dataset}.${ref.metric}`;
          const definition = metricLinkWords(detail.definition ?? "");
          if (!metrics.has(key))
            countBytes(`- ${detail.name} (\`${key}\`): ${definition}\n`);
          metrics.set(key, { key: detail.name, definition });
        }
        if (rendered.text) {
          countBytes(rendered.text);
          blocks.push(rendered.text);
          for (const [field, values] of rendered.names ?? [])
            stored.set(
              field,
              new Map([...(stored.get(field) ?? []), ...values]),
            );
          if (rendered.block !== undefined) shown.push(rendered.block);
        }
      } catch (error) {
        if (refusedBlock(error)) return;
        throw error;
      }
    }
    /**
     * The entity's own row, read once for the header and for what the tiles
     * apply to; null on a page that shows no entity.
     */
    let entityRow: ReturnType<typeof readEntity> | undefined;
    const entityAnswer = () => (entityRow ??= readEntity());
    async function readEntity() {
      const { header } = page;
      if (header === undefined || !entity) return null;
      const dimensions = headerDimensions(header);
      const label = headerLabel(header, entity);
      const answer = await query({
        dataset: header.dataset,
        ...headerQuery(entity.dimension, label, dimensions),
        input: {
          ...input,
          filters: [
            {
              field: entity.dimension,
              operator: "is",
              values: [parameter ?? entity.value],
            },
          ],
        },
      });
      return { header, dimensions, label, answer };
    }
    /**
     * The entity's one value in each field its header reads. A field without a
     * row, with several values or under a mask is left out, and null means the
     * row could not be read: neither says anything of a tile.
     */
    async function entityFields(): Promise<Map<string, unknown> | null> {
      let read;
      try {
        read = await entityAnswer();
      } catch (error) {
        if (notShown(error)) return null;
        throw error;
      }
      if (read === null) return null;
      const { dimensions, answer } = read;
      const { fields, records } = answer.result;
      const masked = new Set(answer.masked_fields?.map(({ field }) => field));
      return new Map(
        dimensions.flatMap((dimension, index) => {
          const alias = `value_${String(index)}`;
          const at = fields.indexOf(alias);
          const values = new Map(
            records.map((row) => [JSON.stringify(row[at]), row[at]]),
          );
          return at < 0 || masked.has(alias) || values.size !== 1
            ? []
            : [[dimension, [...values.values()][0]] as const];
        }),
      );
    }
    /**
     * An entity page's header as the screen draws it: the entity's name, and
     * its facts in one line. The name, the status and the dimensions are the
     * entity's own, so neither the page's filters nor its period narrow them; a
     * metric follows both. What is refused is left out or said of one fact
     * alone, as a block's refusal is, and the page keeps its own title.
     */
    async function headerText(): Promise<{ name?: string; facts?: string }> {
      try {
        const top = await entityAnswer();
        if (top === null) return {};
        const { header, dimensions, label, answer } = top;
        const { fields, records } = answer.result;
        const shown = (alias: string) => {
          const values = new Set(
            records.map((row) => cell(row[fields.indexOf(alias)])),
          );
          const tag = answer.masked_fields?.find(
            ({ field }) => field === alias,
          )?.tag;
          const [first = ""] = values;
          const value = values.size > 1 ? "several" : first || "none";
          return tag === undefined
            ? value
            : `${value} (masked for you by the policy tag ${cell(tag)})`;
        };
        // No row says nothing of the entity: the reader may not see it.
        const said = (dimension: string, words: string) =>
          records.length === 0
            ? ""
            : `${words}: ${shown(`value_${String(dimensions.indexOf(dimension))}`)}.`;
        const within = blockPeriods("kpi_tiles", {
          metrics: header.facts.flatMap((fact) =>
            "metric" in fact
              ? [{ metric: fact.metric, dataset: fact.dataset }]
              : [],
          ),
        });
        const measured = async (fact: { metric: string; dataset: string }) => {
          try {
            const own = figurePeriods(fact, within);
            return `${cell(await value(fact, own.range))}${ended(own)}`;
          } catch (error) {
            if (refusedBlock(error)) return "not visible to you";
            if (notShown(error)) return "not available right now";
            throw error;
          }
        };
        const words = await mapReads(header.facts, async (fact) =>
          "dimension" in fact
            ? said(fact.dimension, cell(fact.label))
            : `${cell(fact.label ?? fact.metric)}: ${await measured(fact)}.`,
        );
        if (header.status !== undefined)
          words.unshift(said(header.status, "Status"));
        // A title names one entity: a masked name, or two of them, is none.
        const names = new Set(
          label === null ||
            answer.masked_fields?.some(({ field }) => field === "entity_name")
            ? []
            : records.map((row) => cell(row[fields.indexOf("entity_name")])),
        );
        const [name = ""] = names.size === 1 ? names : [];
        return {
          ...(name !== "" && { name }),
          facts: words.filter((each) => each !== "").join(" "),
        };
      } catch (error) {
        if (notShown(error)) return {};
        throw error;
      }
    }
    // Every block is read before any is kept, and they are kept in page
    // order, so the text, the definitions and a failure are the ones a read
    // of one block after another gives.
    // The page read starts only once nothing before the blocks can fail, and
    // stops with the reader's request, so it never runs on for no one.
    if (!anonymous && deps.pageRead !== undefined)
      shared = sharedRead(deps.pageRead);
    const settled = anonymous
      ? null
      : page.sections.map((section) =>
          section.blocks.map((block) =>
            readBlock(block).then(
              (rendered) => ({ rendered }),
              (error: unknown) => ({ error }),
            ),
          ),
        );
    const top = await headerText().then(
      (text) => ({ text }),
      (error: unknown) => ({ error }),
    );
    if (settled !== null) await Promise.all(settled.flat());
    // Every block has its answers: what the read still runs, nothing reads.
    shared?.stop();
    if ("error" in top) throw top.error;
    const notes = await unappliedNotes();
    /** A block's text with what does not reach its figures said under it. */
    const noted = (
      rendered: Rendered,
      at: string,
      { table, kpi_tiles: tiles }: CatalogBlock,
    ): Rendered => {
      // No file holds what an app answers for a screen.
      const said = [
        ...(notes.get(at) ?? []),
        ...notInTheFile(
          [...(table?.live ?? []), ...(tiles?.live ?? [])],
          page,
          cell,
        ),
      ];
      return rendered === null ||
        rendered.block === undefined ||
        rendered.text === "" ||
        said.length === 0
        ? rendered
        : { ...rendered, text: `${rendered.text}\n\n_${said.join(" ")}_` };
    };
    const pageHint = await keptHint(page.hint);
    const sections = [];
    for (const [at, section] of page.sections.entries()) {
      const blocks: string[] = [];
      for (const [index, block] of section.blocks.entries()) {
        const outcome = settled?.[at]?.[index];
        const place = `${String(at)}.${String(index)}`;
        if (outcome === undefined)
          keep(noted(await readBlock(block), place, block), blocks);
        else {
          const result = await outcome;
          if ("error" in result) throw result.error;
          keep(noted(result.rendered, place, block), blocks);
        }
      }
      if (blocks.length)
        sections.push({
          title: section.title,
          hint: await keptHint(section.hint),
          blocks,
        });
    }
    const dates = pageDates(shown, top.text.facts ? page : undefined);
    const { steppedBack } = pagePeriods;
    const words = [
      ...(dates?.map((line) => `${line}.`) ?? [
        `Period: ${pagePeriods.range.start} to ${pagePeriods.range.end}${pagePeriods.soFar ? ", so far: no day of it is complete yet" : ""}.${steppedBack === undefined ? "" : ` ${steppedBack}`}`,
        `Compare: ${pagePeriods.soFar ? "none" : pagePeriods.compare.replaceAll("_", " ")}.`,
        `Last complete day: ${lastCompleteDay(days)}.`,
      ]),
      ...(pagePeriods.currency
        ? [`Currency: ${cell(pagePeriods.currency)}.`]
        : []),
      ...Object.entries(pagePeriods.dimensions)
        .filter(([, values]) => values.length)
        .map(([name, values]) => {
          const field = page.filter_definitions?.find(
            (entry) => entry.name === name,
          )?.dimension;
          return `${name}: ${values.map((value) => cell(field === undefined ? value : shownAs(value, field))).join(", ")}.`;
        }),
      ...(entity
        ? [`${entity.name}: ${cell(parameter ?? entity.value)}.`]
        : []),
    ].join(" ");
    const markdown = renderPageMarkdown(
      {
        title:
          top.text.name === undefined
            ? page.title
            : `${page.title}: ${top.text.name}`,
        ...(top.text.facts !== undefined && {
          facts: [top.text.facts, ...(notes.get("header") ?? [])].join(" "),
        }),
        subtitle: page.subtitle,
        hint: pageHint,
      },
      words,
      sections,
      metrics,
      stored,
      (value, field) => valueDescription(value, field, page.value_names),
    );
    if (anonymous) {
      const length = Buffer.byteLength(markdown);
      if (length > ANONYMOUS_ANSWER_BYTES) throw demoResultTooLarge(length);
    }
    if (deadline?.aborted)
      throw demoRefusal("demo_busy", work, "The public export deadline ended.");
    return markdown;
  };
}
