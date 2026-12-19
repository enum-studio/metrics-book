/**
 * Which chosen filters narrow another filter's list, and what a reader has
 * changed on the open page. A chosen filter narrows a list when its field is
 * an attribute of the listed field's rows, worked out from the dataset's own
 * joins (docs/specs/2026-12-18-filters-narrow-each-other.md). Every list reads
 * and judges its narrowing here.
 */
import { useSyncExternalStore } from "react";
import type { RouterHistory } from "@tanstack/react-router";
import { isDecimal } from "@metrics-book/charts";
import { ApiError } from "../api/client";
import type { ShellFilter } from "./filters";

/** A dimension filter with a value in effect. */
export type Chosen = {
  /** The filter's name in the shell. */
  name: string;
  field: string;
  values: readonly string[];
  /** The filters this one is `under`, nearest first: it never narrows them. */
  above?: readonly string[];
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
      !each.above?.includes(name) &&
      each.field !== dimension &&
      offers(dataset, each.field) &&
      parents.has(modelOf(each.field) ?? ""),
  );
}

/** The filters `name` is under, nearest first. `mb check` refuses a loop. */
function filtersAbove(declared: readonly ShellFilter[], name: string) {
  const under = (child: string) =>
    declared.find((each) => each.name === child)?.under;
  const found: string[] = [];
  for (
    let next = under(name);
    next !== undefined && next !== name && !found.includes(next);
    next = under(next)
  )
    found.push(next);
  return found;
}

/**
 * The dimension filters with a value, as a narrowed list reads them. `declared`
 * is every filter of the shell, since one is under another through filters the
 * page may not list.
 */
export const chosenFilters = (
  filters: readonly ShellFilter[],
  values: Readonly<Record<string, readonly string[]>>,
  declared: readonly ShellFilter[] = filters,
): Chosen[] =>
  filters.flatMap(({ kind, name, dimension }) => {
    const set = values[name] ?? [];
    if (kind !== "dimension" || dimension === undefined || set.length === 0)
      return [];
    const above = filtersAbove(declared, name);
    return [
      {
        name,
        field: dimension,
        values: set,
        ...(above.length > 0 && { above }),
      },
    ];
  });

export const asQueryFilters = (by: readonly Chosen[]) =>
  by.map(({ field, values }) => ({
    field,
    operator: "is",
    values: [...values],
  }));

/**
 * A filter the api will not take from this reader, on a field masked for them or
 * one they may not filter on, cannot narrow.
 */
const cannotNarrow = (error: unknown) =>
  error instanceof ApiError &&
  (error.kind.startsWith("masked_field_") ||
    (error.status === 403 && error.kind === "forbidden"));

/**
 * A list read narrowed by `by`, or whole where the api will not narrow it. The
 * names it answers with are those that did narrow it.
 */
export async function readNarrowed<Answer>(
  by: readonly Chosen[],
  list: (by: readonly Chosen[]) => Promise<Answer>,
): Promise<{ answer: Answer; by: string[] }> {
  try {
    return { answer: await list(by), by: by.map((each) => each.name) };
  } catch (error) {
    if (by.length === 0 || !cannotNarrow(error)) throw error;
    return { answer: await list([]), by: [] };
  }
}

/** A list of this many values may be cut, so a value it lacks proves nothing. */
export const MOST = 1000;

/** A warehouse cell as the text a filter holds; null where no filter can. */
export const cellText = (value: unknown): string | null =>
  ["string", "number", "boolean"].includes(typeof value) ? String(value) : null;

const NO_NAMES: readonly string[] = [];

/**
 * What a list's line says narrows it. It says so while the read is on its way
 * or has failed, so "Show all" is there then too.
 */
export const narrowedBy = (
  read: { data?: { by: readonly string[] } | undefined },
  asked: readonly Chosen[],
): readonly string[] => read.data?.by ?? asked.map((each) => each.name);

/** What a list's column type says of how its values compare with a filter's. */
export const columnKind = (
  columns: readonly { name: string; semantic_type?: string }[],
  name: string,
): { numeric?: true; dated?: true } => {
  const type = columns.find((column) => column.name === name)?.semantic_type;
  if (type === "number") return { numeric: true };
  // A list writes a time where a filter may hold the day alone.
  return type === "date" || type === "datetime" ? { dated: true } : {};
};

