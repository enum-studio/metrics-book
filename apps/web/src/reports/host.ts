import { type NumberBrand } from "@metrics-book/charts";
import { numberPlugin } from "./numbers";
import { settledPlugin } from "./settled";
import { DataAppError, fromHttpStatus } from "@holistics/anfra-sdk/common";
import { type Plugin, createHost } from "@holistics/anfra-sdk/host";
import {
  corePlugin,
  exportPlugin,
  pictureFilename,
  type CoreBackend,
} from "@holistics/anfra-sdk/plugins";
import { api, ApiError, read } from "../api/client";
import type { Theme } from "../shell/theme";
import type { QueryInput } from "@metrics-book/charts/page-filters";
export type { Plugin };

export function forbidden(message: string) {
  return new DataAppError({ code: "forbidden", scope: "user", message });
}

// Match the stored-result CSV download cap used by the CLI.
const MAX_CSV_BYTES = 512 * 1024 * 1024;

type Request = Parameters<CoreBackend["submitQuery"]>[0];
type FieldFilter = Exclude<
  Request["input"]["filters"][number],
  { or: unknown }
>;
type OrFilter = { or: { filters: FieldFilter[] }[] };
export type Datasets = Parameters<
  ReturnType<typeof createHost>["mount"]
>[0]["datasets"];
/** Asks once more after a 429's Retry-After; a second 429 becomes the report's error. */
export async function retryQuery<T>(
  query: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  try {
    return await query();
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 429) throw error;
    await new Promise<void>((resolve, reject) => {
      signal.throwIfAborted();
      const abort = () => {
        clearTimeout(timer);
        reject(new Error("The report was closed.", { cause: signal.reason }));
      };
      const timer = setTimeout(
        () => {
          signal.removeEventListener("abort", abort);
          resolve();
        },
        (error.retryAfter ?? 60) * 1000,
      );
      signal.addEventListener("abort", abort, { once: true });
    });
    try {
      return await query();
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 429) throw error;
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
async function refusal<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    throw fromHttpStatus(error.status, error.message, {
      refused: "query_failed",
    });
  }
}

const invalidFilter = (message: string) =>
  new DataAppError({ code: "invalid_request", scope: "client", message });

const FIELD = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?$/;
const JSON_NUMBER = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;
const DATE_RANGE =
  /^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}:\d{2})? until \d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}:\d{2})?$/;
// Above any exponent a warehouse number has. The frame sends the text, and
// writing an exponent out takes as many characters as it says.
const MAX_EXPONENT = 400;

/** A number in JSON's syntax as AQL's: every digit kept, the exponent written out. */
function numberLiteral(value: string): string {
  const match = JSON_NUMBER.exec(value);
  const exponent = Number(match?.[4] ?? 0);
  if (!match || Math.abs(exponent) > MAX_EXPONENT)
    throw invalidFilter(`A cross-filter cannot match the number ${value}.`);
  if (match[4] === undefined) return value;
  const [, sign = "", whole = "", fraction = ""] = match;
  const digits = whole + fraction;
  const point = whole.length + exponent;
  const written =
    point <= 0
      ? `0.${"0".repeat(-point)}${digits}`
      : point >= digits.length
        ? digits.padEnd(point, "0")
        : `${digits.slice(0, point)}.${digits.slice(point)}`;
  return sign + written.replace(/^0+(?=\d)/, "");
}

