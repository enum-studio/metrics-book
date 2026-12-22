import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { shellQuery } from "../../data";
import { useRemoveFilter, useSetFilter } from "../../filter-bar";
import { filtersOf, type PageFilters } from "../../filters";
import { usePageDefinition } from "../records/data";
import "./row-filter.css";

/** What a press on a row's name does: narrow the page by it, or take that off. */
export type RowFilter = {
  /** The page's filter holds exactly this row's value. */
  pressed: boolean;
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
 * value (`useSetFilter`, `useRemoveFilter`), so a block of the page reads it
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
  const shell = useQuery(shellQuery).data;
  const page = usePageDefinition();
  const set = useSetFilter();
  const remove = useRemoveFilter();
  // Only a dimension filter the page lists: any other has no value to set.
  const definition =
    typeof name !== "string" || shell === undefined || page === undefined
      ? undefined
      : filtersOf(shell, page).find(
          (filter) => filter.name === name && filter.kind === "dimension",
        );
  return (value) => {
    if (definition === undefined || value === "") return undefined;
    const chosen = held.dimensions[definition.name] ?? [];
    const pressed = chosen.length === 1 && chosen[0] === value;
    return {
      pressed,
      press: () => {
        if (!pressed) void set(definition, [value]);
        // A filter the page needs has no cross on the bar: it can only change.
        else if (definition.needed === undefined) void remove(definition);
      },
    };
  };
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
