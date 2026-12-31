import type { Page, Shell } from "./data";
import {
  dimensionDefault,
  readsFilter,
  type FilterSearch,
  type ShellFilter,
} from "@metrics-book/charts/page-filters";

export * from "@metrics-book/charts/page-filters";

/**
 * The always shown filters an address takes off the bar: named with no value,
 * as `country=`. They wait under "+ Filter"; an address without the name, as
 * the Default tab opens, shows them again.
 */
export const takenOff = (
  filters: readonly ShellFilter[],
  search: FilterSearch,
): string[] =>
  filters.flatMap(({ name, show }) =>
    show === "always" && search[name] === "" ? [name] : [],
  );

/**
 * The filters a read of the page names: the address's own ones. One taken off
 * the bar filters nothing and is left out, so hiding it reads nothing again;
 * one with a default stays, since its empty value clears the default. So is a
 * period or comparison no page reads, as an old or mistyped address may hold:
 * the screen opens on the default, where the api would refuse the name.
 */
export const readFilters = (
  filters: readonly ShellFilter[],
  search: FilterSearch,
): FilterSearch =>
  Object.fromEntries(
    filters.flatMap((filter) => {
      const value = search[filter.name];
      return value === undefined ||
        !readsFilter(filter, value) ||
        (value === "" && dimensionDefault(filter).length === 0)
        ? []
        : [[filter.name, value] as const];
    }),
  );

/** What a block drawn away from its page sends of these filters: those the page lists and reads. */
export const pageOwnFilters = (
  page: Pick<Page, "filters" | "filter_definitions"> | undefined,
  search: FilterSearch,
): FilterSearch =>
  Object.fromEntries(
    Object.entries(search).filter(([name, value]) => {
      if (page?.filters.includes(name) !== true) return false;
      const filter = page.filter_definitions?.find(
        (each) => each.name === name,
      );
      return filter === undefined || readsFilter(filter, value);
    }),
  );

/** The page's own filters in the shell's order, each with what the page says of it. */
export const filtersOf = (shell: Shell, page: Page): ShellFilter[] =>
  (page.filter_definitions ?? shell.filters).filter(({ name }) =>
    page.filters.includes(name),
  );
