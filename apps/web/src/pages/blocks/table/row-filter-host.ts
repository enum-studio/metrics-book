import { createContext } from "react";
import type { ShellFilter } from "../../filters";

/**
 * What a table needs to narrow its page by a row: the filters the page lists,
 * and the filter bar's own ways to set one and to take it off. The open page
 * provides it; the isolated preview renderer has no filter bar and provides
 * none, so a table there offers no button and its bundle carries no query of
 * the app shell.
 */
export type RowFilterHost = {
  filters: readonly ShellFilter[];
  set: (filter: ShellFilter, value: string[]) => unknown;
  remove: (filter: ShellFilter) => unknown;
};

export const RowFilterHostContext = createContext<RowFilterHost | undefined>(
  undefined,
);
