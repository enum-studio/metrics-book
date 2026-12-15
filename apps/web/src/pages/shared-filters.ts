import { openedHere } from "../api/opened-here";
import {
  openFilters,
  pageFilters,
  type FilterSearch,
  type ShellFilter,
} from "./filters";

/**
 * Filter values a person set on one page, offered to the next page that has
 * the same filter. Held by filter name in this browser's localStorage only,
 * with the id of the person whose data the page shows: another person's
 * entry is never read. It never goes to the server and grants nothing, since
 * every query is still decided per person by the api. An entry a document
 * another site opened wrote says so, and a document the person opened never
 * reads it: its values came from an address that site chose, and this
 * document's answers are compressed (apps/api/src/http/compression.ts).
 */
export const SHARED_FILTERS_KEY = "mb-shared-filters";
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
 * The shared values of one person, or none when that person is not known yet,
 * the stored entry belongs to someone else or has the old flat format, or
 * storage is missing, refuses or holds something else.
 */
export const readShared = (
  person: string | undefined,
  storage: Store | undefined = browserStore(),
): SharedFilters => readEntry(SHARED_FILTERS_KEY, person, storage);

function readEntry(
  key: string,
  person: string | undefined,
  storage: Store | undefined,
): SharedFilters {
  if (person === undefined) return {};
  try {
    const stored = storage?.getItem(key);
    if (stored === null || stored === undefined) return {};
    const parsed: unknown = JSON.parse(stored);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return {};
    const entry = parsed as Record<string, unknown>;
    if (entry["person"] !== person) return {};
    if (entry["opened_elsewhere"] === true && openedHere()) return {};
    return cleanValues(entry["values"]);
  } catch {
    return {};
  }
}

/**
 * Store one person's shared values, dropping whatever entry was there. Nothing
 * is stored before the person is known; without storage nothing is shared and
 * nothing fails.
 */
export function writeShared(
  next: SharedFilters,
  person: string | undefined,
  storage: Store | undefined = browserStore(),
) {
  writeEntry(SHARED_FILTERS_KEY, next, person, storage);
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
 * Forget every shared value and last entity. Sign-out and the start and end of a view as
 * another person call it, so the next person in this browser starts clean.
 */
export function clearShared(storage: Store | undefined = browserStore()) {
  writeShared({}, undefined, storage);
  writeEntry(LAST_ENTITIES_KEY, {}, undefined, storage);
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
 * shared state may fill: the page reads nothing without it. Otherwise the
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
