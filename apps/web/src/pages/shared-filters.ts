import { openedHere } from "../api/opened-here";
import {
  openFilters,
  pageFilters,
  type FilterSearch,
  type ShellFilter,
} from "./filters";

/**
 * Filter values a person set on one page, offered to the next page that has
 * the same filter. Each tab holds its own, in its sessionStorage, so a choice
 * made in another tab never changes this one. The one made last, in any tab, is
 * kept in this browser's localStorage, and a new tab starts from it. Both are held
 * by filter name with the id of the person whose data the page shows: another
 * person's entry is never read. They never go to the server and grant nothing, since
 * every query is still decided per person by the api. An entry a document
 * another site opened wrote says so, and a document the person opened never
 * reads it: its values came from an address that site chose, and this
 * document's answers are compressed (apps/api/src/http/compression.ts).
 */
export const SHARED_FILTERS_KEY = "mb-shared-filters";
/**
 * Which clearing the shared filters stand after: new in localStorage each time
 * they are cleared, and in each tab's sessionStorage beside the copy it holds. A
 * tab's copy with another one, or where either is missing, is from before, and
 * counts as not there, so one sign-out clears every tab, a sleeping, restored or
 * duplicated one too.
 */
export const SHARED_CLEARED_KEY = "mb-shared-cleared";
/**
 * The last entity a person opened on each entity page, by that page's path,
 * kept under the same rules as the filter values.
 */
export const LAST_ENTITIES_KEY = "mb-last-entities";

export type SharedFilters = Readonly<Record<string, string | string[]>>;
type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** Reading `localStorage` itself throws where storage is blocked. */
function browserStore(): Store | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/** What this tab alone holds. */
function tabStore(): Store | undefined {
  try {
    return globalThis.sessionStorage;
  } catch {
    return undefined;
  }
}

/** This tab holds no choice, as opposed to not having looked yet (null). */
const NONE = "";

/** Where the choices are kept: a tab's own, and the last made in any. */
export type SharedStores = { tab: Store | undefined; last: Store | undefined };
const browserStores = (): SharedStores => ({
  tab: tabStore(),
  last: browserStore(),
});

const clearing = (store: Store | undefined) => {
  try {
    return store?.getItem(SHARED_CLEARED_KEY) ?? null;
  } catch {
    return null;
  }
};

/** What this tab holds as stored; null when it has not looked since the last clearing. */
const heldText = ({ tab, last }: SharedStores) => {
  const now = clearing(last);
  return now !== null && clearing(tab) === now
    ? (tab?.getItem(SHARED_FILTERS_KEY) ?? null)
    : null;
};

/** Puts a new clearing in place and returns it; none where it does not fit. */
function newClearing(last: Store | undefined): string | null {
  try {
    // Not `randomUUID`, which a site served without TLS does not have.
    const now = crypto.getRandomValues(new Uint32Array(4)).join("-");
    last?.setItem(SHARED_CLEARED_KEY, now);
    return last === undefined ? null : now;
  } catch {
    return null;
  }
}

/**
 * Says after which clearing the tab's copy was read. That is taken before the
 * copy is, so one that comes in between makes it old. With none the copy counts
 * for nothing.
 */
function markHeld(tab: Store | undefined, now: string | null) {
  if (now === null) tab?.removeItem(SHARED_CLEARED_KEY);
  else tab?.setItem(SHARED_CLEARED_KEY, now);
}

/** This tab's shared values as stored, or the ones it would start from; null for none. */
export function sharedText(stores: SharedStores = browserStores()) {
  try {
    const held = heldText(stores) ?? stores.last?.getItem(SHARED_FILTERS_KEY);
    return held === undefined || held === NONE ? null : held;
  } catch {
    return null;
  }
}

const isText = (value: unknown): value is string =>
  typeof value === "string" && value !== "";

/** The values as stored, keeping only what a filter can hold. */
function cleanValues(parsed: unknown): SharedFilters {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return {};
  // fromEntries defines own keys, so a stored "__proto__" stays a plain key.
  return Object.fromEntries(
    Object.entries(parsed as Record<string, unknown>).flatMap(
      ([name, value]): [string, string | string[]][] =>
        // An empty text is a dimension's default the person cleared.
        isText(value) || value === ""
          ? [[name, value]]
          : Array.isArray(value) && value.length > 0 && value.every(isText)
            ? [[name, [...value]]]
            : [],
    ),
  );
}

/**
 * The shared values of one person in this tab, or none when that person is not
 * known yet, the stored entry belongs to someone else or has the old flat format,
 * or storage is missing, refuses or holds something else. A new tab takes the
 * last made in any tab, once: from then on it has its own, even where that is
 * nothing, until the filters are cleared. What it holds for another person stays
 * until this one has a choice.
 */
