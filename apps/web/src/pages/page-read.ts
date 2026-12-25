import type { QueryInput } from "@metrics-book/charts/page-filters";
import {
  pageReadRequest,
  partNames,
  type TableLayout,
} from "@metrics-book/charts/page-queries";
import {
  hashKey,
  queryOptions,
  useQuery,
  useQueryClient,
  type QueryClient,
  type QueryExecuteOptions,
  type QueryKey,
  type QueryState,
} from "@tanstack/react-query";
import { createContext, useContext, useEffect, useMemo, useRef } from "react";
import { freshWindow } from "../api/answer-cache";
import { api, ApiError, failed, openedHere, read } from "../api/client";
import { noteReader } from "../api/reader";
import type { operations } from "../api/schema";
import { pageQuery, rendererPagePath, type Page } from "./data";
import {
  pageReadUrl,
  recordEarlyRead,
  sharedNow,
  takeEarlyRead,
} from "./early-read";
import type { FilterSearch } from "./filters";
import {
  holdsRead,
  hoverReading,
  openedPage,
  prefetchHeaders,
  yieldToRead,
} from "./prefetch";
import type { PageViewer } from "./viewer";

// The page's data in one read (docs/specs/2026-12-02-page-query-planner.md,
// D1 and D4): `POST /api/v1/pages/{path}/read` plans the page's queries on
// the server, runs the top of the page first and streams each block's part
// as its query lands. Every block of the open page takes its first data from
// its parts instead of its own `/api/v1/query` calls.

/** A part's answer: exactly what the block's own query would answer. */
type StoredQueryAnswer =
  operations["query"]["responses"][200]["content"]["application/json"];
export type QueryAnswer = Omit<StoredQueryAnswer, "result_id" | "next_cursor"> &
  (
    | { result_id: string; next_cursor: string | null }
    | { result_id: null; next_cursor: null }
  ) & {
    table_layout?: TableLayout;
    /** Put together from several queries, so no stored result holds it. */
    joined?: true;
  };

type DeferredQuery = {
  dataset: string;
  aql: string;
  input?: QueryInput;
  limit?: number;
  page_size?: number;
};

/** An alerts block's rules, as `GET /api/v1/alerts` answers them. */
export type AlertList =
  operations["evaluate_alerts"]["responses"][200]["content"]["application/json"]["alerts"];

/** The part an alerts block's line names. */
export const ALERTS_PART = "alerts";

/** One NDJSON line of a read, parsed. */
export type PageReadLine =
  | { kind: "deferred"; queries: ReadonlyMap<string, DeferredQuery> }
  | { kind: "answer"; block: string; part: string; answer: QueryAnswer }
  | { kind: "alerts"; block: string; part: string; alerts: AlertList }
  | {
      kind: "refused";
      block: string;
      part: string;
      error: ApiError;
      withheld?: true;
    }
  /** The read stopped: every part still pending fails with this refusal. */
  | { kind: "stop"; error: ApiError }
  | {
      kind: "done";
      queries: number;
      /** The days the read's periods end on. */
      days?: unknown;
      timing?: ServerTiming;
      unapplied?: readonly Unapplied[];
    };

/**
 * Something of the page that one figure does not follow, from the read's done
 * line: a filter that is on (or the entity the page is open for), the page's
 * period, or what the block groups by, so each row repeats the metric's total.
 */
export type Unapplied = {
  /** The block's id, `<section>.<block>`, or `header`. */
  block: string;
  dataset: string;
  metric: string;
  /** Absent, with `filter`, where this reader sees the field masked. */
  field?: string;
} & (
  | {
      kind: "filter";
      /** The filter's or the parameter's name. */ filter?: string;
    }
  | { kind: "period" }
  | { kind: "rows" }
);

/**
 * Where the server spent the read's time, on a signed-in reader's done line
 * (the API's TimingSummary); the browser only hands it to page-timing.ts.
 */
export type ServerTiming = Readonly<Record<string, unknown>>;

type Landed =
  | { status: "answer"; answer: QueryAnswer }
  | { status: "alerts"; alerts: AlertList }
  /**
   * `withheld`: the part's metric is withheld from this reader, so the read
   * asked for none of it and the block's other parts still land.
   */
  | { status: "error"; error: ApiError; withheld?: true };

