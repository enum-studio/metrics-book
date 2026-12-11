import { SHARED_FILTERS_KEY } from "./shared-filters";

/**
 * A page's read can start from the HTML, before this app's script arrives
 * (`src/boot.ts`). Each read the open page sends is recorded here by its
 * address: the request's URL and body, and the shared filters this browser
 * held when it was sent. On a later load of the same address, with the same
 * shared filters and no kept answer, the boot script sends that body again at
 * once, and the page takes the response when it asks for the same read.
 */
export const EARLY_READS_KEY = "mb-early-reads";
/** Where the boot script leaves the read it started. */
export const EARLY_READ_GLOBAL = "__mbEarlyRead";
/** The addresses kept, the most recently read last. */
const MOST_ADDRESSES = 50;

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

/** Records the read the open page sent, so a later load of its address can start it early. */
export function recordEarlyRead(
  path: string,
  url: string,
  body: string,
  storage: Storage | undefined = localStore(),
  where: Pick<Location, "pathname" | "search"> = location,
) {
  // Recorded under the address the page is open at; the read of a page
  // another screen embeds is not that address's read.
  if (safeDecode(where.pathname) !== `/pages/${path}`) return;
  try {
    const address = where.pathname + where.search;
    const parsed: unknown = JSON.parse(
      storage?.getItem(EARLY_READS_KEY) ?? "{}",
    );
    const earlier: [string, unknown][] =
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? Object.entries(parsed as Record<string, unknown>).filter(
            ([key]) => key !== address,
          )
        : [];
    const records = Object.fromEntries(
      [
        ...earlier,
        [
          address,
          {
            url,
            shared: storage?.getItem(SHARED_FILTERS_KEY) ?? null,
            body,
            kept: keptMarker(path),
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
  try {
    storage?.removeItem(EARLY_READS_KEY);
  } catch {
    // Storage blocked: nothing was recorded.
  }
}

function safeDecode(pathname: string) {
  try {
    return decodeURI(pathname);
  } catch {
    return pathname;
  }
}
