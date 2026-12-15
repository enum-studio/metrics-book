import type { Page, Shell } from "./data";
import type { ShellFilter } from "@metrics-book/charts/page-filters";

export * from "@metrics-book/charts/page-filters";

/** The page's own filters in the shell's order, each with what the page says of it. */
export const filtersOf = (shell: Shell, page: Page): ShellFilter[] =>
  (page.filter_definitions ?? shell.filters).filter(({ name }) =>
    page.filters.includes(name),
  );