/** What a read has answered so far, kept as the read query's data. */
export type PageReadSnapshot = {
  /** Each fetch of a read is a new generation; a block's own cache is keyed by it. */
  generation: number;
  phase: "reading" | "done" | "stopped";
  /** The parts landed so far, by `partKey`. */
  parts: ReadonlyMap<string, Landed>;
  /** The exact queries this generation reserved for a later interaction. */
  deferred?: {
    generation: number;
    queries: ReadonlyMap<string, DeferredQuery>;
  };
  /** Why the read stopped, when it did. */
  stop: ApiError | null;
  /** The queries the read ran, from its done line. */
  queries: number | null;
  /** The days its periods end on, from the done line. */
  days?: unknown;
  /** The server's timing, from a signed-in reader's done line. */
  timing?: ServerTiming;
  /** What the figures do not follow, from the done line; absent when they follow it all. */
  unapplied?: readonly Unapplied[];
};

export const partKey = (block: string, part: string) => `${block} ${part}`;

/**
 * Splits text that arrives in chunks into whole lines: a line split across
 * chunks is held until its end arrives. Blank lines are dropped.
 */
export function lineSplitter() {
  let rest = "";
  return {
    push(chunk: string): string[] {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop() ?? "";
      return lines.filter((line) => line.trim() !== "");
    },
    /** The last line, when the text did not end with a newline. */
    end(): string[] {
      const last = rest;
      rest = "";
      return last.trim() === "" ? [] : [last];
    },
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The fields every query answer carries that a block reads. */
function isQueryAnswer(value: unknown): value is QueryAnswer {
  if (!isRecord(value) || !isRecord(value.result)) return false;
  const { result, columns, table_layout: layout } = value;
  if (
    layout !== undefined &&
    (!isRecord(layout) ||
      typeof layout.dataset !== "string" ||
      typeof layout.key !== "string" ||
      !Array.isArray(layout.fields) ||
      !layout.fields.every(
        (item: unknown) =>
          isRecord(item) &&
          typeof item.name === "string" &&
          typeof item.alias === "string",
      ) ||
      (layout.withheld !== undefined &&
        (!Array.isArray(layout.withheld) ||
          !layout.withheld.every(
            (item: unknown) =>
              isRecord(item) &&
              typeof item.name === "string" &&
              isRecord(item.error) &&
              typeof item.error.message === "string",
          ))))
  )
    return false;
  return (
    Array.isArray(result.fields) &&
    Array.isArray(result.records) &&
    Array.isArray(columns) &&
    (typeof value.result_id === "string" ||
      (value.result_id === null &&
        value.next_cursor === null &&
        value.total_rows === result.records.length &&
        typeof value.request_id === "string"))
  );
}

/** The fields of each alert that the alerts block reads. */
function isAlertList(value: unknown): value is AlertList {
  return (
    Array.isArray(value) &&
    value.every(
      (alert: unknown) =>
        isRecord(alert) &&
        typeof alert.rule === "string" &&
        typeof alert.severity === "string" &&
        isRecord(alert.when) &&
        isRecord(alert.metric) &&
        isRecord(alert.period) &&
        Array.isArray(alert.groups) &&
        alert.groups.every(
          (group: unknown) => isRecord(group) && isRecord(group.by),
        ),
    )
  );
}

/** Validate the query body received over the stream before retaining it for a later read. */
function isQueryInput(value: unknown): value is QueryInput {
  if (!isRecord(value)) return false;
  return (
    Array.isArray(value.filters) &&
    value.filters.every(
      (f: unknown) =>
        isRecord(f) &&
        typeof f.field === "string" &&
        typeof f.operator === "string" &&
        Array.isArray(f.values) &&
        f.values.every(
          (v: unknown) => typeof v === "string" || typeof v === "boolean",
        ) &&
        (f.modifier === undefined || typeof f.modifier === "string") &&
        (f.aggregation === undefined || typeof f.aggregation === "string"),
    ) &&
    Array.isArray(value.conditions) &&
    value.conditions.every(
      (c: unknown) => isRecord(c) && typeof c.expr === "string",
    ) &&
    Array.isArray(value.sorts) &&
    value.sorts.every(
      (s: unknown) =>
        isRecord(s) &&
        typeof s.field === "string" &&
        (s.direction === "asc" || s.direction === "desc"),
    ) &&
    Array.isArray(value.dateDrills) &&
    value.dateDrills.every(
      (d: unknown) =>
        isRecord(d) &&
        typeof d.field === "string" &&
        typeof d.grain === "string",
    )
  );
}

function deferredQueries(items: unknown[]): ReadonlyMap<string, DeferredQuery> {
  const queries = new Map<string, DeferredQuery>();
  for (const item of items) {
    if (
      !isRecord(item) ||
      typeof item.block !== "string" ||
      typeof item.part !== "string" ||
      !isRecord(item.query)
    )
      throw unreadable();
    const { dataset, aql, input, limit, page_size } = item.query;
    if (
      typeof dataset !== "string" ||
      typeof aql !== "string" ||
      (input !== undefined && !isQueryInput(input)) ||
      (limit !== undefined && typeof limit !== "number") ||
      (page_size !== undefined && typeof page_size !== "number")
    )
      throw unreadable();
    queries.set(partKey(item.block, item.part), {
      dataset,
      aql,
      input,
      limit,
      page_size,
    });
  }
  return queries;
}

/** A line's refusal as the ApiError a block's own query would have thrown. */
function refusalOf(value: unknown): ApiError | undefined {
  if (
    !isRecord(value) ||
    typeof value.status !== "number" ||
    typeof value.code !== "string" ||
    typeof value.message !== "string"
  )
    return undefined;
  return failed(value.status, value);
}

const unreadable = () =>
  new ApiError(
    0,
    "page_read.unreadable",
    "The page's data arrived in a form this page cannot read. Reload the page.",
  );

/** The done line's list without the entries this page cannot read: a mark is never worth the page. */
function unappliedOf(value: unknown): readonly Unapplied[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown): Unapplied[] => {
    if (!isRecord(entry)) return [];
    const { block, dataset, metric, field, kind, filter } = entry;
    if (
      typeof block !== "string" ||
      typeof dataset !== "string" ||
      typeof metric !== "string"
    )
      return [];
    const figure = {
      block,
      dataset,
      metric,
      ...(typeof field === "string" && { field }),
    };
    if (kind === "period" || kind === "rows") return [{ ...figure, kind }];
    return kind === "filter"
      ? [
          {
            ...figure,
            kind,
            ...(typeof filter === "string" && filter !== "" && { filter }),
          },
        ]
      : [];
  });
}

