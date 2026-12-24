/*
 * What everything that shows a live value shares (D17): a table's columns, a
 * drawing's and a tile. The page's own numbers never wait for an app, a part is
 * asked with a token for that part alone, and neither an app's answer nor a
 * token is kept past this tab's memory.
 */
import {
  useQueries,
  useQuery,
  useQueryClient,
  type UseQueryResult,
} from "@tanstack/react-query";
import { useEffect, type ReactNode } from "react";
import { accountQueryReference } from "../../../api/account-reference";
import { api, ApiError, read } from "../../../api/client";
import { usePageDefinition } from "../records/data";
import { appAddress, askPart, LIVE_MS } from "./live-ask";
import {
  appOf,
  liveAnswer,
  liveBatches,
  type LivePage,
  type LivePart,
  type LivePartColumn,
  type LiveRef,
  type LiveRow,
  type LiveRows,
} from "./live-data";

/** An answer is asked again after this long. */
const KEPT_MS = 60_000;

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

/** The page answer, with what it says of its live parts. */
export function useLivePage() {
  const page: (LivePage & { sections: unknown }) | undefined =
    usePageDefinition();
  const partOf = (from: string) =>
    page?.live_parts !== undefined && Object.hasOwn(page.live_parts, from)
      ? page.live_parts[from]
      : undefined;
  /** The entries this reader is given, each with its part and its column. */
  const given = (refs: readonly LiveRef[]) =>
    refs.flatMap((ref) => {
      const part = partOf(ref.from);
      const column =
        part !== undefined && Object.hasOwn(part.columns, ref.column)
          ? part.columns[ref.column]
          : undefined;
      return part === undefined || column === undefined
        ? []
        : [{ ref, part, column }];
    });
  return { page, partOf, given };
}

/** A live column's name, with its unit. */
export const liveName = (ref: LiveRef, column: LivePartColumn) =>
  (column.label ?? ref.column) +
  (column.unit === undefined ? "" : ` (${column.unit})`);

/** One query for each part asked, for a signed-in person alone. */
export function useLiveAnswers(
  asks: readonly { part: LivePart; keys: readonly string[] }[],
  /** Nothing of it is on the screen. */
  unseen = false,
): UseQueryResult<LiveRows>[] {
  const me = useQuery({ ...accountQueryReference, enabled: false });
  const person = me.data?.kind === "person" ? me.data.id : undefined;
  const answers = useQueries({
    queries: asks.map(({ part, keys }) => ({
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
  return answers;
}

export const liveLoading = (
  <span data-live-loading>
    <span aria-hidden="true">…</span>
    <span className="sr-only">Loading</span>
  </span>
);

/** What stands where a value would when a part failed: our own refusals in their own words. */
export function LiveSilent({
  error,
  label,
  retry,
}: {
  error: unknown;
  /** The app's. */
  label: string;
  retry: () => unknown;
}) {
  return (
    <span role="status" data-live-silent>
      {error instanceof ApiError ? error.message : `${label} isn't answering`}{" "}
      <button
        type="button"
        className="mb-button"
        onClick={(event) => {
          event.stopPropagation();
          void retry();
        }}
      >
        Try again
      </button>
    </span>
  );
}

/** What names an app to this reader, or nothing where the page names none. */
function labelsOf(page: LivePage | undefined, froms: readonly string[]) {
  const labelOfApp = (app: string) =>
    page?.live_left_out?.find((entry) => entry.app === app)?.label ??
    Object.values(page?.live_parts ?? {}).find((part) => part.app === app)
      ?.label;
  return [...new Set(froms.flatMap((each) => labelOfApp(appOf(each)) ?? []))];
}

/** What a printed page, a picture or a CSV says of the live columns it never holds. */
export const liveMissing = (
  page: LivePage | undefined,
  refs: readonly LiveRef[],
) =>
  labelsOf(
    page,
    refs.map((ref) => ref.from),
  ).map((label) => `Live columns from ${label} are not in this file.`);

/** One line for each app whose columns are not here, and why. */
export function liveNotes({
  page,
  refs,
  file,
  unasked,
}: {
  page: LivePage | undefined;
  refs: readonly LiveRef[];
  /** A printed page or a picture: it holds the governed part alone. */
  file: boolean;
  /** What is given but not asked about, and why. */
  unasked?: { froms: readonly string[]; why: string };
}): ReactNode[] {
  const labels = (froms: readonly string[]) => labelsOf(page, froms);
  if (file) return liveMissing(page, refs).map((said) => line(said, said));
  // The page answer holds no part this person may not have.
  const absent = refs
    .map((ref) => ref.from)
    .filter(
      (from) =>
        page?.live_parts === undefined || !Object.hasOwn(page.live_parts, from),
    );
  const tagged = absent.filter((from) => page?.live_tagged?.includes(from));
  const unchecked = absent.filter((from) =>
    page?.live_unchecked?.includes(from),
  );
  return [
    ...labels(
      absent.filter(
        (from) => !tagged.includes(from) && !unchecked.includes(from),
      ),
    ).map((label) =>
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
    ...labels(unchecked).map((label) =>
      line(
        `unchecked ${label}`,
        `Columns from ${label} are left out: what names these rows could not be checked. Reload the page to try again.`,
      ),
    ),
    ...(unasked === undefined ? [] : labels(unasked.froms)).map((label) =>
      line(
        `unasked ${label}`,
        `Columns from ${label} are left out: ${unasked?.why ?? ""}.`,
      ),
    ),
  ];
}

/** The lines and the "Live" time with Refresh, under a block; null for neither. */
export function liveUnder(
  lines: readonly ReactNode[],
  answers: readonly UseQueryResult<LiveRows>[],
): ReactNode {
  const read = answers.filter(
    (answer) => answer.data !== undefined && !answer.isError,
  );
  return lines.length === 0 && read.length === 0 ? null : (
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
}
