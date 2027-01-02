import { type NumberBrand, type ValueNames } from "@metrics-book/charts";
import { numberPlugin } from "./numbers";
import { valueNamesPlugin } from "./value-names";
import { settledPlugin } from "./settled";
import { DataAppError, fromHttpStatus } from "@holistics/anfra-sdk/common";
import {
  type Middleware,
  type Plugin,
  createHost,
} from "@holistics/anfra-sdk/host";
import {
  corePlugin,
  exportPlugin,
  pictureFilename,
  type CoreBackend,
} from "@holistics/anfra-sdk/plugins";
import { api, ApiError, read } from "../api/client";
import { ReadForAnother, readFor } from "../api/reader";
import type { Theme } from "../shell/theme";
import { reportTheme } from "./frame-theme";
import type { QueryInput } from "@metrics-book/charts/page-filters";
export type { Plugin };
export { reportTheme };

export function forbidden(message: string) {
  return new DataAppError({ code: "forbidden", scope: "user", message });
}

/**
 * Holds a script to the datasets its block or app declares, for its queries, its
 * filters' suggestions and its exports. The api still decides each as the reader.
 */
export const declaredDatasets = (
  datasets: readonly string[],
  holder: "on the block" | "for this app",
): Middleware => ({
  name: "declared-datasets",
  match: ["core.submitQuery", "core.fieldSuggestions", "export.query"],
  handle(request, _context, next) {
    const dataset: unknown =
      typeof request === "object" && request !== null
        ? Reflect.get(request, "dataset")
        : undefined;
    if (typeof dataset !== "string" || !datasets.includes(dataset))
      throw forbidden(`This dataset is not declared ${holder}`);
    return next();
  },
});

// Match the stored-result CSV download cap used by the CLI.
const MAX_CSV_BYTES = 512 * 1024 * 1024;

type Request = Parameters<CoreBackend["submitQuery"]>[0];
export type Datasets = Parameters<
  ReturnType<typeof createHost>["mount"]
>[0]["datasets"];
/**
 * Hears what a limit does to a mount's questions, so the page can say it: a
 * question that waits for its next try, until the returned call, and one the
 * limit refused on its last try.
 */
export type LimitWatch = {
  waits: (ms: number) => () => void;
  refused: (error: ApiError) => void;
};

/**
 * Asks once more after a 429's Retry-After; a second 429 becomes the report's
 * error. A mount that closes ends the wait, and the question is never sent again.
 */
export async function retryQuery<T>(
  query: () => Promise<T>,
  signal: AbortSignal,
  watch?: LimitWatch,
): Promise<T> {
  try {
    return await query();
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 429) throw error;
    const wait = (error.retryAfter ?? 60) * 1000;
    signal.throwIfAborted();
    const over = watch?.waits(wait);
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        clearTimeout(timer);
        reject(new Error("The report was closed.", { cause: signal.reason }));
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", abort);
        resolve();
      }, wait);
      signal.addEventListener("abort", abort, { once: true });
    }).finally(() => over?.());
    try {
      return await query();
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 429) throw error;
      watch?.refused(error);
      const seconds = error.retryAfter ?? 60;
      throw new DataAppError({
        code: "rate_limited",
        scope: "user",
        status: 429,
        message: `You have reached the query limit. Try again in ${String(seconds)} ${seconds === 1 ? "second" : "seconds"}.`,
      });
    }
  }
}

/**
 * The api's refusal as the SDK's own error. The SDK sends any other error into
 * the frame as "The call failed.", which would hide the api's message.
 */
export async function refusal<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    throw fromHttpStatus(error.status, error.message, {
      refused: "query_failed",
    });
  }
}

type FieldFilter = Exclude<
  Request["input"]["filters"][number],
  { or: unknown }
>;
// The api takes a number as text, which keeps every digit.
const asText = (filter: FieldFilter) => ({
  ...filter,
  values: filter.values.map((value) =>
    typeof value === "number" ? String(value) : value,
  ),
});

const MAX_ROWS = 50_000;

/**
 * The SDK asks for a page of rows in `input.pagination`; the api takes the
 * first rows as `limit` and refuses the key. Only the first page is served:
 * a later page would need a cursor the SDK does not carry.
 */
function firstRows(pagination: Request["input"]["pagination"]) {
  if ((pagination?.page ?? 1) !== 1)
    throw new DataAppError({
      code: "bad_request",
      scope: "user",
      status: 400,
      message:
        "Paging past the first page is not supported. Export the rows instead.",
    });
  const size = pagination?.pageSize;
  return size === undefined
    ? MAX_ROWS
    : Math.min(MAX_ROWS, Math.max(1, Math.floor(size)));
}