/** One line of the read's body, or a failure that names it unreadable. */
export function parseLine(text: string): PageReadLine {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new ApiError(0, "page_read.unreadable", unreadable().message, {
      cause: error,
    });
  }
  if (!isRecord(value)) throw unreadable();
  if (Array.isArray(value.deferred))
    return { kind: "deferred", queries: deferredQueries(value.deferred) };
  if (value.done === true && typeof value.queries === "number") {
    const unapplied = unappliedOf(value.unapplied);
    return {
      kind: "done",
      queries: value.queries,
      ...(value.days !== undefined && { days: value.days }),
      ...(isRecord(value.timing) && { timing: value.timing }),
      ...(unapplied.length > 0 && { unapplied }),
    };
  }
  const error = value.error === undefined ? undefined : refusalOf(value.error);
  if (typeof value.block === "string" && typeof value.part === "string") {
    const { block, part } = value;
    if (isQueryAnswer(value.answer))
      return { kind: "answer", block, part, answer: value.answer };
    if (part === ALERTS_PART && isAlertList(value.alerts))
      return { kind: "alerts", block, part, alerts: value.alerts };
    if (error !== undefined)
      return {
        kind: "refused",
        block,
        part,
        error,
        ...(value.withheld === true && { withheld: true }),
      };
  } else if (error !== undefined) return { kind: "stop", error };
  throw unreadable();
}

/** The snapshot after one more line. */
export function applyLine(
  snapshot: PageReadSnapshot,
  line: PageReadLine,
): PageReadSnapshot {
  switch (line.kind) {
    case "deferred":
      return {
        ...snapshot,
        deferred: { generation: snapshot.generation, queries: line.queries },
      };
    case "answer":
    case "alerts":
    case "refused": {
      const parts = new Map(snapshot.parts);
      parts.set(
        partKey(line.block, line.part),
        line.kind === "answer"
          ? { status: "answer", answer: line.answer }
          : line.kind === "alerts"
            ? { status: "alerts", alerts: line.alerts }
            : {
                status: "error",
                error: line.error,
                ...(line.withheld && { withheld: true }),
              },
      );
      return { ...snapshot, parts };
    }
    case "stop":
      return { ...snapshot, phase: "stopped", stop: line.error };
    case "done":
      return {
        ...snapshot,
        phase: "done",
        queries: line.queries,
        ...(line.days !== undefined && { days: line.days }),
        ...(line.timing !== undefined && { timing: line.timing }),
        ...(line.unapplied !== undefined && { unapplied: line.unapplied }),
      };
  }
}

