import { queryOptions, type QueryClient } from "@tanstack/react-query";
import { api, read } from "../api/client";
import type { operations } from "../api/schema";
import { datasetQuery } from "../catalog/dataset/queries";
import { metricQuery, readMetric } from "../catalog/values/queries";
import { accountQueryReference } from "../api/account-reference";
import {
  badgeRequest,
  type AppliesWhen,
  type Figure,
  type Grain,
  figureAql,
  scalarAql,
  scalarsAql,
  screenQuery,
  seriesAql,
} from "@metrics-book/charts/page-queries";
import type { PageFilters, Range } from "./filters";
import {
  asQueryFilters,
  cellText,
  columnKind,
  MOST,
  offers,
  readNarrowed,
  type Chosen,
} from "./narrowing";
import { pagesOf, type ShellAppEntry } from "../apps/contract";
import type { QueryAnswer } from "./page-read";
import type { TileLink } from "./blocks/tile-link";
import type { PageViewer } from "./viewer";
import { shellQueryKey } from "./shell-key";
import { preloadRenderers } from "./blocks/renderers";
import { takeInlineDefinition } from "./page-inline";
import { nameDefinition, prefetchHeaders } from "./prefetch";

/**
 * The shell's answer. A group lists pages, and the screens of apps the person
 * may open; an app's screen is no page (`isAppEntry`).
 */
export type Shell =
  operations["get_shell"]["responses"][200]["content"]["application/json"];
export type ShellPage = Exclude<
  Shell["groups"][number]["pages"][number],
  ShellAppEntry
>;
/** The folder of its group an entry stands in. */
export type MenuFolder = NonNullable<ShellPage["folder"]>;
/** A page's sub page in the shell: its own address, title and tab label. */
export type SubPage = ShellPage["subpages"][number];
export type Page =
  operations["get_page"]["responses"][200]["content"]["application/json"];
/** The pages one parent heads: the parent first, then its sub pages, each with its tab label. */
export type PageFamily = NonNullable<Page["family"]>;
export type Badge = NonNullable<ShellPage["badge"]>;
export type PageMetricDescriptors = NonNullable<
  Page["metric_descriptors"]
>["items"];
export type PageMetricDescriptor = PageMetricDescriptors[string];
/** What a page's drawings are told of the metrics they name, `dataset.metric` to its words. */
export type PageDrawnMetrics = NonNullable<Page["drawn_metrics"]>["items"];

/** A guide page has no filter bar and gives its metric links the side sheet. */
export function isGuidePage(shell: Shell | undefined, path: string) {
  return (shell?.groups ?? []).some((group) =>
    pagesOf(group.pages).some(
      (each) => each.path === path && each.kind === "guide",
    ),
  );
}

export const shellQuery = queryOptions({
  queryKey: shellQueryKey,
  queryFn: () => read(api.GET("/api/v1/shell")),
  staleTime: Infinity,
});

/** A page's path as the renderer's credential checks it: each segment encoded, its separators literal. */
export function rendererPagePath(path: string) {
  const segments = path.split("/");
  if (
    segments.some(
      (segment) => segment === "" || segment === "." || segment === "..",
    ) ||
    path.endsWith("/preview")
  )
    throw new Error("Invalid Page definition path.");
  return segments.map(encodeURIComponent).join("/");
}

export const pageQuery = (
  path: string,
  caller: "interactive" | "renderer" = "interactive",
) =>
  queryOptions({
    queryKey: ["pages", "page", path],
    // A check of a live part that failed, and what a row's menu may lead to that
    // did not come in time, are asked again by a reload, so that answer is not
    // put back from the last document.
    meta: {
      keep: (page: Page) =>
        page.live_unchecked === undefined &&
        !Object.values(page.metric_descriptors?.items ?? {}).some(
          (metric) => metric.row_unread,
        ),
    },
    queryFn: async (context) => {
      // Asked for by a hover (hover-prefetch.ts): no visit until the page
      // opens, and stopped when the pointer leaves.
      const ahead =
        context.meta?.["prefetch"] === true ? nameDefinition(path) : undefined;
      // The definition the document's HTML carried, once, for the page it opened.
      const carried =
        caller === "interactive" ? await takeInlineDefinition(path) : undefined;
      if (carried !== undefined && "error" in carried) throw carried.error;
      const page =
        carried !== undefined
          ? (carried.answer as Page)
          : await read(
              api.GET("/api/v1/pages/{path}", {
                params: { path: { path } },
                ...(ahead !== undefined && {
                  headers: prefetchHeaders(ahead),
                  signal: context.signal,
                }),
                // The export credential checks the same literal separators as the router.
                ...(caller === "renderer" && {
                  pathSerializer: (template) =>
                    template.replace("{path}", rendererPagePath(path)),
                }),
              }),
            );
      preloadRenderers(page);
      return page;
    },
    retry: false,
  });