/**
 * The query's `timezone`, `weekStartDay` and `seeds` go to the api as the SDK
 * sent them. The api answers each: it runs in UTC and the project's week start,
 * accepts those values and refuses any other with the field and a suggestion
 * (docs/decisions/reports.md, Query options an app's SDK sends). The host never
 * rewrites one, so an app is told what the api will not do.
 */
const run = (
  request: Pick<Request, "dataset" | "aql" | "input">,
  signal: AbortSignal,
  required?: QueryInput,
  watch?: LimitWatch,
) => {
  const { pagination, ...input } = request.input as Request["input"] & {
    pagination?: { page?: number; pageSize?: number };
  };
  const limit = firstRows(pagination);
  return retryQuery(
    () =>
      read(
        api.POST("/api/v1/query", {
          signal,
          body: {
            dataset: request.dataset,
            aql: request.aql,
            limit,
            page_size: 1000,
            input: {
              ...input,
              conditions: [
                ...input.conditions,
                ...(required?.conditions ?? []),
              ],
              filters: [
                ...input.filters.map((filter) =>
                  "or" in filter
                    ? {
                        ...filter,
                        or: filter.or.map((group) => ({
                          ...group,
                          filters: group.filters.map(asText),
                        })),
                      }
                    : asText(filter),
                ),
                ...(required?.filters ?? []),
              ],
            },
          },
        }),
      ),
    signal,
    watch,
  );
};
/** The stored rows, only when the api read them for `person`. */
async function downloadCsv(
  id: string,
  person: string | undefined,
  signal: AbortSignal,
): Promise<Blob> {
  try {
    const { data, response } = await api.GET("/api/v1/query-results/{id}.csv", {
      params: { path: { id } },
      parseAs: "stream",
      redirect: "error",
      signal,
    });
    readFor(response, person);
    if (!response.ok)
      throw new ApiError(
        response.status,
        "download_failed",
        `The CSV download failed (${String(response.status)}). Try again.`,
      );
    if (data === undefined || data === null)
      throw new Error("The CSV response has no body.");
    const tooLarge = () =>
      new ApiError(
        413,
        "download_too_large",
        "The CSV exceeds the 512 MiB download limit.",
      );
    if (Number(response.headers.get("content-length")) > MAX_CSV_BYTES) {
      await data.cancel();
      throw tooLarge();
    }
    const reader = data.getReader();
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let bytes = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > MAX_CSV_BYTES) {
          await reader.cancel();
          throw tooLarge();
        }
        chunks.push(Uint8Array.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    return new Blob(chunks, { type: "text/csv;charset=utf-8" });
  } catch (error) {
    if (signal.aborted) throw error;
    if (error instanceof ReadForAnother) throw forbidden(error.message);
    throw fromHttpStatus(
      error instanceof ApiError ? error.status : undefined,
      error instanceof ApiError
        ? error.message
        : "The CSV download failed. Try again.",
      { refused: "query_failed" },
    );
  }
}

export function createBackend(
  scope?: (dataset: string) => QueryInput,
  /**
   * The person on the screen, whom a saved file must be read for; an export is
   * refused while they are unknown. A drawing with no screen gives none.
   */
  person?: () => string | undefined,
  /** Hears the questions of the drawing itself, not a file the reader saves. */
  watch?: LimitWatch,
): CoreBackend & Parameters<typeof exportPlugin>[0] {
  const scoped = (
    request: Pick<Request, "dataset" | "aql" | "input">,
    signal: AbortSignal,
    hears?: LimitWatch,
  ) => {
    return refusal(run(request, signal, scope?.(request.dataset), hears));
  };
  return {
    async submitQuery(request, signal) {
      let answer = await scoped(request, signal, watch);
      // A column whose values came masked says so by name, so a drawing never
      // reads a hash or a rounded figure as the real one. The mask stays here.
      const masked = new Set(
        (answer.masked_fields ?? []).map(({ field }) => field),
      );
      const columns = answer.columns.map((column) => {
        if (column.arrow_type === undefined || column.db_type === undefined)
          throw new Error("Query column metadata missing");
        return {
          ...column,
          semantic_type: column.semantic_type ?? "unknown",
          arrow_type: column.arrow_type,
          db_type: column.db_type,
          ...(masked.has(column.name) && { masked: true }),
        };
      });
      const values = [...answer.result.records];
      while (answer.next_cursor !== null) {
        const page = await refusal(
          read(
            api.GET("/api/v1/query-results/{id}", {
              signal,
              params: {
                path: { id: answer.result_id },
                query: { cursor: answer.next_cursor, page_size: 1000 },
              },
            }),
          ),
        );
        values.push(...page.result.records);
        answer = { ...answer, ...page };
      }
      return { columns, values };
    },
    async fieldSuggestions({ dataset, model, field, q }, signal) {
      if (![model, field].every((name) => /^[a-z][a-z0-9_]*$/.test(name)))
        throw new Error("Invalid field name");
      const answer = await scoped(
        {
          dataset,
          aql: `explore { dimensions { ${model}.${field} } }`,
          input: {
            filters: q
              ? [
                  {
                    field: `${model}.${field}`,
                    operator: "contains",
                    values: [q],
                  },
                ]
              : [],
            conditions: [],
            sorts: [],
            dateDrills: [],
          },
        },
        signal,
      );
      return answer.result.records.flatMap(([value]) =>
        typeof value === "string" || typeof value === "boolean" ? [value] : [],
      );
    },
    async exportQuery(request, signal) {
      const asked = person?.();
      if (person !== undefined && asked === undefined)
        throw forbidden("Your account is still being read. Try again.");
      const answer = await scoped(request, signal);
      const blob = await downloadCsv(answer.result_id, asked, signal);
      signal.throwIfAborted();
      // The screen may have become another person's while the file arrived.
      if (person?.() !== asked) throw forbidden(new ReadForAnother().message);
      const url = URL.createObjectURL(blob);
      // The SDK clicks its download anchor after this promise resolves.
      setTimeout(() => {
        URL.revokeObjectURL(url);
      }, 0);
      return {
        url,
        filename: pictureFilename(request.filename ?? request.dataset, "csv"),
        format: "csv",
        rowCount: answer.total_rows,
        expiresAt: new Date(
          "expires_at" in answer && typeof answer.expires_at === "string"
            ? answer.expires_at
            : Date.now() + 60_000,
        ),
      };
    },
  };
}