/**
 * Generations count up from the time the page loaded, so a read kept across
 * a reload never shares a generation with a read made after it.
 */
let generations = Date.now() * 1000;

/** A read that has not answered anything yet. */
export const startSnapshot = (): PageReadSnapshot => ({
  generation: ++generations,
  phase: "reading",
  parts: new Map(),
  stop: null,
  queries: null,
});

export type PageReadKey =
  | readonly [
      "pages",
      "read",
      string,
      FilterSearch,
      string | null,
      PageViewer | null,
    ]
  | readonly [
      "pages",
      "read",
      string,
      FilterSearch,
      string | null,
      PageViewer | null,
      readonly string[],
    ];

const readKey = (
  path: string,
  filters: FilterSearch,
  parameter: string | null,
  viewer: PageViewer | null,
  blocks?: readonly string[],
): PageReadKey =>
  blocks === undefined
    ? ["pages", "read", path, filters, parameter, viewer]
    : ["pages", "read", path, filters, parameter, viewer, blocks];

/** The early read's response as the api client answers a streamed read. */
async function adoptEarly(pending: Promise<Response>) {
  const response = await pending;
  // The early read skips the client, so it says here whom it was read for.
  noteReader(response);
  if (response.ok)
    return { data: response.body, error: undefined, response } as const;
  const error: unknown = await response.json().catch(() => undefined);
  return { data: undefined, error, response } as const;
}

/**
 * The open page's one read, keyed by its path, its own filters, its entity
 * and who reads it (null when the account could not be read): a change of
 * any starts a new read, and the last read's query loses its observers,
 * which aborts it. A read cut short before its last line is stale at once,
 * so a return to the page reads again.
 */