export function readShared(
  person: string | undefined,
  stores: SharedStores = browserStores(),
): SharedFilters {
  if (person === undefined) return {};
  const { tab, last } = stores;
  const now = clearing(last) ?? newClearing(last);
  let unread = true;
  try {
    const held = heldText(stores);
    if (held === NONE) return {};
    const own = valuesOf(held, person);
    if (own !== undefined) return own;
    unread = held === null;
  } catch {
    // Storage blocked: the last made in any tab is read below, and not kept.
  }
  const values = readEntry(SHARED_FILTERS_KEY, person, last);
  const none = Object.keys(values).length === 0;
  // What the tab holds for another person stays theirs until this one has a choice.
  if (none && !unread) return values;
  try {
    // As it is stored, so a read recorded with the one text is found by the other.
    tab?.setItem(
      SHARED_FILTERS_KEY,
      none ? NONE : (last?.getItem(SHARED_FILTERS_KEY) ?? NONE),
    );
    markHeld(tab, now);
  } catch {
    // Full or blocked storage: the tab reads the last made again.
  }
  return values;
}

/** The values of a stored entry this person may take here; undefined for none. */
function valuesOf(
  stored: string | null | undefined,
  person: string,
): SharedFilters | undefined {
  if (stored === null || stored === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(stored);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return undefined;
    const entry = parsed as Record<string, unknown>;
    if (entry["person"] !== person) return undefined;
    if (entry["opened_elsewhere"] === true && openedHere()) return undefined;
    return cleanValues(entry["values"]);
  } catch {
    return undefined;
  }
}

function readEntry(
  key: string,
  person: string | undefined,
  storage: Store | undefined,
): SharedFilters {
  if (person === undefined) return {};
  try {
    return valuesOf(storage?.getItem(key), person) ?? {};
  } catch {
    return {};
  }
}

/**
 * Store one person's shared values, for this tab and as the last made, dropping
 * whatever entry was there. Nothing is stored before the person is known; without
 * storage nothing is shared and nothing fails.
 */
export function writeShared(
  next: SharedFilters,
  person: string | undefined,
  stores: SharedStores = browserStores(),
) {
  const { tab, last } = stores;
  const now = clearing(last) ?? newClearing(last);
  writeEntry(SHARED_FILTERS_KEY, next, person, last);
  // Taken out first: where the new one does not fit, one from before a clearing
  // must not stand to be marked as current.
  writeEntry(SHARED_FILTERS_KEY, {}, undefined, tab);
  writeEntry(SHARED_FILTERS_KEY, next, person, tab);
  try {
    if (person !== undefined && Object.keys(next).length === 0)
      tab?.setItem(SHARED_FILTERS_KEY, NONE);
    markHeld(tab, now);
  } catch {
    // Blocked storage: nothing was held.
  }
}

function writeEntry(
  key: string,
  next: SharedFilters,
  person: string | undefined,
  storage: Store | undefined,
) {
  try {
    if (person === undefined || Object.keys(next).length === 0)
      storage?.removeItem(key);
    else
      storage?.setItem(
        key,
        JSON.stringify({
          person,
          values: next,
          ...(openedHere() ? {} : { opened_elsewhere: true }),
        }),
      );
  } catch {
    // Full or blocked storage: the page keeps working, unshared.
  }
}

/**
 * Forget every shared value, in every tab, and every last entity. Sign-out and the
 * start and end of a view as another person call it, so the next person in this
 * browser starts clean. Another tab's copy is not ours to remove: it stops counting
 * here, and its next read writes over it.
 */
export function clearShared(stores: SharedStores = browserStores()) {
  for (const store of [stores.last, stores.tab])
    // The clearing goes out too: where a new one does not fit, no tab's copy
    // may stand beside the old.
    for (const key of [SHARED_FILTERS_KEY, SHARED_CLEARED_KEY])
      writeEntry(key, {}, undefined, store);
  newClearing(stores.last);
  writeEntry(LAST_ENTITIES_KEY, {}, undefined, stores.last);
}

/** The key of the entity this person last opened on an entity page, by the page's path. */
export function lastEntity(
  page: string,
  person: string | undefined,
  storage: Store | undefined = browserStore(),
): string | undefined {
  const key = readEntry(LAST_ENTITIES_KEY, person, storage)[page];
  return typeof key === "string" ? key : undefined;
}

export function rememberEntity(
  page: string,
  key: string,
  person: string | undefined,
  storage: Store | undefined = browserStore(),
) {
  const kept = readEntry(LAST_ENTITIES_KEY, person, storage);
  if (kept[page] !== key)
    writeEntry(LAST_ENTITIES_KEY, { ...kept, [page]: key }, person, storage);
}

