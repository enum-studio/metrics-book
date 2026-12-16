import { createContext, useContext } from "react";
import { PageDefinition } from "./definition-context";
import { trendGrainKeys, withTrendGrain, type TrendGrain } from "./filters";
import { PageReadContext, pageReadQuery } from "./page-read";

/**
 * The steps the page's trends are drawn at, by `trendGrainKeys`, and how the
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
  const page = useContext(PageDefinition);
  const at =
    place === undefined
      ? undefined
      : `${String(place.section)}.${String(place.block)}`;
  const key =
    at === undefined || page === undefined
      ? undefined
      : trendGrainKeys(page.sections)[at];
  return {
    at: key === undefined || at === undefined ? undefined : { key, place: at },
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
  at: { key: string; place: string } | undefined,
  step: TrendGrain,
  stepOf: (asked: unknown) => TrendGrain,
) {
  const page = useContext(PageReadContext);
  if (page === undefined || at === undefined) return { read: page, own: false };
  const [, , path, filters, parameter, viewer] = page.queryKey;
  const { key, place } = at;
  if (stepOf(filters[key]) === step) return { read: page, own: false };
  return {
    read: pageReadQuery(
      path,
      { ...filters, [key]: step },
      parameter,
      viewer,
      "interactive",
      [place],
    ),
    own: true,
  };
}
