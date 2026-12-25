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
import {
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { RotateCw } from "lucide-react";
import { accountQueryReference } from "../../../api/account-reference";
import { api, ApiError, read } from "../../../api/client";
import { BlockIdContext, BlocksShownContext } from "../../page-read";
import { usePageDefinition } from "../records/data";
import { appAddress, askPart, LIVE_MS, withLimit } from "./live-ask";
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
import { liveLabels, liveLine, liveMissing } from "./live-file";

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
  // The token and the answers share the app's ten seconds (D17).
  return withLimit(signal, async (limited) => {
    const token = await tokenFor(part, person, limited);
    const rows = new Map<string, LiveRow>();
    for (const batch of liveBatches(keys)) {
      const answer = await askPart({
        url: part.url,
        origin: part.origin,
        token,
        contract: part.contract,
        keys: batch,
        signal: limited,
      });
      for (const [key, row] of liveAnswer(answer, batch, part.columns))
        rows.set(key, row);
    }
    return rows;
  });
}

const time = (at: number) =>
  new Date(at).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });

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

/** A grey bar where a value will stand. The app's line says it is loading. */
export const liveLoading = (wide = "w-10") => (
  <span
    data-live-loading
    aria-hidden="true"
    className={`inline-block h-2.5 rounded-full bg-border align-middle ${wide}`}
  />
);

/** What an app that answered has none of. */
export const liveNone = <span className="text-ink-muted">None</span>;

export type LiveState =
  | { kind: "loading" }
  /** Named and no more: a view that says why under its title. */
  | { kind: "off" }
  /** `at` is when it answered; a view's frame has none. */
  | { kind: "live"; at?: number; busy?: boolean }
  | { kind: "silent"; message: string; busy?: boolean };

/** What to say of a part that failed: our own refusals in their own words. */
export const silent = (error: unknown, label: string) => ({
  kind: "silent" as const,
  message:
    error instanceof ApiError ? error.message : `${label} isn't answering`,
});

/** An app's parts as one: any that failed, else any still asked, else the oldest answer. */
export function liveState(
  label: string,
  answers: readonly (UseQueryResult<LiveRows> | undefined)[],
  asked: boolean,
): LiveState {
  const held = answers.flatMap((answer) => answer ?? []);
  const failed = held.find((answer) => answer.isError);
  const busy = held.some((answer) => answer.isFetching);
  if (failed !== undefined) return { ...silent(failed.error, label), busy };
  if (asked && held.some((answer) => answer.data === undefined))
    return { kind: "loading" };
  const read = held.filter((answer) => answer.data !== undefined);
  // Nothing was asked, so there is nothing to call live.
  return read.length === 0
    ? { kind: "off" }
    : {
        kind: "live",
        at: Math.min(...read.map((answer) => answer.dataUpdatedAt)),
        busy,
      };
}

/** The lines of apps on the screen, each by the one that draws it. */
type Line = { app: string; said: string; down: boolean };
const lines = new Map<string, Line>();
const linesHeard = new Set<() => void>();
const hearLines = (heard: () => void) => {
  linesHeard.add(heard);
  return () => {
    linesHeard.delete(heard);
  };
};
const linesChanged = () => {
  for (const heard of linesHeard) heard();
};

/** One thing to hear for each app: that it failed, over that it answered. */
function saidOfApps() {
  const apps = new Map<string, Line>();
  for (const line of lines.values())
    if (line.said !== "" && (line.down || apps.get(line.app)?.down !== true))
      apps.set(line.app, line);
  return [...apps]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, line]) => line.said)
    .join(". ");
}

/**
 * Read aloud for the whole page. It stands before any app has answered, so a
 * screen reader hears what changes in it.
 */
export function LiveSaid() {
  const said = useSyncExternalStore(hearLines, saidOfApps);
  return (
    <p role="status" className="sr-only" data-live-said>
      {said}
    </p>
  );
}

/**
 * The line that says whose a live value is (D17): a dot, the app's name, when
 * it answered, and Refresh or Try again. It stands in a table's band, in a
 * tile and beside a view's title.
 */