const ANY_DAY = { today: "2026-01-01", weekStarts: "monday" };

/**
 * The value the shared state keeps for one filter: one the filter can take,
 * set explicitly and not its default. Anything else is not stored. A
 * dimension whose default was cleared is kept as "", as the address holds it.
 */
export function sharedValue(
  filter: ShellFilter,
  value: string | string[] | undefined,
): string | string[] | undefined {
  if (value === undefined) return undefined;
  const context = { ...ANY_DAY, shown: [filter.name] };
  const chosen = pageFilters([filter], { [filter.name]: value }, context);
  const otherwise = pageFilters([filter], {}, context);
  switch (filter.kind) {
    case "period":
      return chosen.period === otherwise.period ? undefined : chosen.period;
    case "compare":
      return chosen.compare === otherwise.compare ? undefined : chosen.compare;
    case "currency":
      return chosen.currency === null || chosen.currency === otherwise.currency
        ? undefined
        : chosen.currency;
    case "dimension": {
      const values = chosen.dimensions[filter.name] ?? [];
      const opens = otherwise.dimensions[filter.name] ?? [];
      return JSON.stringify(values) === JSON.stringify(opens)
        ? undefined
        : values.length > 0
          ? values
          : "";
    }
  }
}

/** Whether the page needs this filter and the address leaves it open. */
const unmet = (filter: ShellFilter, address: FilterSearch) =>
  openFilters([filter], address).length > 0;

/** The shared value this page takes: several are none where it needs one. */
const shared = (state: SharedFilters, filter: ShellFilter) => {
  if (!Object.hasOwn(state, filter.name)) return undefined;
  const value = sharedValue(filter, state[filter.name]);
  return value === undefined || unmet(filter, { [filter.name]: value })
    ? undefined
    : value;
};

/**
 * Arriving at a page: an address that already names one of the page's
 * filters wins as it is, but for a needed filter it leaves open, which the
 * shared state may fill: the page reads nothing without it. Several values of
 * a `pick: one` filter stay, for the reader to choose from. Otherwise the
 * address gains each of the page's filters the shared state holds. Undefined
 * when the address stays.
 */
export function arrivalSearch(
  address: FilterSearch,
  declared: readonly ShellFilter[],
  state: SharedFilters,
): FilterSearch | undefined {
  const named = declared.some((filter) => address[filter.name] !== undefined);
  const fill = declared.flatMap((filter) => {
    if (named && !unmet(filter, address)) return [];
    const given = [address[filter.name] ?? []].flat().filter(Boolean);
    if (filter.pick === "one" && given.length > 1) return [];
    const value = shared(state, filter);
    return value === undefined ? [] : [[filter.name, value] as const];
  });
  return fill.length === 0
    ? undefined
    : { ...address, ...Object.fromEntries(fill) };
}

/**
 * The shared state once the page's address is what the person sees: each of
 * the page's filters takes the address's value, or leaves when the address
 * has none. Filters the page does not have keep waiting, and so does a needed
 * one the address leaves open, which nobody has removed.
 */
export function withAddress(
  state: SharedFilters,
  declared: readonly ShellFilter[],
  address: FilterSearch,
): SharedFilters {
  const said = declared.filter((filter) => !unmet(filter, address));
  const names = new Set(said.map((filter) => filter.name));
  return Object.fromEntries([
    ...Object.entries(state).filter(([name]) => !names.has(name)),
    ...said.flatMap((filter) => {
      const value = sharedValue(filter, address[filter.name]);
      return value === undefined ? [] : [[filter.name, value] as const];
    }),
  ]);
}

/** The address without the page's own filters, but for those it needs: what Clear filters opens. */
export function clearedSearch(
  address: FilterSearch,
  declared: readonly ShellFilter[],
): FilterSearch {
  const names = new Set(
    declared
      .filter((filter) => filter.needed === undefined)
      .map((filter) => filter.name),
  );
  return Object.fromEntries(
    Object.entries(address).filter(([name]) => !names.has(name)),
  );
}

/** Whether any of the page's filters a reader may clear holds more than its default. */
export const filtersSet = (
  address: FilterSearch,
  declared: readonly ShellFilter[],
) =>
  declared.some(
    (filter) =>
      filter.needed === undefined &&
      sharedValue(filter, address[filter.name]) !== undefined,
  );

const ordered = (state: SharedFilters) =>
  JSON.stringify(
    Object.entries(state).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );

/** Whether two shared states hold the same values. */
export const sameShared = (a: SharedFilters, b: SharedFilters) =>
  ordered(a) === ordered(b);
