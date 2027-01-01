import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocation, useMatch, useNavigate } from "@tanstack/react-router";
import { pagesSearch } from "../url-state";
import { brandQuery } from "../shell/brand";
import { meQuery } from "../shell/theme";
import { useViewing } from "../shell/viewing";
import { pageQuery, shellQuery, type Page, type Shell } from "./data";
import {
  filtersOf,
  openFilters,
  pageFilters,
  WEEK_DAYS,
  type FilterSearch,
  type PageFilters,
} from "./filters";
import {
  arrivalSearch,
  clearedSearch,
  filtersSet,
  readShared,
  sameShared,
  withAddress,
  writeShared,
} from "./shared-filters";

/** For a screen with no filter bar: a dimension in the address filters nothing. */
export const NO_FILTERS: readonly string[] = [];

/**
 * The open page's path as its route reads it and its answer is kept under.
 * The router's location keeps an entity key's colon, slash and percent sign
 * encoded, so the page would not be found by it.
 */
function pagePath(pathname: string): string {
  const path = pathname.replace(/^\/pages\//, "");
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** The page the reader is at, as this tab has read it; undefined on a screen that is no page. */
export function useOpenPage(): Page | undefined {
  const path = useLocation({
    select: (location) => pagePath(location.pathname),
  });
  return useQuery({ ...pageQuery(path), enabled: false }).data;
}

/**
 * The filter bar's values for the address the reader is at, once the shell and
 * the brand have arrived. A filter the open page's own list leaves out is not
 * read from the URL. The open page passes the search it applies, which on
 * arrival can hold shared values the address is about to gain.
 */
export function usePageFilters(
  applied?: FilterSearch,
  shownOverride?: readonly string[],
  /** Those of what is drawn, for a block that stands away from its page. */
  daysOverride?: Page["days"],
): PageFilters | undefined {
  const shell = useQuery(shellQuery);
  const brand = useQuery(brandQuery);
  const page = useOpenPage();
  const search = useLocation({ select: (location) => location.search });
  return useMemo(() => {
    if (shell.data === undefined || brand.data === undefined) return undefined;
    const weekStarts =
      WEEK_DAYS.find((day) => day === brand.data.weekStarts) ?? "monday";
    return pageFilters(
      shell.data.filters,
      applied ?? pagesSearch({ ...search }),
      {
        // Of the page's own answer, so the browser and the api's page read
        // end on the same day; elsewhere the shell's.
        ...(daysOverride ?? page?.days ?? shell.data.days),
        weekStarts,
        locale: brand.data.locale,
        shown: shownOverride ?? page?.filters,
      },
    );
  }, [
    shell.data,
    brand.data,
    search,
    applied,
    page?.days,
    page?.filters,
    shownOverride,
    daysOverride,
  ]);
}

/** Clears the open page's filters, or undefined where nothing may be cleared. */
export const ClearFilters = createContext<(() => void) | undefined>(undefined);
export const useClearFilters = () => useContext(ClearFilters);

/**
 * Whether a filter narrows the page's data, also where nothing may be cleared,
 * as in Present and in a file.
 */
export const Narrowed = createContext(false);

type Arrival = {
  path: string;
  /** Whose shared values the page reads and writes. */
  person: string;
  /** The page's own filters in the address when the person arrived. */
  from: string;
  /** The address the page is moving to, filled from the shared state. */
  fill: FilterSearch | undefined;
  /**
   * The person changed on an open page, so the address still holds the last
   * person's choices. Nothing is written until this person changes it.
   */
  carried: boolean;
};

/**
 * Whose data the page shows: the viewed person during a view as another
 * person, otherwise the signed-in one. Undefined until both are answered, and
 * once a view has ended.
 */
export function useSharedPerson(): string | undefined {
  const me = useQuery(meQuery).data;
  const viewing = useViewing().data;
  if (me === undefined) return undefined;
  if (me.kind === "anonymous") return me.id;
  if (viewing === undefined || viewing === "ended") return undefined;
  return viewing === null ? me.id : viewing.target.id;
}

/**
 * The open page's filters, kept in step with the values shared between pages.
 *
 * Arriving at a page is the first render with its path. An address that names
 * any of the page's filters wins and is written to the shared state. An
 * address with none gains the shared values, replacing the history entry.
 * After arrival, every change of the address on the same page (a control, a
 * removed value, Clear filters, the back button) is written to the shared
 * state for the page's own filters, and only those. A filter the page needs is
 * the exception: an address that leaves it open gains the shared value again.
 *
 * A change of person on an open page (a view as another person starts or
 * ends) is an arrival too, except that an address naming the page's filters is
 * the last person's and is not written under the new one until changed.
 *
 * `sharing` is false for an export or Present: their filters come only from
 * the address or the page's defaults, and the shared state is not touched.
 */
export function useSharedFilters({
  path,
  shell,
  page,
  sharing,
}: {
  path: string;
  shell: Shell | undefined;
  page: Page | undefined;
  sharing: boolean;
}): {
  search: FilterSearch;
  filtered: boolean;
  clear: () => void;
  /** The search will not change on its own: a shared value it gains on arrival is in it. */
  settled: boolean;
} {
  // The address as the page's own route match holds it, not the router's
  // location. The location moves to the next page before the match does, so
  // for a moment `path` would still be this page while the location's search
  // is already the next page's bare one, and writing it would clear this
  // page's shared values. The match's search and params move together.
  const raw = useMatch({ strict: false, select: (match) => match.search });
  const address = useMemo(() => pagesSearch({ ...raw }), [raw]);
  const navigate = useNavigate({ from: "/pages/$" });
  const person = useSharedPerson();
  const declared = useMemo(
    () =>
      shell === undefined || page === undefined
        ? undefined
        : filtersOf(shell, page),
    [shell, page],
  );
  const own = (search: FilterSearch) =>
    JSON.stringify(
      (declared ?? []).map((filter) => search[filter.name] ?? null),
    );
  const [arrival, setArrival] = useState<Arrival>();
  let current = arrival;
  // Nothing is shared before the person is known.
  if (sharing && declared !== undefined && person !== undefined) {
    if (current?.path !== path || current.person !== person) {
      current = {
        path,
        person,
        from: own(address),
        fill: arrivalSearch(address, declared, readShared(person)),
        carried: current?.path === path,
      };
      setArrival(current);
    } else if (
      (current.fill !== undefined || current.carried) &&
      own(address) !== current.from
    ) {
      // The filled address has landed, or the person moved first.
      current = { ...current, fill: undefined, carried: false };
      setArrival(current);
    }
    if (current.fill === undefined && !current.carried) {
      // A link to the page already open, or Back, leaves out what the page
      // needs: the value chosen last stays.
      const fill = arrivalSearch(
        address,
        openFilters(declared, address),
        readShared(person),
      );
      if (fill !== undefined) {
        current = { ...current, from: own(address), fill };
        setArrival(current);
      }
    }
  }
  const settled =
    sharing &&
    declared !== undefined &&
    person !== undefined &&
    current?.path === path &&
    current.person === person;
  const fill = settled ? current?.fill : undefined;
  const carried = settled && current?.carried === true;
  useEffect(() => {
    if (!settled) return;
    if (fill !== undefined) {
      // Merge into the latest address, so a navigation started meanwhile stays.
      void navigate({
        search: (previous: FilterSearch) => ({ ...previous, ...fill }),
        replace: true,
        resetScroll: false,
      });
      return;
    }
    if (carried) return;
    const before = readShared(person);
    const after = withAddress(before, declared, address);
    if (!sameShared(before, after)) writeShared(after, person);
  }, [settled, fill, carried, declared, address, navigate, person]);
  const search = fill ?? address;
  return {
    search,
    settled: !sharing || settled,
    filtered: declared !== undefined && filtersSet(search, declared),
    clear: () => {
      if (declared === undefined) return;
      void navigate({
        search: (previous: FilterSearch) =>
          clearedSearch(pagesSearch({ ...previous }), declared),
        resetScroll: false,
      });
    },
  };
}
