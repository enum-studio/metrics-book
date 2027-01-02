import { useContext, type ReactNode } from "react";
import type { PageFilters } from "../../filters";
import { RowFilterHostContext } from "./row-filter-host";
import "./row-filter.css";

/** What a press on a row's name does: narrow the page by it, or take that off. */
export type RowFilter = {
  /** The page's filter holds exactly this row's value. */
  pressed: boolean;
  /** The page needs the filter, so a press on the row that holds it does nothing. */
  stays: boolean;
  press: () => void;
};

/**
 * The value a row narrows the page by: its rows dimension's stored value, as
 * the filter's list holds it. A row without one, or one that is not a plain
 * value (a masked hash is no value of the field, a JSON value no choice), has
 * none.
 */
export function rowFilterValue(value: unknown): string {
  if (typeof value === "string") return value;
  return typeof value === "number" || typeof value === "boolean"
    ? String(value)
    : "";
}

/**
 * A table's `filter`: for a row's value, what pressing its name does, or
 * undefined where it does nothing. It writes the filter bar's own address
 * value (the page's `RowFilterHost`: the bar's `useSetFilter` and
 * `useRemoveFilter`), so a block of the page reads it
 * as it reads the bar's, Back undoes it, and the chip shows it.
 *
 * A press only narrows. It sets the filter to the value of a row the reader
 * already sees, and the page's read applies the reader's access to whatever
 * the filter says, as it does to a value typed in the address: it adds no
 * access.
 */
export function useRowFilter(
  name: unknown,
  held: PageFilters,
): (value: string) => RowFilter | undefined {
  const host = useContext(RowFilterHostContext);
  // Only a dimension filter the page lists: any other has no value to set.
  const definition =
    typeof name !== "string" || host === undefined
      ? undefined
      : host.filters.find(
          (filter) => filter.name === name && filter.kind === "dimension",
        );
  return (value) => {
    if (host === undefined || definition === undefined || value === "")
      return undefined;
    const chosen = held.dimensions[definition.name] ?? [];
    const pressed = chosen.length === 1 && chosen[0] === value;
    return {
      pressed,
      // A filter the page needs has no cross on the bar: it can only change.
      stays: pressed && definition.needed !== undefined,
      press: () => {
        if (!pressed) void host.set(definition, [value]);
        else if (definition.needed === undefined) void host.remove(definition);
      },
    };
  };
}

/**
 * The same for the page's filter on a dimension, which a row's menu sets
 * whether or not the table names that filter: the first the page lists on it.
 */
export function useDimensionFilter(dimension: unknown, held: PageFilters) {
  const host = useContext(RowFilterHostContext);
  return useRowFilter(
    host?.filters.find(
      (filter) => filter.kind === "dimension" && filter.dimension === dimension,
    )?.name,
    held,
  );
}

/** A row's name as a button that narrows the page, pressed while it does. */
export function RowFilterButton({
  filter,
  children,
}: {
  filter: RowFilter;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className="link row-filter"
      aria-pressed={filter.pressed}
      onClick={filter.press}
    >
      {children}
    </button>
  );
}
