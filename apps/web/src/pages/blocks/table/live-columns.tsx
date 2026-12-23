/*
 * The columns of a table that an app's own backend answers (D17). The table
 * is read and drawn first: nothing here is waited for, and what goes wrong
 * here stays in these columns. Neither an app's answer nor a token is kept
 * past this tab's memory.
 */
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { accountQueryReference } from "../../../api/account-reference";
import { api, ApiError, read } from "../../../api/client";
import type { Column } from "../../../shell/data-table";
import { usePageDefinition } from "../records/data";
import { NoValue } from "../no-value";
import { appAddress, askPart, LIVE_MS } from "./live-ask";
import {
  appOf,
  liveAnswer,
  liveBatches,
  liveKeys,
  liveRefs,
  liveText,
  type LivePage,
  type LivePart,
  type LiveRow,
  type LiveRows,
} from "./live-data";

/** An answer is asked again after this long. */
const KEPT_MS = 60_000;

/** Rows that change again this soon are asked about once. */
const SETTLES_MS = 250;

/** How long the api signs a token for. */
const TOKEN_MS = 60_000;

/**
 * The tokens in hand, in this tab's memory alone: a part's token lasts a
 * minute, and the person's allowance is spent by each one signed.
 */
const tokens = new Map<string, { token: string; until: number }>();

/** One id for this load of the page, for the app's own log. */
let visit: string | undefined;

async function tokenFor(
  part: LivePart,
  person: string,
  signal: AbortSignal,
): Promise<string> {
  const held = JSON.stringify([person, part.origin, part.app, part.part]);
  const kept = tokens.get(held);
  // Ten seconds are left for the app to answer in.
  if (kept !== undefined && kept.until - LIVE_MS > Date.now())
    return kept.token;
  tokens.delete(held);
  visit ??= crypto.randomUUID();
  const body = { person, origin: part.origin, visit, part: part.part };
  // A token lasts a minute. Counted from the asking too, so a browser whose
  // clock runs slow does not hold one the app has stopped taking.
  const asked = Date.now();
  const { token, expires_at } = await read(
    api.POST("/api/v1/apps/{name}/token", {
      params: { path: { name: part.app } },
      body,
      signal,
    }),
  );
  tokens.set(held, {
    token,
    until: Math.min(expires_at * 1000, asked + TOKEN_MS),
  });
  return token;
}

/** The keys once they have stood a moment; the first rows are asked at once. */
function useSettled(keys: readonly string[]): readonly string[] {
  const written = JSON.stringify(keys);
  const [settled, setSettled] = useState(written);
  useEffect(() => {
    if (written === settled) return;
    const timer = setTimeout(
      () => {
        setSettled(written);
      },
      settled === "[]" ? 0 : SETTLES_MS,
    );
    return () => {
      clearTimeout(timer);
    };
  }, [written, settled]);
  return JSON.parse(settled) as string[];
}

async function readPart(
  part: LivePart,
  person: string,
  keys: readonly string[],
  signal: AbortSignal,
): Promise<LiveRows> {
  // No token is signed for an address this page would not ask.
  if (!appAddress(part.url, part.origin))
    throw new Error("The app's address is not one a page can ask.");
  const token = await tokenFor(part, person, signal);
  const rows = new Map<string, LiveRow>();
  for (const batch of liveBatches(keys)) {
    const answer = await askPart({
      url: part.url,
      origin: part.origin,
      token,
      contract: part.contract,
      keys: batch,
      signal,
    });
    for (const [key, row] of liveAnswer(answer, batch, part.columns))
      rows.set(key, row);
  }
  return rows;
}

const time = (at: number) =>
  new Date(at).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });

const line = (key: string, children: ReactNode) => (
  <p key={key} className="text-meta text-ink-secondary" data-live-note>
    {children}
  </p>
);