const pendingReads = new WeakMap<
  QueryClient,
  { active: number; waiting: Set<() => void> }
>();

/** Runs one anonymous data read inside the page's read allowance (`page_read_concurrency`); a person reads at once. */
export async function pageRead<T>(
  client: QueryClient,
  signal: AbortSignal,
  load: () => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  const viewer = client.getQueryData(accountQueryReference.queryKey);
  if (viewer?.kind === "person") return load();
  const capacity = Math.min(4, Math.max(1, viewer?.page_read_concurrency ?? 2));

  const queue = pendingReads.get(client) ?? { active: 0, waiting: new Set() };
  pendingReads.set(client, queue);
  if (queue.active < capacity) queue.active++;
  else {
    await new Promise<void>((resolve, reject) => {
      const remove = () => {
        queue.waiting.delete(start);
        signal.removeEventListener("abort", abort);
      };
      const start = () => {
        remove();
        resolve();
      };
      const abort = () => {
        remove();
        reject(new DOMException("Page read canceled", "AbortError"));
      };
      queue.waiting.add(start);
      signal.addEventListener("abort", abort, { once: true });
    });
  }
  try {
    signal.throwIfAborted();
    return await load();
  } finally {
    const next = queue.waiting.values().next().value;
    if (next === undefined) queue.active--;
    else next();
  }
}

const postQuery = (
  client: QueryClient,
  signal: AbortSignal,
  body: ReturnType<typeof screenQuery>,
) =>
  pageRead(client, signal, () =>
    read(api.POST("/api/v1/query", { body, signal })),
  );

/** One query of a block's own, inside the page's read allowance. */
export const runQuery = (
  client: QueryClient,
  signal: AbortSignal,
  dataset: string,
  aql: string,
  input?: PageFilters["input"],
) => postQuery(client, signal, screenQuery(dataset, aql, input));

export const numberCell = (cell: unknown) =>
  typeof cell === "string" || typeof cell === "number" ? Number(cell) : null;

/**
 * A metric as pages name it: its own name and the dataset that holds it, with
 * what the figure is limited by when it is. The name finds the metric's
 * definition; `figureAql` is the number to read.
 */
export type MetricRef = Figure & {
  dataset: string;
  /** The page's own label for the figure, in place of the metric's name. */
  heading?: string;
  /** The page a tile's number opens. */
  link?: TileLink;
  /** The entities a tile is about (`applies_when`). */
  applies?: AppliesWhen;
};

export const metricDefinition = (
  client: QueryClient,
  ref: MetricRef,
  viewer?: PageViewer,
) => {
  const name = [ref.dataset, ref.metric].join(".");
  const definition = metricQuery(name);
  return client.query({
    ...definition,
    queryKey:
      viewer === undefined
        ? definition.queryKey
        : [...definition.queryKey, viewer],
    queryFn: ({ signal }) =>
      pageRead(client, signal, () => readMetric(name, signal)),
    // Read once per page, but a definition a reload put back is asked again.
    staleTime: (query) => (query.state.isInvalidated ? 0 : "static"),
  });
};

export const metricDate = async (client: QueryClient, ref: MetricRef) =>
  (await metricDefinition(client, ref)).values?.date ?? null;

/** The metric over one range under the dimension filters, through the query service: its number, or null when it has no date field to hold to the range or no row. */
export async function metricValue(
  client: QueryClient,
  signal: AbortSignal,
  ref: MetricRef,
  range: Range,
  input: PageFilters["input"],
) {
  return (await metricValueData(client, signal, ref, range, input)).value;
}

export async function metricValueData(
  client: QueryClient,
  signal: AbortSignal,
  ref: MetricRef,
  range: Range,
  input: PageFilters["input"],
  reviewedDate?: string | null,
) {
  return valueData(
    await metricRows(
      client,
      signal,
      ref,
      range,
      input,
      undefined,
      reviewedDate,
    ),
  );
}

/** A scalar answer as a block reads it: its number, columns and rows; no answer when the metric has no date field, and then the number is `unread`, not missing. */
export function valueData(answer: QueryAnswer | null) {
  const at = answer?.result.fields.indexOf("value") ?? -1;
  return {
    value: answer === null ? null : numberCell(answer.result.records[0]?.[at]),
    columns: answer?.columns ?? [],
    rows: answer?.result.records ?? [],
    ...(answer === null && { unread: true }),
    // A number behind a mask is no missing one.
    ...(answer?.masked_fields?.length && { masked: true }),
  };
}

