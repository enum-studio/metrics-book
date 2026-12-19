import { createContext, useContext } from "react";
import { PageDefinition } from "./definition-context";
import {
  tableSplitKeys,
  tableSplitsOf,
  trendGrainKeys,
  withTableSplit,
  withTrendGrain,
  type TrendGrain,
} from "./filters";
import { PageReadContext, pageReadQuery } from "./page-read";

/**
 * What the reader chose on the page's own blocks, by `blockChoiceKeys`: the
 * step of a trend and the split of a table, and how they change one. `choose`
 * is left out where nothing is chosen: an exported file, a presentation and a
 * block in a person's space.
 *
 * `openRows` are the filters an exported file was asked with, which name the
 * rows that stand open. On a live page the address names them.
 */
export type BlockChoices = {
  chosen: Readonly<Record<string, string>>;
  openRows?: Readonly<Record<string, unknown>>;
  /**
   * Draws a block as chosen; undefined goes back to its author's. `clear` are
   * the address's other keys that a choice leaves behind.
   */
  choose?: (
    key: string,
    value: string | undefined,
    clear?: readonly string[],
  ) => void;
};
export const BlockChoicesContext = createContext<BlockChoices>({ chosen: {} });

type Place = { section: number; block: number } | undefined;

/** The key that holds a block's choice, its place on the page, and the choice. */
function useChoice(keysOf: typeof trendGrainKeys, place: Place) {
  const { chosen, choose } = useContext(BlockChoicesContext);
  const page = useContext(PageDefinition);
  const at =
    place === undefined
      ? undefined
      : `${String(place.section)}.${String(place.block)}`;
  const key =
    at === undefined || page === undefined
      ? undefined
      : keysOf(page.sections)[at];
  return {
    key,
    at: key === undefined || at === undefined ? undefined : { key, place: at },
    chosen,
    choose,
  };
}

/** A trend's inputs at the step chosen for it, and how to choose another. */
export function useTrendStep(
  inputs: Readonly<Record<string, unknown>>,
  place: Place,
) {
  const { key, at, chosen, choose } = useChoice(trendGrainKeys, place);
  return {
    at,
    inputs: key === undefined ? inputs : withTrendGrain(inputs, chosen[key]),
    choose:
      key === undefined || choose === undefined
        ? undefined
        : (step: TrendGrain | undefined) => {
            choose(key, step);
          },
  };
}

/** A table's inputs at the split chosen for it, and how to choose another. */
export function useTableSplit(
  inputs: Readonly<Record<string, unknown>>,
  place: Place,
) {
  const { key, at, chosen, choose } = useChoice(tableSplitKeys, place);
  const splits = tableSplitsOf(inputs);
  return {
    at,
    splits,
    inputs: key === undefined ? inputs : withTableSplit(inputs, chosen[key]),
    choose:
      key === undefined || choose === undefined
        ? undefined
        : (rows: string, clear: readonly string[]) => {
            // The split the table opens on stands in no address.
            choose(key, rows === splits[0]?.rows ? undefined : rows, clear);
          },
  };
}

/**
 * The read a block takes its data from: the page's own, or, once the reader
 * chose a step or a split that read does not hold, a read of this block alone
 * as chosen. `valueOf` is what the block shows when a read asks for a value.
 */
export function useChosenRead(
  at: { key: string; place: string } | undefined,
  value: string,
  valueOf: (asked: unknown) => string,
) {
  const page = useContext(PageReadContext);
  if (page === undefined || at === undefined) return { read: page, own: false };
  const [, , path, filters, parameter, viewer] = page.queryKey;
  const { key, place } = at;
  if (valueOf(filters[key]) === value) return { read: page, own: false };
  return {
    read: pageReadQuery(
      path,
      { ...filters, [key]: value },
      parameter,
      viewer,
      "interactive",
      [place],
    ),
    own: true,
  };
}
