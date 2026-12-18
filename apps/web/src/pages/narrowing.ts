/**
 * Which chosen filters narrow another filter's list, and what a reader has
 * changed on the open page. A chosen filter narrows a list when its field is
 * an attribute of the listed field's rows, worked out from the dataset's own
 * joins (docs/specs/2026-12-18-filters-narrow-each-other.md).
 */
import { useEffect, useSyncExternalStore } from "react";
import { useLocation } from "@tanstack/react-router";
import { ApiError } from "../api/client";
import type { ShellFilter } from "./filters";

/** A dimension filter with a value in effect. */
export type Chosen = {
  /** The filter's name in the shell. */
  name: string;
  field: string;
  values: readonly string[];
};

type Join = {
  from: { model: string };
  to: { model: string };
  active: boolean;
  cardinality: "many_to_one" | "one_to_one";
  direction: "two_way" | "one_way";
};

type Fields = {
  dimensions: readonly { name: string }[];
  models: readonly { name: string; fields: readonly { name: string }[] }[];
};

/** Whether a dataset has a dimension, named alone or as `model.field`. */
export const offers = ({ dimensions, models }: Fields, dimension: string) =>
  dimensions.some((each) => each.name === dimension) ||
  models.some((model) =>
    model.fields.some((field) => `${model.name}.${field.name}` === dimension),
  );

const modelOf = (field: string) =>
  field.includes(".") ? field.slice(0, field.indexOf(".")) : undefined;

/**
 * The models whose fields are attributes of a row of `model`: itself, and each
 * one reached by joining from the many side to the one side. A join from one
 * to one reads both ways only where it filters both ways.
 */
export function parentModels(relationships: readonly Join[], model: string) {
  const reached = new Set([model]);
  for (const each of reached)
    for (const { from, to, active, cardinality, direction } of relationships) {
      if (!active) continue;
      if (from.model === each) reached.add(to.model);
      else if (
        to.model === each &&
        cardinality === "one_to_one" &&
        direction === "two_way"
      )
        reached.add(from.model);
    }
  return reached;
}

/** The chosen filters that narrow `target`'s list in this dataset. */
export function narrowersOf(
  dataset: Fields & { relationships: readonly Join[] },
  target: ShellFilter,
  chosen: readonly Chosen[],
): Chosen[] {
  const { name, dimension, narrowed } = target;
  const model = dimension === undefined ? undefined : modelOf(dimension);
  if (narrowed === false || model === undefined) return [];
  const parents = parentModels(dataset.relationships, model);
  return chosen.filter(
    (each) =>
      each.name !== name &&
      each.field !== dimension &&
      offers(dataset, each.field) &&
      parents.has(modelOf(each.field) ?? ""),
  );
}

/** The dimension filters with a value, as a narrowed list reads them. */
export const chosenFilters = (
  filters: readonly ShellFilter[],
  values: Readonly<Record<string, readonly string[]>>,
): Chosen[] =>
  filters.flatMap(({ kind, name, dimension }) => {
    const set = values[name] ?? [];
    return kind === "dimension" && dimension !== undefined && set.length > 0
      ? [{ name, field: dimension, values: set }]
      : [];
  });

export const asQueryFilters = (by: readonly Chosen[]) =>
  by.map(({ field, values }) => ({
    field,
    operator: "is",
    values: [...values],
  }));

/** A field masked for the reader cannot narrow: the api refuses the filter on it. */
export const isMaskedRefusal = (error: unknown) =>
  error instanceof ApiError && error.kind.startsWith("masked_field_");

/** A filter the reader set on the open page, and when among their changes. */
export type Change = { values: readonly string[]; order: number };

const NONE: ReadonlyMap<string, Change> = new Map();
let changes = { path: "", order: 0, by: NONE };
const listeners = new Set<() => void>();

function publish(next: typeof changes) {
  changes = next;
  for (const listener of listeners) listener();
}

/**
 * Only a reader's own change is noted: a page load, a link, a saved view and
 * the back button are not, so none of them ever checks a chosen value.
 */
export function noteChange(
  path: string,
  name: string,
  values: readonly string[],
) {
  const order = changes.order + 1;
  const by = new Map(changes.path === path ? changes.by : NONE);
  publish({ path, order, by: by.set(name, { values, order }) });
}

/** Forgets every noted change. */
export function forgetChanges() {
  publish({ path: "", order: changes.order, by: NONE });
}

/** What the reader changed on this page; another page's changes are dropped. */
export function useChanges(): ReadonlyMap<string, Change> {
  const path = useLocation({ select: (location) => location.pathname });
  const by = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => (changes.path === path ? changes.by : NONE),
  );
  useEffect(() => {
    if (changes.path !== path)
      publish({ path, order: changes.order, by: NONE });
  }, [path]);
  return by;
}

/**
 * The filters whose latest change by the reader is newer than `filter`'s own
 * and is still the value in effect. Only these can have made its chosen value
 * stop fitting without the reader seeing it.
 */
export function changedSince(
  by: ReadonlyMap<string, Change>,
  filter: string,
  chosen: readonly Chosen[],
): Set<string> {
  const own = by.get(filter)?.order ?? 0;
  return new Set(
    chosen.flatMap(({ name, values }) => {
      const change = by.get(name);
      return name !== filter &&
        change !== undefined &&
        change.order > own &&
        JSON.stringify(change.values) === JSON.stringify(values)
        ? [name]
        : [];
    }),
  );
}

/** "Category", "Category and Brand", "Market, Category and Brand". */
export const namesText = (names: readonly string[]) =>
  names.length < 2
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`;