function literal(
  value: FieldFilter["values"][number],
  semanticType: string | undefined,
): string {
  if (typeof value === "boolean") return String(value);
  if (typeof value === "number") return numberLiteral(String(value));
  if (typeof value !== "string")
    throw invalidFilter("A cross-filter value is text, a number or a boolean.");
  if (semanticType === "number") return numberLiteral(value);
  // AQL strings take JSON's escapes, but these two end a line unless escaped.
  return JSON.stringify(value)
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

function combine(join: "and" | "or", parts: string[]): string {
  const [first, ...rest] = parts;
  // Leaving an empty filter out would show every row instead of the picked ones.
  if (first === undefined)
    throw invalidFilter("A cross-filter needs at least one condition.");
  return rest.length === 0 ? first : `${join}(${parts.join(", ")})`;
}

function fieldCondition(
  filter: FieldFilter,
  semanticType: string | undefined,
): string {
  const { field, operator, values } = filter;
  if (!FIELD.test(field)) throw invalidFilter("Invalid field name");
  if (filter.modifier === undefined && filter.aggregation === undefined) {
    if (operator === "is")
      return combine(
        "or",
        values.map((value) => `${field} is ${literal(value, semanticType)}`),
      );
    if (operator === "is_null" && values.length === 0)
      return `is(${field}, null)`;
    const [range] = values;
    if (
      operator === "matches" &&
      values.length === 1 &&
      typeof range === "string" &&
      DATE_RANGE.test(range)
    )
      return `${field} matches @(${range})`;
  }
  throw invalidFilter(
    `A cross-filter cannot use the operator ${operator} this way.`,
  );
}

/**
 * A cross-filter the SDK sends as `or` groups, as the AQL condition its 0.25.1
 * built: the api takes no `or` filter. The SDK knew each column's type, but an
 * `or` filter no longer carries it, so `semanticType` answers it: AQL refuses a
 * quoted number on a number field.
 */
const crossFilterCondition = (
  filter: OrFilter,
  semanticType: (field: string) => string | undefined,
): string =>
  combine(
    "or",
    filter.or.map((group) =>
      combine(
        "and",
        group.filters.map((each) =>
          fieldCondition(each, semanticType(each.field)),
        ),
      ),
    ),
  );

const run = (
  request: Pick<Request, "dataset" | "aql"> & {
    input: Omit<Request["input"], "filters"> & { filters: FieldFilter[] };
  },
  signal: AbortSignal,
  required?: QueryInput,
) =>
  retryQuery(
    () =>
      read(
        api.POST("/api/v1/query", {
          signal,
          body: {
            dataset: request.dataset,
            aql: request.aql,
            limit: 50_000,
            page_size: 1000,
            input: {
              ...request.input,
              conditions: [
                ...request.input.conditions,
                ...(required?.conditions ?? []),
              ],
              filters: [
                ...request.input.filters.map((filter) => ({
                  ...filter,
                  values: filter.values.map((value) =>
                    typeof value === "number" ? String(value) : value,
                  ),
                })),
                ...(required?.filters ?? []),
              ],
            },
          },
        }),
      ),
    signal,
  );
async function downloadCsv(id: string, signal: AbortSignal): Promise<Blob> {
  try {
    const { data, response } = await api.GET("/api/v1/query-results/{id}.csv", {
      params: { path: { id } },
      parseAs: "stream",
      redirect: "error",
      signal,
    });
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
): CoreBackend & Parameters<typeof exportPlugin>[0] {
  // A reader picks rows from an answer this backend gave, so by then each
  // picked column's type is here.
  const types = new Map<string, string>();
  const typeKey = (dataset: string, field: string) => `${dataset} ${field}`;
  const scoped = (
    { dataset, aql, input }: Pick<Request, "dataset" | "aql" | "input">,
    signal: AbortSignal,
  ) => {
    const sent: (FieldFilter | OrFilter)[] = input.filters;
    const filters: FieldFilter[] = [];
    const conditions = [...input.conditions];
    for (const filter of sent)
      if ("or" in filter)
        conditions.push({
          expr: crossFilterCondition(filter, (field) =>
            types.get(typeKey(dataset, field)),
          ),
        });
      else filters.push(filter);
    return refusal(
      run(
        { dataset, aql, input: { ...input, filters, conditions } },
        signal,
        scope?.(dataset),
      ),
    );
  };
  return {
    async submitQuery(request, signal) {
      let answer = await scoped(request, signal);
      const columns = answer.columns.map((column) => {
        if (column.arrow_type === undefined || column.db_type === undefined)
          throw new Error("Query column metadata missing");
        const semantic_type = column.semantic_type ?? "unknown";
        if (!column.adhoc && !column.isMeasure)
          types.set(
            typeKey(
              request.dataset,
              column.modelId
                ? `${column.modelId}.${column.fieldName}`
                : column.fieldName,
            ),
            semantic_type,
          );
        return {
          ...column,
          semantic_type,
          arrow_type: column.arrow_type,
          db_type: column.db_type,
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
      const answer = await scoped(request, signal);
      const blob = await downloadCsv(answer.result_id, signal);
      signal.throwIfAborted();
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
    /** The block's script threw, or never started. */
    onFailure?: () => void;
  },
) {
  const doc = container.ownerDocument;
  doc.documentElement.style.cssText = "height:100%;margin:0";
  doc.body.style.cssText = "height:100%;margin:0";
  doc.documentElement.style.colorScheme = scheme;
  let tail = Promise.resolve();
  const backend = createBackend(block?.queryInput);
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
    ],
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

export function reportTheme(scheme: Theme) {
  const styles = getComputedStyle(document.documentElement);
  const role = (name: string) => styles.getPropertyValue(`--mb-${name}`).trim();
  return {
    scheme,
    tokens: {
      "color-bg": role("surface"),
      "color-fg": role("ink"),
      "color-muted": role("ink-muted"),
      "color-border": role("border"),
      "color-accent": role("accent"),
      "color-bg-sunken": role("sunken"),
      "color-fg-weak": role("ink-secondary"),
      "color-danger": role("worse"),
      "color-hover": role("sunken"),
      "color-selected": role("accent-soft"),
    },
  };
}