/** Scalar columns from one declared multi-measure explore in request order. */
export async function metricScalars(
  client: QueryClient,
  signal: AbortSignal,
  dataset: string,
  metrics: readonly string[],
  date: string,
  range: Range,
  input: PageFilters["input"],
): Promise<(number | null)[] | null> {
  const answer = await runQuery(
    client,
    signal,
    dataset,
    scalarsAql(metrics, date, range),
    input,
  );
  const columns = metrics.map((_, index) =>
    answer.result.fields.indexOf(`value_${String(index)}`),
  );
  const [row] = answer.result.records;
  if (
    answer.has_more ||
    answer.next_cursor ||
    answer.result.records.length > 1 ||
    answer.result.fields.length !== metrics.length ||
    columns.some(
      (index) => index < 0 || (row !== undefined && index >= row.length),
    )
  )
    return null;
  return columns.map((index) => numberCell(row?.[index]));
}

/** The declared metric query shared by built-in and custom drawing, retaining its column metadata. */
export async function metricRows(
  client: QueryClient,
  signal: AbortSignal,
  ref: MetricRef,
  range: Range,
  input: PageFilters["input"],
  grain?: Grain,
  reviewedDate?: string | null,
) {
  const date =
    reviewedDate === undefined ? await metricDate(client, ref) : reviewedDate;
  if (date === null) return null;
  const aql =
    grain === undefined
      ? scalarAql(figureAql(ref), date, range)
      : seriesAql(figureAql(ref), date, range, grain);
  return runQuery(client, signal, ref.dataset, aql, input);
}

/**
 * A badge's number: the metric over the current range and dimension filters,
 * through the query service. Null, and no query, when the number would not be
 * what the filters say: the metric has no date field to hold to the range, or
 * its dataset lacks a dimension the open page is filtered by.
 */
export const badgeQuery = (badge: Badge, filters: PageFilters) =>
  queryOptions({
    queryKey: ["pages", "badge", badge, filters.range, filters.input],
    retry: false,
    queryFn: async ({ client, signal }) => {
      const date = await metricDate(client, badge);
      if (date === null) return null;
      const fields = filters.input.filters.map((filter) => filter.field);
      if (fields.length > 0) {
        const dataset = await client.query({
          ...datasetQuery(badge.dataset),
          staleTime: 5 * 60_000,
        });
        if (!fields.every((field) => offers(dataset, field))) return null;
      }
      return valueData(
        await postQuery(client, signal, badgeRequest(badge, date, filters)),
      ).value;
    },
  });

/** The dataset a dimension filter's values are read from: the first that has the dimension. */
export const optionsSourceQuery = (
  dimension: string,
  datasets: readonly string[],
) =>
  queryOptions({
    queryKey: ["pages", "options-source", dimension, datasets],
    staleTime: 5 * 60_000,
    retry: false,
    queryFn: async ({ client }) => {
      for (const name of datasets) {
        const detail = await client.query({
          ...datasetQuery(name),
          staleTime: 5 * 60_000,
        });
        if (offers(detail, dimension)) return { dataset: name, detail };
      }
      return null;
    },
  });

/**
 * What a dimension filter offers: its distinct values, narrowed by `by` where
 * the api takes it. `whole` says a value that is not listed really has none.
 */
export const optionsQuery = (
  dimension: string,
  dataset: string | undefined,
  by: readonly Chosen[] = [],
) =>
  queryOptions({
    queryKey: ["pages", "options", dimension, dataset ?? null, by],
    staleTime: 5 * 60_000,
    retry: false,
    queryFn: async ({ client, signal }) => {
      if (dataset === undefined) return { values: [], by: [], whole: false };
      const { answer, by: narrowed } = await readNarrowed(by, (narrowing) =>
        runQuery(
          client,
          signal,
          dataset,
          `explore { dimensions { value: ${dimension} } sorts { value asc } }`,
          narrowing.length === 0
            ? undefined
            : {
                filters: asQueryFilters(narrowing),
                conditions: [],
                sorts: [],
                dateDrills: [],
              },
        ),
      );
      const rows: readonly (readonly unknown[])[] = answer.result.records;
      const cells = rows.map((row) => row[0]);
      const { numeric, dated } = columnKind(answer.columns, "value");
      return {
        values: cells.map(cellText).filter((value) => value !== null),
        by: narrowed,
        ...(numeric && { numeric }),
        whole:
          !dated &&
          rows.length < MOST &&
          !answer.masked_fields?.length &&
          cells.every((cell) => cell === null || cellText(cell) !== null),
      };
    },
  });
