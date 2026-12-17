import { valueName, type ValueNames } from "@metrics-book/charts";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useContext } from "react";
import { shellQuery } from "./data";
import { PageDefinition } from "./definition-context";

/**
 * Writes a text or true/false dimension's stored value as a person reads it. For display
 * alone: links, filters, queries, CSV, sorting, colours and React keys keep the
 * stored value.
 */
export type NameOf = (value: string, field: string) => string;

const NONE: ValueNames = {};
const useNamer = (names: ValueNames): NameOf =>
  useCallback((value, field) => valueName(value, field, names), [names]);

/**
 * The names this reader gets for stored values on a page. The page carries its
 * own, since a print and a preview read no shell.
 */
export const usePageValueNames = (): ValueNames =>
  useContext(PageDefinition)?.value_names ?? NONE;
/** Names a value in a block of the open page. */
export const usePageNameOf = (): NameOf => useNamer(usePageValueNames());

/** The same names on every screen that is not a page's own content. */
export const useValueNames = (): ValueNames =>
  useQuery(shellQuery).data?.value_names ?? NONE;
/** Names a value outside a page's blocks: its filters, the catalog, the inbox. */
export const useNameOf = (): NameOf => useNamer(useValueNames());

/** Names a filter's values by the filter's own name, as an address and a saved view hold them. */
export function useFilterNameOf(): (value: string, filter: string) => string {
  const filters = useQuery(shellQuery).data?.filters;
  const nameOf = useNameOf();
  return useCallback(
    (value, filter) =>
      nameOf(
        value,
        filters?.find(({ name }) => name === filter)?.dimension ?? filter,
      ),
    [filters, nameOf],
  );
}
