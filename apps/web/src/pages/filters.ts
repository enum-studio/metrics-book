import type { Page, Shell } from "./data";
import {
  dimensionDefault,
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
 * one with a default stays, since its empty value clears the default.
 */
export const readFilters = (
  filters: readonly ShellFilter[],
  search: FilterSearch,
): FilterSearch =>
  Object.fromEntries(
    filters.flatMap((filter) => {
      const value = search[filter.name];
      return value === undefined ||
        (value === "" && dimensionDefault(filter).length === 0)
        ? []
        : [[filter.name, value] as const];
    }),
  );

/** The page's own filters in the shell's order, each with what the page says of it. */
export const filtersOf = (shell: Shell, page: Page): ShellFilter[] =>
  (page.filter_definitions ?? shell.filters).filter(({ name }) =>
    page.filters.includes(name),
  );