export const pageReadQuery = (
  path: string,
  filters: FilterSearch,
  parameter: string | null,
  viewer: PageViewer | null,
  caller: "interactive" | "renderer" = "interactive",
  /** Only these blocks, by place, as a block in a person's space reads. */
  blocks?: readonly string[],
) => {
  const deferKpiComparisons =
    caller === "interactive" && viewer?.startsWith("person:") === true;
  return queryOptions({
    queryKey: readKey(path, filters, parameter, viewer, blocks),
    retry: false,
    // The snapshot holds Maps; nothing in it is worth comparing deeply.
    structuralSharing: false,
    // Kept across a reload only once the read has everything.
    meta: {
      deferKpiComparisons,
      keep: (snapshot: PageReadSnapshot) => snapshot.phase === "done",
    },
    queryFn: async (context) => {
      const { client, signal, queryKey, meta } = context;
      const hash = hashKey(queryKey);
      const hover =
        meta?.["prefetch"] === true ? hoverReading(hash) : undefined;
      if (hover?.read !== undefined && !hover.wanted) {
        const ahead = hover.read;
        const wanted = () => hover.wanted;
        try {
          const early = await readAhead(context, ahead.name);
          if (early !== undefined) {
            ahead.answered = true;
            return early;
          }
        } catch (error) {
          signal.throwIfAborted();
          if (!wanted()) throw error;
        }
        // Refused or incomplete. A page the person has opened meanwhile reads
        // for itself, as it would have; nobody else asked.
        if (!wanted()) throw new Error("The read ahead was not answered.");
      }
      yieldToRead(client, hash);
      let snapshot = startSnapshot();
      client.setQueryData(queryKey, snapshot);
      const json = pageReadRequest({
        viewer,
        interactive: caller === "interactive",
        filters,
        parameter,
        blocks,
      });
      // The typed body the client checks; the bytes sent are `json`.
      const request = JSON.parse(json) as NonNullable<
        operations["read_page"]["requestBody"]
      >["content"]["application/json"];
      // The open page's own read can start from the HTML (early-read.ts):
      // taken only when it is this exact request.
      const opened = caller === "interactive" && blocks === undefined;
      const shared = opened ? sharedNow() : null;
      const early = opened ? takeEarlyRead(pageReadUrl(path), json) : undefined;
      if (early !== undefined) {
        if (signal.aborted) early.controller.abort();
        signal.addEventListener(
          "abort",
          () => {
            early.controller.abort();
          },
          { once: true },
        );
      }
      // Recorded as it is sent: a person who leaves before a slow answer
      // arrives still opens the page early next time. A document another
      // site opened records nothing for one the person opens.
      if (opened && openedHere())
        recordEarlyRead({ path, body: json, filters, shared });
      const body = await read(
        early !== undefined
          ? adoptEarly(early.response)
          : api.POST("/api/v1/pages/{path}/read", {
              params: { path: { path } },
              // The export credential checks the same literal separators as the router.
              ...(caller === "renderer" && {
                pathSerializer: (template: string) =>
                  template.replace("{path}", rendererPagePath(path)),
              }),
              body: request,
              bodySerializer: () => json,
              parseAs: "stream",
              signal,
            }),
      );
      if (body === null) throw unreadable();
      await readLines(body, signal, (line) => {
        // A cancelled read writes nothing more: a newer fetch of the same
        // key may already hold the cache, and this line would overwrite it.
        signal.throwIfAborted();
        snapshot = applyLine(snapshot, line);
        client.setQueryData(queryKey, snapshot);
      });
      if (snapshot.phase === "reading")
        throw new ApiError(
          0,
          "page_read.incomplete",
          "The page's data stopped arriving before it was complete. Try again.",
        );
      return snapshot;
    },
    staleTime: (query) =>
      holdsRead(query.queryHash) ? Infinity : readStaleTime(query.state.data),
  });

  /**
   * The same read, sent ahead of a click. Undefined when the api had no room
   * for it, or when a part of it failed for want of room or time, which the
   * page's own read may not.
   */
  async function readAhead(
    {
      client,
      signal,
      queryKey,
    }: { client: QueryClient; signal: AbortSignal; queryKey: PageReadKey },
    name: string,
  ): Promise<PageReadSnapshot | undefined> {
    let snapshot = startSnapshot();
    client.setQueryData(queryKey, snapshot);
    const json = pageReadRequest({
      viewer,
      interactive: true,
      filters,
      parameter,
    });
    const answer = await api.POST("/api/v1/pages/{path}/read", {
      params: { path: { path } },
      headers: prefetchHeaders(name),
      body: JSON.parse(json) as NonNullable<
        operations["read_page"]["requestBody"]
      >["content"]["application/json"],
      bodySerializer: () => json,
      parseAs: "stream",
      signal,
    });
    if (answer.response.status === 204) return undefined;
    const body = await read(Promise.resolve(answer));
    if (body === null) return undefined;
    await readLines(body, signal, (line) => {
      signal.throwIfAborted();
      snapshot = applyLine(snapshot, line);
      client.setQueryData(queryKey, snapshot);
    });
    const failedPart = [...snapshot.parts.values()].some(
      (part) => part.status === "error" && part.error.status >= 429,
    );
    return snapshot.phase === "done" && !failedPart ? snapshot : undefined;
  }
};

/**
 * The open page has asked for its data: it joins or takes the read made ahead
 * of the click when that is this exact read, which is then recorded for the
 * next load of the address as a read the page sends itself is.
 */
export function takeReadAhead(client: QueryClient, key: PageReadKey) {
  const [, , path, filters, parameter, viewer] = key;
  const taken = openedPage(client, path, hashKey(key));
  if (taken === undefined || !openedHere()) return;
  recordEarlyRead({
    path,
    body: pageReadRequest({ viewer, interactive: true, filters, parameter }),
    filters,
    shared: sharedNow(),
  });
}

const readStaleTime = (snapshot: PageReadSnapshot | undefined) =>
  snapshot?.phase === "reading" ? 0 : freshWindow();

/**
 * Reads the page again when its read failed or went stale and nothing is
 * reading it now. Present keeps the live page's read, whose observer is
 * already open, so opening Present would otherwise show it as it is.
 */