export function LiveSource({
  app,
  label,
  state,
  again,
  spread = false,
}: {
  app: string;
  /** The app's. */
  label: string;
  state: LiveState;
  /** Asks the app again; none where there is nothing to press. */
  again?: () => void;
  /** The control stands at the far end. */
  spread?: boolean;
}) {
  const down = state.kind === "silent";
  const said = down
    ? state.message
    : state.kind === "live"
      ? `${label} live${state.at === undefined ? "" : ` ${time(state.at)}`}`
      : "";
  const id = useId();
  const onScreen = useContext(BlocksShownContext);
  useLayoutEffect(() => {
    if (!onScreen) return;
    lines.set(id, { app, said, down });
    linesChanged();
    return () => {
      lines.delete(id);
      linesChanged();
    };
  }, [onScreen, id, app, said, down]);
  // Once offered, the one button stays mounted, so the focus stays on it.
  const offers = down
    ? "again"
    : state.kind === "live" && state.at !== undefined
      ? "refresh"
      : undefined;
  const [offered, setOffered] = useState(offers);
  if (offers !== undefined && offers !== offered) setOffered(offers);
  const shown = offers ?? (state.kind === "loading" ? offered : undefined);
  const busy =
    state.kind === "loading" ||
    ((state.kind === "live" || state.kind === "silent") && state.busy === true);
  const retry = shown === "again";
  const control = spread ? "ms-auto" : retry ? "ms-1" : "ms-0.5";
  return (
    <span
      data-mb-live="source"
      data-state={state.kind}
      className={`flex min-h-6 flex-wrap items-center gap-x-1.5 text-start text-meta font-normal text-ink-muted ${spread ? "w-full" : ""}`}
    >
      {/* The dot stays with its words; the control may go under them. */}
      <span className="flex min-w-0 items-center gap-x-1.5">
        <span
          aria-hidden="true"
          className={`size-1.5 shrink-0 rounded-full ${state.kind === "live" ? "bg-accent" : "bg-ink-muted"}`}
        />
        <span data-live-silent={down ? "" : undefined} className="min-w-0">
          <b className="font-medium text-ink-secondary">
            {down ? state.message : label}
          </b>
          {state.kind === "loading" && " loading"}
          {state.kind === "live" && " live"}
          {state.kind === "live" && state.at !== undefined && (
            <span className="tabular-nums" data-live-time>
              {` ${time(state.at)}`}
            </span>
          )}
        </span>
      </span>
      {again !== undefined && shown !== undefined && (
        <button
          type="button"
          className={
            retry
              ? `${control} min-h-6 font-semibold text-accent underline underline-offset-4 aria-disabled:opacity-50 pointer-coarse:min-h-11 print:hidden`
              : `${control} inline-grid size-6 place-items-center rounded-control text-ink-muted hover:text-ink aria-disabled:opacity-50 pointer-coarse:size-11 print:hidden`
          }
          aria-label={retry ? undefined : `Refresh ${label}`}
          title={retry ? undefined : "Refresh"}
          // aria-disabled, not disabled: the focus stays while it runs.
          aria-disabled={busy}
          onClick={(event) => {
            event.stopPropagation();
            if (!busy) again();
          }}
        >
          {retry ? "Try again" : <RotateCw size={14} aria-hidden="true" />}
        </button>
      )}
    </span>
  );
}

/** Views that hear an app is to be asked again. */
const hearing = new Set<(app: string) => void>();

/**
 * Asks for the app's live columns and figures on the page again, or only for
 * those that did not answer. A call that is running is left to finish.
 */
export function useRefresh() {
  const client = useQueryClient();
  const page: LivePage | undefined = usePageDefinition();
  return (app: string, failed = false) => {
    const urls = new Set<unknown>(
      Object.values(page?.live_parts ?? {}).flatMap((part) =>
        part.app === app ? [part.url] : [],
      ),
    );
    void client.refetchQueries(
      {
        type: "active",
        predicate: ({ queryKey, state }) =>
          queryKey[0] === "live" &&
          urls.has(queryKey[2]) &&
          (!failed || state.status === "error"),
      },
      { cancelRefetch: false },
    );
  };
}

/** Try again: the parts of the app on the page that did not answer, and its views. */
export function useTryAgain() {
  const refresh = useRefresh();
  return (app: string) => {
    refresh(app, true);
    for (const heard of hearing) heard(app);
  };
}

export function useAskedAgain(app: string, again: () => void) {
  const latest = useRef(again);
  useLayoutEffect(() => {
    latest.current = again;
  });
  useEffect(() => {
    const heard = (asked: string) => {
      if (asked === app) latest.current();
    };
    hearing.add(heard);
    return () => {
      hearing.delete(heard);
    };
  }, [app]);
}

