import { defaultParseSearch } from "@tanstack/react-router";
import type { FilterSearch } from "./filters";
import { SHARED_FILTERS_KEY } from "./shared-filters";

/**
 * A page's read can start from the HTML, before this app's script arrives
 * (`src/boot.ts`). Each read the open page sends is recorded here by its
 * address, with its body and the shared filters this browser held when the
 * body was built. On a later load of the same address, with the same shared
 * filters and no kept answer, the boot script sends that body again at once,
 * to the read URL it builds from the address itself, and the page takes the
 * response only when it asks for the same read.
 *
 * A read is recorded only when every filter in its body is in its address, so
 * the body is the address's own and never carries a person's stored shared
 * values: whoever opens the address next, on this browser, could have sent it.
 */
export const EARLY_READS_KEY = "mb-early-reads";
/** Where the boot script leaves the read it started. */
export const EARLY_READ_GLOBAL = "__mbEarlyRead";
/** The addresses kept, the most recently read last. */
const MOST_ADDRESSES = 50;
/** A record older than this is not replayed; the boot script holds the same. */
export const EARLY_READ_FOR_MS = 7 * 24 * 60 * 60 * 1000;

/** The read URL of a page, as the api client and the boot script name it. */
export const pageReadUrl = (path: string) =>
  `/api/v1/pages/${encodeURIComponent(path)}/read`;

type Early = {
  url: string;
  body: string;
  response: Promise<Response>;
  controller: AbortController;
};

const isEarly = (value: unknown): value is Early =>
  typeof value === "object" &&
  value !== null &&
  typeof Reflect.get(value, "url") === "string" &&
  typeof Reflect.get(value, "body") === "string" &&
  Reflect.get(value, "response") instanceof Promise &&
  Reflect.get(value, "controller") instanceof AbortController;

/**
 * The read the HTML started, when it is exactly this request; any other is
 * cancelled. Either way it is gone after the first ask, so it is used once.
 */
export function takeEarlyRead(
  url: string,
  body: string,
): Pick<Early, "response" | "controller"> | undefined {
  const early: unknown = Reflect.get(globalThis, EARLY_READ_GLOBAL);
  if (early === undefined) return undefined;
  Reflect.deleteProperty(globalThis, EARLY_READ_GLOBAL);
  if (!isEarly(early)) return undefined;
  if (early.url === url && early.body === body) return early;
  early.controller.abort();
  return undefined;
}

/** How the tab's kept answers name a page's read. */
export const keptMarker = (path: string) =>
  JSON.stringify(["pages", "read", path]).slice(1, -1);

const localStore = (): Storage | undefined => {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
};

/** The shared filters as stored now, to be recorded with a body built now. */
export function sharedNow(storage: Storage | undefined = localStore()) {
  try {
    return storage?.getItem(SHARED_FILTERS_KEY) ?? null;
  } catch {
    return null;
  }
}

/** Set once the tab leaves its account: nothing is recorded after that. */
let forgotten = false;

/** Records the read the open page sent, so a later load of its address can start it early. */
export function recordEarlyRead(
  read: {
    path: string;
    body: string;
    filters: FilterSearch;
    /** The shared filters when the body was built (`sharedNow`). */
    shared: string | null;
  },
  storage: Storage | undefined = localStore(),
  where: Pick<Location, "pathname" | "search"> = location,
  now = Date.now(),
) {
  if (forgotten) return;
  // Recorded under the address the page is open at; the read of a page
  // another screen embeds is not that address's read.
  if (safeDecode(where.pathname) !== `/pages/${read.path}`) return;
  // A body with a value the address does not hold came from stored shared
  // filters, so it is not the address's own.
  const address: Record<string, unknown> = defaultParseSearch(where.search);
  if (
    Object.entries(read.filters).some(
      ([name, value]) =>
        JSON.stringify(address[name]) !== JSON.stringify(value),
    )
  )
    return;
  try {
    const key = where.pathname + where.search;
    const parsed: unknown = JSON.parse(
      storage?.getItem(EARLY_READS_KEY) ?? "{}",
    );
    const earlier: [string, unknown][] =
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? Object.entries(parsed as Record<string, unknown>).filter(
            ([each]) => each !== key,
          )
        : [];
    const records = Object.fromEntries(
      [
        ...earlier,
        [
          key,
          {
            body: read.body,
            shared: read.shared,
            kept: keptMarker(read.path),
            at: now,
          },
        ] as [string, unknown],
      ].slice(-MOST_ADDRESSES),
    );
    storage?.setItem(EARLY_READS_KEY, JSON.stringify(records));
  } catch {
    // Storage full or blocked: the next load reads as it always does.
  }
}

/** Forgets every recorded read, as the tab forgets its kept answers. */
export function forgetEarlyReads(storage: Storage | undefined = localStore()) {
  forgotten = true;
  try {
    storage?.removeItem(EARLY_READS_KEY);
  } catch {
    // Storage blocked: nothing was recorded.
  }
}

/**
 * Forgets the reads recorded for one page's addresses: the page is gone, and
 * the HTML must not start a read for it at the next visit.
 */
export function forgetEarlyReadsOf(
  path: string,
  storage: Storage | undefined = localStore(),
) {
  try {
    const parsed: unknown = JSON.parse(
      storage?.getItem(EARLY_READS_KEY) ?? "null",
    );
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return;
    const address = `/pages/${path}`;
    const kept = Object.entries(parsed as Record<string, unknown>);
    const left = kept.filter(([key]) => {
      const pathname = safeDecode(key.split("?")[0] ?? key);
      return pathname !== address;
    });
    if (left.length === kept.length) return;
    if (left.length === 0) storage?.removeItem(EARLY_READS_KEY);
    else
      storage?.setItem(
        EARLY_READS_KEY,
        JSON.stringify(Object.fromEntries(left)),
      );
  } catch {
    // Storage blocked: nothing was recorded.
  }
}

/** For tests: a tab that has not left its account. */
export function rememberEarlyReads() {
  forgotten = false;
}

function safeDecode(pathname: string) {
  try {
    return decodeURI(pathname);
  } catch {
    return pathname;
  }
}