export function useLiveColumns({
  live,
  rows,
  keyName,
  masked,
  file,
  unseen,
}: {
  /** The table's `live`, as the page file built it. */
  live: unknown;
  /** The rows on the screen. */
  rows: readonly Readonly<Record<string, unknown>>[];
  keyName: string;
  /** The rows' keys came masked, or not at all: none is sent. */
  masked: boolean;
  /** A printed page or a picture: it holds the governed part alone. */
  file: boolean;
  /** The table is folded away, so no row is on the screen. */
  unseen: boolean;
}) {
  // The page answer, with what it says of its live columns.
  const page: (LivePage & { sections: unknown }) | undefined =
    usePageDefinition();
  const me = useQuery({ ...accountQueryReference, enabled: false });
  const person = me.data?.kind === "person" ? me.data.id : undefined;
  const refs = liveRefs(live);
  const partOf = (from: string) =>
    page?.live_parts !== undefined && Object.hasOwn(page.live_parts, from)
      ? page.live_parts[from]
      : undefined;
  const found = refs.flatMap((ref) => {
    const part = partOf(ref.from);
    const column =
      part !== undefined && Object.hasOwn(part.columns, ref.column)
        ? part.columns[ref.column]
        : undefined;
    return part === undefined || column === undefined
      ? []
      : [{ ref, part, column }];
  });
  const drawn = file || masked ? [] : found;
  const froms = [...new Set(drawn.map(({ ref }) => ref.from))];
  const parts = froms.flatMap((from) => partOf(from) ?? []);
  const keys = useSettled(drawn.length === 0 ? [] : liveKeys(rows, keyName));
  const answers = useQueries({
    queries: parts.map((part) => ({
      queryKey: [
        "live",
        person,
        part.url,
        part.contract,
        JSON.stringify(part.columns),
        keys,
      ],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        readPart(part, person ?? "", keys, signal),
      enabled: person !== undefined && keys.length > 0 && !unseen,
      staleTime: KEPT_MS,
      gcTime: KEPT_MS,
      retry: false,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      meta: { keep: () => false },
    })),
  });

  // The api refused the token: the page's account of this reader is old.
  const client = useQueryClient();
  const stale = answers.some(
    ({ error }) =>
      error instanceof ApiError && [403, 404, 409].includes(error.status),
  );
  useEffect(() => {
    if (stale) void client.invalidateQueries({ queryKey: ["pages", "page"] });
  }, [stale, client]);

  const names = drawn.map(({ ref, part, column }) => ({
    name:
      (column.label ?? ref.column) +
      (column.unit === undefined ? "" : ` (${column.unit})`),
    from: `${part.label} · live`,
  }));
  const head: Column[] = names.map(({ name, from }, index) => {
    const said = `${name}, ${from}`;
    const twice = names.findIndex(
      (other) => other.name === name && other.from === from,
    );
    return {
      // A heading is its column's key: two parts may name a column alike.
      label: twice === index ? said : `${said} (${String(index + 1)})`,
      className:
        drawn[index]?.column.type === "integer" ||
        drawn[index]?.column.type === "decimal"
          ? "mb-table-num"
          : undefined,
      heading: (
        <span>
          {name} <span className="text-meta text-ink-muted">{from}</span>
        </span>
      ),
    };
  });

  // Where a part that failed says so: the first row that was asked about.
  const saysAt = rows.findIndex((row) => liveKeys([row], keyName).length > 0);
  const cells = (
    row: Readonly<Record<string, unknown>>,
    at: number,
  ): ReactNode[] => {
    const [key] = liveKeys([row], keyName);
    return drawn.map(({ ref, part, column }, index) => {
      const answer = answers[froms.indexOf(ref.from)];
      let content: ReactNode;
      if (key === undefined || answer === undefined) content = <NoValue />;
      else if (answer.isError)
        // Said once, in the part's first column.
        content =
          at === saysAt &&
          drawn.findIndex((each) => each.ref.from === ref.from) === index ? (
            <span role="status" data-live-silent>
              {answer.error instanceof ApiError
                ? answer.error.message
                : `${part.label} isn't answering`}{" "}
              <button
                type="button"
                className="mb-button"
                onClick={(event) => {
                  event.stopPropagation();
                  void answer.refetch();
                }}
              >
                Try again
              </button>
            </span>
          ) : (
            <NoValue />
          );
      else if (answer.data === undefined || !keys.includes(key))
        content = (
          <span data-live-loading>
            <span aria-hidden="true">…</span>
            <span className="sr-only">Loading</span>
          </span>
        );
      else {
        const value = answer.data.get(key)?.get(ref.column) ?? null;
        content = value === null ? <NoValue /> : liveText(value, column.type);
      }
      // One width before and after the answer, so nothing moves.
      return (
        <span
          key={`${ref.from}.${ref.column}`}
          className="inline-block w-32 whitespace-normal break-words align-top"
          data-live-cell
        >
          {content}
        </span>
      );
    });
  };

  const labelOfApp = (app: string) =>
    page?.live_left_out?.find((entry) => entry.app === app)?.label ??
    Object.values(page?.live_parts ?? {}).find((part) => part.app === app)
      ?.label;
  const labels = (from: readonly string[]) => [
    ...new Set(from.flatMap((each) => labelOfApp(appOf(each)) ?? [])),
  ];
  // The page answer holds no part this person may not have.
  const absent = refs
    .filter((ref) => partOf(ref.from) === undefined)
    .map((ref) => ref.from);
  const read = answers.filter(
    (answer) => answer.data !== undefined && !answer.isError,
  );
  const tagged = absent.filter((from) => page?.live_tagged?.includes(from));
  const lines = file
    ? labels(refs.map((ref) => ref.from)).map((label) =>
        line(label, `Live columns from ${label} are not in this file.`),
      )
    : [
        ...labels(absent.filter((from) => !tagged.includes(from))).map(
          (label) =>
            line(
              `permission ${label}`,
              `Columns from ${label} are left out: you lack its permission.`,
            ),
        ),
        ...labels(tagged).map((label) =>
          line(
            `tagged ${label}`,
            `Columns from ${label} are left out: what names these rows is tagged.`,
          ),
        ),
        ...(masked ? labels(found.map(({ ref }) => ref.from)) : []).map(
          (label) =>
            line(
              `masked ${label}`,
              `Columns from ${label} are left out: this table's rows are masked.`,
            ),
        ),
      ];
  const under =
    lines.length === 0 && read.length === 0 ? null : (
      <div className="space-y-1">
        {lines}
        {read.length > 0 && (
          <div className="flex items-center gap-2 text-meta text-ink-secondary print:hidden">
            <span className="tabular-nums" data-live-time>
              Live {time(Math.min(...read.map((each) => each.dataUpdatedAt)))}
            </span>
            <button
              type="button"
              className="mb-button"
              disabled={answers.some((answer) => answer.isFetching)}
              onClick={() => {
                for (const answer of answers) void answer.refetch();
              }}
            >
              Refresh
            </button>
          </div>
        )}
      </div>
    );

  return {
    head,
    cells,
    /** The live cells of a row no app was asked about, such as the Total. */
    blank: drawn.map((): ReactNode => ""),
    under,
  };
}
