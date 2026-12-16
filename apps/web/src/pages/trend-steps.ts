import { createContext, useContext } from "react";
import { trendGrainKey, withTrendGrain, type TrendGrain } from "./filters";
import { PageReadContext, pageReadQuery } from "./page-read";

/**
 * The steps the page's trends are drawn at, by `trendGrainKey`, and how the
 * reader changes one. `choose` is left out where nothing is chosen: an
 * exported file, a presentation and a block in a person's space.
 */
export type TrendSteps = {
  chosen: Readonly<Record<string, TrendGrain>>;
  /** Draws a trend at a step; undefined goes back to its author's. */
  choose?: (key: string, step: TrendGrain | undefined) => void;
};
export const TrendStepsContext = createContext<TrendSteps>({ chosen: {} });

type Place = { section: number; block: number } | undefined;

/** A trend's inputs at the step chosen for it, and how to choose another. */
export function useTrendStep(
  inputs: Readonly<Record<string, unknown>>,
  place: Place,
) {
  const { chosen, choose } = useContext(TrendStepsContext);
  const key =
    place === undefined ? undefined : trendGrainKey(place.section, place.block);
  return {
    key,
    inputs: key === undefined ? inputs : withTrendGrain(inputs, chosen[key]),
    choose:
      key === undefined || choose === undefined
        ? undefined
        : (step: TrendGrain | undefined) => {
            choose(key, step);
          },
  };
}

/**
 * The read a trend takes its data from: the page's own, or, once the reader
 * chose a step that read does not hold, a read of this block alone at that
 * step. `stepOf` is the step the trend takes when a read asks for a value.
 */
export function useStepRead(
  key: string | undefined,
  step: TrendGrain,
  stepOf: (asked: unknown) => TrendGrain,
) {
  const page = useContext(PageReadContext);
  if (page === undefined || key === undefined)
    return { read: page, own: false };
  const [, , path, filters, parameter, viewer] = page.queryKey;
  if (stepOf(filters[key]) === step) return { read: page, own: false };
  const [, section, block] = key.split(".");
  return {
    read: pageReadQuery(
      path,
      { ...filters, [key]: step },
      parameter,
      viewer,
      "interactive",
      [`${String(section)}.${String(block)}`],
    ),
    own: true,
  };
}