export function refreshRead(client: QueryClient, key: PageReadKey) {
  const query = client
    .getQueryCache()
    .find<PageReadSnapshot>({ queryKey: key, exact: true });
  if (query === undefined || query.state.fetchStatus !== "idle") return;
  if (
    query.state.status === "error" ||
    query.isStaleByTime(readStaleTime(query.state.data))
  )
    void client.invalidateQueries({ queryKey: key, exact: true });
}

/** Reads an NDJSON body line by line, handing each parsed line on as it arrives. */
export async function readLines(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onLine: (line: PageReadLine) => void,
) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const lines = lineSplitter();
  const hand = async (texts: readonly string[]) => {
    for (const text of texts) {
      let line: PageReadLine;
      try {
        line = parseLine(text);
        onLine(line);
      } catch (error) {
        // Nothing after a line this page cannot read is read: the body stops.
        await reader.cancel();
        throw error;
      }
    }
  };
  for (;;) {
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await reader.read();
    } catch (error) {
      signal.throwIfAborted();
      throw new ApiError(
        0,
        "unreachable",
        "The connection broke while the page's data was arriving. Check your connection, then try again.",
        { cause: error },
      );
    }
    if (chunk.done) break;
    await hand(lines.push(decoder.decode(chunk.value, { stream: true })));
  }
  await hand([...lines.push(decoder.decode()), ...lines.end()]);
}

/** Which fetch of which read a block's data comes from. */
export type ReadRef = {
  key: PageReadKey;
  generation: number;
  deferKpiComparisons?: boolean;
  deferred?: ReadonlyMap<string, DeferredQuery>;
};

/** One block's place in the open page's read. */
export type BlockRead = { read: ReadRef; block: string };

/** A block's parts: the block, and the prefix its parts share, such as `tile:0`. */
export type PartSource = BlockRead & { name: string };

/** The read the open page's blocks take their data from: the page's, Present's or the preview's. */
export const PageReadContext = createContext<
  ReturnType<typeof pageReadQuery> | undefined
>(undefined);
/** The id of the block being drawn, `<section>.<block>`, as the read names it. */
export const BlockIdContext = createContext<string | undefined>(undefined);
/** Whether the block's section has it on the screen: not folded or out of sight. */
export const BlocksShownContext = createContext(true);

/**
 * Where this block's data comes from: undefined where there is no page read
 * (a block outside a page), so the block reads on its own; null while the read has not started; otherwise the read's current
 * generation and this block's id. Re-renders only when the generation does.
 */
export function useBlockRead(): BlockRead | null | undefined {
  const options = useContext(PageReadContext);
  const block = useContext(BlockIdContext);
  const plan = useQuery({
    ...(options ?? NO_READ),
    // This observer only listens: the page's own observer starts the read.
    enabled: false,
    // This immutable plan lands before its eager answers. Blocks need no update for each row or part.
    select: (snapshot) => snapshot.deferred ?? snapshot.generation,
  }).data;
  if (options === undefined || block === undefined) return undefined;
  if (plan === undefined) return null;
  return {
    read: {
      key: options.queryKey,
      generation: typeof plan === "number" ? plan : plan.generation,
      deferred: typeof plan === "number" ? undefined : plan.queries,
      deferKpiComparisons: options.meta?.deferKpiComparisons === true,
    },
    block,
  };
}
const NO_READ = pageReadQuery("", {}, null, null);

const FOLLOWS_ALL: readonly Unapplied[] = [];

/**
 * What the figures of the block being drawn do not follow. It lands with the
 * read's last line, and a new read of the page starts without it.
 */
export function useUnapplied(): readonly Unapplied[] {
  const options = useContext(PageReadContext);
  const block = useContext(BlockIdContext);
  const { data } = useQuery({
    ...(options ?? NO_READ),
    enabled: false,
    select: (snapshot) => snapshot.unapplied ?? FOLLOWS_ALL,
  });
  return useMemo(() => {
    const own =
      options === undefined
        ? []
        : (data ?? []).filter((entry) => entry.block === block);
    return own.length === 0 ? FOLLOWS_ALL : own;
  }, [options, data, block]);
}

/** Whether the read refused this part because its metric is withheld from the reader. */
export const partWithheld = (
  snapshot: PageReadSnapshot | undefined,
  source: BlockRead,
  part: string,
): boolean => {
  if (snapshot?.generation !== source.read.generation) return false;
  const landed = snapshot.parts.get(partKey(source.block, part));
  return landed?.status === "error" && landed.withheld === true;
};