export function mountReport(
  container: HTMLElement,
  definition: string,
  datasets: Datasets,
  scheme: Theme,
  title: string,
  serialQueries = false,
  brand: NumberBrand,
  block?: {
    plugins: Plugin[];
    queryInput?: (dataset: string) => QueryInput;
    onSettled?: (state: "passed" | "failed" | "pending") => void;
    /** Hears a question that a limit holds back or refuses. */
    limits?: LimitWatch;
    /** The block's script threw, or never started. */
    onFailure?: () => void;
  },
  /** An HTML app's `mb.action` and `mb.open`; a block brings its own. */
  app?: Plugin,
  /** The project's names for stored values, as this reader gets them. */
  names: ValueNames = {},
  /** The person on the screen: an export read for anyone else is refused. */
  person?: () => string | undefined,
) {
  const doc = container.ownerDocument;
  doc.documentElement.style.cssText = "height:100%;margin:0";
  doc.body.style.cssText = "height:100%;margin:0";
  doc.documentElement.style.colorScheme = scheme;
  let tail = Promise.resolve();
  const backend = createBackend(block?.queryInput, person, block?.limits);
  const selected: typeof backend = serialQueries
    ? {
        ...backend,
        async submitQuery(request, signal) {
          const previous = tail;
          const gate = Promise.withResolvers<undefined>();
          tail = gate.promise;
          await previous;
          try {
            signal.throwIfAborted();
            return await backend.submitQuery(request, signal);
          } finally {
            gate.resolve(undefined);
          }
        },
      }
    : backend;
  const host = createHost({
    plugins: [
      corePlugin(selected),
      exportPlugin(selected),
      settledPlugin(),
      numberPlugin(brand),
      ...(block?.plugins ?? []),
      ...(app === undefined ? [] : [app]),
      valueNamesPlugin(names),
    ],
    // A block's own plugin holds it to the datasets it declares.
    ...(block === undefined && {
      middleware: [declaredDatasets(Object.keys(datasets), "for this app")],
    }),
    theme: reportTheme(scheme),
  });
  const mounted = host.mount({
    container,
    definition,
    datasets,
    user: {
      id: 0,
      name: "Viewer",
      email: "",
      role: "",
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      permissions: { canViewGeneratedSql: false, canExportData: true },
    },
    title,
  });
  let blockFailed = false;
  const stopBlockFailure =
    block === undefined
      ? undefined
      : mounted.on("block.failure", () => {
          blockFailed = true;
          container.setAttribute("data-report-settled", "failed");
          block.onSettled?.("failed");
          block.onFailure?.();
        });
  const stopSettled = mounted.on("preview-settled.state", (state: unknown) => {
    if (blockFailed) state = "failed";
    if (state === "passed" || state === "failed")
      container.setAttribute("data-report-settled", state);
    else container.removeAttribute("data-report-settled");
    block?.onSettled?.(
      state === "passed" || state === "failed" ? state : "pending",
    );
  });
  mounted.frame.style.cssText = "display:block;width:100%;height:100%;border:0";
  return {
    ...mounted,
    unmount() {
      stopSettled();
      stopBlockFailure?.();
      container.removeAttribute("data-report-settled");
      mounted.unmount();
    },
    setTheme(scheme: Theme) {
      doc.documentElement.style.colorScheme = scheme;
      host.setTheme(reportTheme(scheme));
    },
  };
}
