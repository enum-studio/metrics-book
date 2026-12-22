import { createContext } from "react";
import type { ShellFilter } from "../filters";

/**
 * The filters the shell defines, for the blocks that write another page's
 * address (a tile's link). The open page provides them; the isolated preview
 * renderer has no shell and provides none, so a block there offers no link and
 * its bundle carries no query of the app shell.
 */
export const ShellFiltersContext = createContext<
  readonly ShellFilter[] | undefined
>(undefined);