/**
 * Which of this block's parts the read refused as withheld, or null while
 * it still reads and has sent no part yet: it sends these before any answer.
 * A read that failed or was cancelled before that sends none, so nobody waits
 * for it. Re-renders only when this changes.
 */
export function useWithheldParts(
  read: BlockRead | null | undefined,
  parts: readonly string[],
): ReadonlySet<string> | null {
  const options = useContext(PageReadContext);
  const { data: held, fetchStatus } = useQuery({
    ...(options ?? NO_READ),
    enabled: false,
    select: (snapshot) =>
      read == null
        ? ""
        : snapshot.phase === "reading" && snapshot.parts.size === 0
          ? null
          : parts
              .filter((part) => partWithheld(snapshot, read, part))
              .join("\n"),
  });
  if (held === null && fetchStatus === "fetching") return null;
  return new Set(held ? held.split("\n") : []);
}

/** The source for one of the block's parts. */
export const partSource = (
  read: BlockRead | undefined,
  name: string,
): PartSource | undefined =>
  read === undefined ? undefined : { ...read, name };

type Outcome =
  | { answer: QueryAnswer }
  | { alerts: AlertList }
  | { error: Error }
  /** A later fetch of the read replaced this one. */
  | { superseded: true }
  | undefined;

/**
 * A part's outcome in the read's current state, or undefined while it may
 * still land.
 */
export function partOutcome(
  state: QueryState<PageReadSnapshot> | undefined,
  generation: number,
  block: string,
  part: string,
): Outcome {
  const snapshot = state?.data;
  if (snapshot === undefined || snapshot.generation < generation)
    return undefined;
  if (snapshot.generation > generation) return { superseded: true };
  const landed = snapshot.parts.get(partKey(block, part));
  if (landed?.status === "answer") return { answer: landed.answer };
  if (landed?.status === "alerts") return { alerts: landed.alerts };
  if (landed?.status === "error") return { error: landed.error };
  // A guide block whose figure list the catalog refused has no figures
  // planned at all: each figure fails with the block's own refusal.
  const whole = snapshot.parts.get(partKey(block, partNames.figures));
  if (whole?.status === "error") return { error: whole.error };
  if (snapshot.phase === "stopped" && snapshot.stop !== null)
    return { error: snapshot.stop };
  if (snapshot.phase === "done")
    return {
      error: new Error(
        `The page read has no part ${part} for block ${block}: the plan and the block disagree.`,
      ),
    };
  if (state?.status === "error" && state.fetchStatus === "idle")
    return { error: state.error ?? unreadable() };
  // A read cancelled mid-stream is put back to its last snapshot, still
  // reading but no longer fetching: nothing more lands in it.
  if (state?.fetchStatus === "idle") return { superseded: true };
  return undefined;
}

/**
 * The answer of one of a block's parts, once it lands. It fails with the
 * part's refusal, the read's stop or the read's own failure, as the block's
 * own query would have failed.
 */
export async function pagePart(
  client: QueryClient,
  source: BlockRead,
  part: string,
  signal: AbortSignal,
): Promise<QueryAnswer> {
  const landed = await landedPart(client, source, part, signal);
  if ("answer" in landed) return landed.answer;
  throw new Error(
    `The page read's part ${part} for block ${source.block} is not a query's answer.`,
  );
}

/**
 * An alerts block's rules, once the read answers them. It fails as
 * `pagePart` fails, and as the block's own `GET /api/v1/alerts` would.
 */
export async function pageAlerts(
  client: QueryClient,
  source: BlockRead,
  signal: AbortSignal,
): Promise<AlertList> {
  const landed = await landedPart(client, source, ALERTS_PART, signal);
  if ("alerts" in landed) return landed.alerts;
  throw new Error(
    `The page read's part ${ALERTS_PART} for block ${source.block} is not an alerts answer.`,
  );
}