const significant = (text: string) =>
  text
    .replace(/[eE].*$/, "")
    .replace(/\D/g, "")
    .replace(/^0+|0+$/g, "").length;
const trimmed = (text: string) =>
  text.includes(".") ? text.replace(/\.?0+$/, "") : text;

/**
 * One number written two ways: the api writes all of a decimal's digits, "4.50",
 * where the filter holds "4.5". Exact, so two long ids are never one, which a
 * tolerance would make them.
 */
const sameDecimal = (left: string, right: string) =>
  isDecimal(left) &&
  isDecimal(right) &&
  (trimmed(left) === trimmed(right) ||
    // Up to 15 digits every decimal is its own floating point number.
    (significant(left) <= 15 &&
      significant(right) <= 15 &&
      Number(left) === Number(right)));

/** A listed value as the filter already holds it, so its row is the ticked one. */
export const asHeld = (
  listed: string,
  chosen: readonly string[],
  numeric: boolean | undefined,
) =>
  !numeric || chosen.includes(listed)
    ? listed
    : (chosen.find((each) => sameDecimal(each, listed)) ?? listed);

/**
 * The chosen values a narrowed list does not hold, and those of them it can
 * mark "no match": only a whole list proves a value has none.
 */
export function outsideOf(
  chosen: readonly string[],
  list:
    | {
        values: readonly string[];
        by: readonly string[];
        whole: boolean;
        numeric?: boolean;
      }
    | undefined,
) {
  const held = list?.values.map((each) => asHeld(each, chosen, list.numeric));
  const outside =
    held !== undefined && list !== undefined && list.by.length > 0
      ? chosen.filter((value) => !held.includes(value))
      : NO_NAMES;
  return { outside, marked: list?.whole ? outside : NO_NAMES };
}

/** A filter the reader set on the open page, and when among their changes. */
export type Change = { values: readonly string[]; order: number };

const NONE: ReadonlyMap<string, Change> = new Map();
let changes = NONE;
let order = 0;
let watched: { history: RouterHistory; stop: () => void } | undefined;
/** The page the noted changes are on, and the filter whose address is on its way. */
let at = { pathname: "", search: "", filters: [] as readonly string[] };
let pending: string | undefined;
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

function publish(next: ReadonlyMap<string, Change>) {
  if (next === changes) return;
  changes = next;
  for (const listener of listeners) listener();
}

/** The dimension filters whose value differs between two addresses. */
function differing(before: string, after: string, filters: readonly string[]) {
  const [was, is] = [new URLSearchParams(before), new URLSearchParams(after)];
  return filters.filter((name) => was.get(name) !== is.get(name));
}

/**
 * The noted changes last only while the reader stays on the page and moves its
 * filters by its controls. A link, a saved view, Reset, Back, Forward or
 * another page drops them all, so none of those ever checks a chosen value.
 */
function watch(history: RouterHistory) {
  if (watched?.history === history) return;
  watched?.stop();
  const stop = history.subscribe(({ location, action }) => {
    const moved = differing(at.search, location.search, at.filters);
    const own = moved.every((name) => name === pending);
    const stays =
      (action.type === "PUSH" || action.type === "REPLACE") &&
      location.pathname === at.pathname &&
      own;
    at = { ...at, pathname: location.pathname, search: location.search };
    pending = undefined;
    if (!stays) publish(NONE);
  });
  watched = { history, stop };
}

/**
 * Notes a change the reader made with a filter's control, just before its
 * address is written. `filters` are the names of the dimension filters.
 */
export function noteChange(
  history: RouterHistory,
  name: string,
  values: readonly string[],
  filters: readonly string[],
) {
  watch(history);
  const { pathname, search } = history.location;
  const before = pathname === at.pathname ? changes : NONE;
  at = { pathname, search, filters };
  pending = name;
  order++;
  publish(new Map(before).set(name, { values, order }));
}

/** Forgets every noted change. */
export function forgetChanges() {
  watched?.stop();
  watched = undefined;
  pending = undefined;
  publish(NONE);
}

/** What the reader changed on this page. */
export const useChanges = (): ReadonlyMap<string, Change> =>
  useSyncExternalStore(subscribe, () => changes);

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