/** The blocks that lost something, by what was lost, each by its place. */
const losses = new Map<string, Map<string, number>>();
const lossHeard = new Set<() => void>();
const byPlace = (left: string, right: string) =>
  left.localeCompare(right, "en", { numeric: true });

/**
 * Which of these losses this block is the one to say: the first of the page's
 * blocks on the screen that has it says it once for all.
 */
export function useFirstLost(losing: readonly string[]) {
  const place = useContext(BlockIdContext) ?? "";
  const onScreen = useContext(BlocksShownContext);
  const written = JSON.stringify(onScreen ? [...new Set(losing)] : []);
  useLayoutEffect(() => {
    const mine = JSON.parse(written) as string[];
    const told = () => {
      for (const heard of lossHeard) heard();
    };
    for (const loss of mine) {
      const places = losses.get(loss) ?? new Map<string, number>();
      places.set(place, (places.get(place) ?? 0) + 1);
      losses.set(loss, places);
    }
    told();
    return () => {
      for (const loss of mine) {
        const places = losses.get(loss);
        const held = places?.get(place) ?? 0;
        if (held > 1) places?.set(place, held - 1);
        else places?.delete(place);
        if (places?.size === 0) losses.delete(loss);
      }
      told();
    };
  }, [written, place]);
  const first = useSyncExternalStore(
    (heard) => {
      lossHeard.add(heard);
      return () => {
        lossHeard.delete(heard);
      };
    },
    () =>
      JSON.stringify(
        (JSON.parse(written) as string[]).filter(
          (loss) =>
            [...(losses.get(loss)?.keys() ?? [])].sort(byPlace)[0] === place,
        ),
      ),
  );
  return new Set(JSON.parse(first) as string[]);
}

/** What a person without access to an app is told, once on a page. */
export function NoAccess({ app, label }: { app: string; label: string }) {
  const some = useSyncExternalStore(hearLines, () =>
    [...lines.values()].some((line) => line.app === app),
  );
  return `${some ? "Some of what" : "What"} comes from ${label} is left out here: you don't have access to it.`;
}

type LiveNotes = {
  /** What is left out, each said by the first block that draws it. */
  lost: readonly { id: string; said: ReactNode }[];
  lines: readonly ReactNode[];
};

/** Registers a loss only where its line is drawn. */
function LiveUnder({
  lost,
  lines,
  className,
}: LiveNotes & { className: string }) {
  const first = useFirstLost(lost.map(({ id }) => id));
  const said = lost.filter(({ id }) => first.has(id));
  if (said.length === 0 && lines.length === 0) return null;
  return (
    <div className={className}>
      {said.map(({ id, said: line }) => liveLine(id, line))}
      {lines}
    </div>
  );
}

/** One line for each app whose columns are not here, and why. */
export function useLiveNotes({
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
}): LiveNotes {
  const labels = (froms: readonly string[]) => liveLabels(page, froms);
  if (file)
    return {
      lost: [],
      lines: liveMissing(page, refs).map((said) => liveLine(said, said)),
    };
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
  // By app, each once: two apps may go by one name.
  const lacked = new Map(
    absent
      .filter((from) => !tagged.includes(from) && !unchecked.includes(from))
      .flatMap((from) =>
        labels([from]).map((label) => [appOf(from), label] as const),
      ),
  );
  return {
    lost: [
      ...[...lacked].map(([app, label]) => ({
        id: `permission ${app}`,
        said: <NoAccess app={app} label={label} />,
      })),
      ...labels(tagged).map((label) => ({
        id: `tagged columns ${label}`,
        said: `Columns from ${label} are left out: what names these rows is tagged.`,
      })),
      ...labels(unchecked).map((label) => ({
        id: `unchecked columns ${label}`,
        said: `Columns from ${label} are left out: what names these rows could not be checked. Reload the page to try again.`,
      })),
    ],
    lines: (unasked === undefined ? [] : labels(unasked.froms)).map((label) =>
      liveLine(
        `unasked ${label}`,
        `Columns from ${label} are left out: ${unasked?.why ?? ""}.`,
      ),
    ),
  };
}

/** The lines under a block; null for none. */
export const liveUnder = (
  notes: LiveNotes,
  className = "space-y-1",
): ReactNode =>
  notes.lost.length + notes.lines.length === 0 ? null : (
    <LiveUnder {...notes} className={className} />
  );