function landedPart(
  client: QueryClient,
  source: BlockRead,
  part: string,
  signal: AbortSignal,
): Promise<{ answer: QueryAnswer } | { alerts: AlertList }> {
  const cache = client.getQueryCache();
  // Looked up once: each line notifies every listener, and a scan of the
  // whole cache per line, part and observer grows with all three.
  const query = cache.find<PageReadSnapshot>({
    queryKey: source.read.key,
    exact: true,
  });
  return new Promise((resolve, reject) => {
    if (query === undefined) {
      reject(
        new Error(
          `The page read for block ${source.block} is not in the cache, so its part ${part} can never land.`,
        ),
      );
      return;
    }
    const settle = (state: QueryState<PageReadSnapshot>) => {
      const outcome = partOutcome(
        state,
        source.read.generation,
        source.block,
        part,
      );
      if (outcome === undefined) return;
      stop();
      if ("answer" in outcome || "alerts" in outcome) resolve(outcome);
      else if ("error" in outcome) {
        if (import.meta.env.DEV && !(outcome.error instanceof ApiError))
          console.error(outcome.error.message);
        reject(outcome.error);
      } else
        reject(
          new DOMException("A newer page read replaced this one", "AbortError"),
        );
    };
    const unsubscribe = cache.subscribe((event) => {
      if (event.query !== query) return;
      if (event.type === "updated") settle(query.state);
      else if (event.type === "removed") {
        stop();
        reject(new DOMException("The page read was dropped", "AbortError"));
      }
    });
    const abort = () => {
      stop();
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException("The block's read was left", "AbortError"),
      );
    };
    function stop() {
      unsubscribe();
      signal.removeEventListener("abort", abort);
    }
    if (signal.aborted) abort();
    else {
      signal.addEventListener("abort", abort, { once: true });
      settle(query.state);
    }
  });
}

/**
 * A block's part query run from inside another block's query, such as a
 * built-in block a script draws: when the outer query is cancelled, so is
 * this one, so its part stops waiting and nothing is left fetching. Outside
 * a page read it is a plain `client.query`; a query no read keys may be
 * shared, and is never cancelled from here.
 */
export async function queryPart<
  TQueryFnData,
  TError,
  TData,
  TQueryData,
  TQueryKey extends QueryKey,
>(
  client: QueryClient,
  options: QueryExecuteOptions<
    TQueryFnData,
    TError,
    TData,
    TQueryData,
    TQueryKey
  >,
  read: BlockRead | undefined,
  signal: AbortSignal,
): Promise<TData> {
  signal.throwIfAborted();
  if (read === undefined) return client.query(options);
  const cancel = () => {
    void client.cancelQueries({ queryKey: options.queryKey, exact: true });
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await client.query(options);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

/**
 * What a block's query adds for a part read: its key names the read and its
 * generation last, it never goes stale on its own (the read decides when to
 * read again), and while a newer generation lands it keeps the last one's
 * data rather than flashing back to loading.
 */
export function readKeyed<Key extends readonly unknown[]>(
  key: Key,
  source: PartSource | undefined,
) {
  if (source === undefined) return { queryKey: key };
  const place = [...key, "read", source.read.key, source.block, source.name];
  return {
    queryKey: [...place, source.read.generation] as const,
    staleTime: Number.POSITIVE_INFINITY,
    placeholderData: <T>(
      previous: T | undefined,
      previousQuery: { queryKey: readonly unknown[] } | undefined,
    ) =>
      previousQuery !== undefined &&
      JSON.stringify(previousQuery.queryKey.slice(0, -1)) ===
        JSON.stringify(place)
        ? previous
        : undefined,
  };
}

/**
 * Keeps an open page and its read on the same days. A night load or midnight
 * between the two leaves the page naming one last day and its numbers ending
 * on another, so each is asked again, once for every such pair.
 */
export function useSameDays(
  options: ReturnType<typeof pageReadQuery>,
  page: Page | undefined,
  path: string,
) {
  const client = useQueryClient();
  const read = useQuery({
    ...options,
    enabled: false,
    select: ({ days }) => (days === undefined ? undefined : hashKey([days])),
  }).data;
  const shown = page === undefined ? undefined : hashKey([page.days]);
  const asked = useRef<string>(undefined);
  const readKey = options.queryKey;
  useEffect(() => {
    if (read === undefined || shown === undefined || read === shown) return;
    const pair = `${read} ${shown}`;
    if (asked.current === pair) return;
    asked.current = pair;
    for (const queryKey of [pageQuery(path).queryKey, readKey])
      void client.invalidateQueries({ queryKey, exact: true });
    // The hash of the read's key names it.
  }, [client, path, read, shown, hashKey(readKey)]);
}
