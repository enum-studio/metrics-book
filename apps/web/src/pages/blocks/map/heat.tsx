import {
  mapHeatOf,
  partNames,
  type MapHeat,
} from "@metrics-book/charts/page-queries";
import { useQuery } from "@tanstack/react-query";
import { Flame } from "lucide-react";
import { useMemo } from "react";
import { heatRamp } from "../../../charts/map";
import { useShownTheme } from "../../../shell/theme";
import type { PageFilters } from "../../filters";
import { useBlockView } from "../../block-choices";
import { partSource, useBlockRead } from "../../page-read";
import type { PageViewer } from "../../viewer";
import { usePageMetricRead } from "../../viewer";
import type { Parameter } from "../types";
import { heatQuery, type MapAnswer } from "./data";
import "./heat.css";

const NO_HEAT: MapHeat = {
  points: "",
  latitude: "",
  longitude: "",
  metric: { dataset: "", metric: "" },
  dataset: "",
};

/** A map's heat layer as the block draws it: its answer, or why it draws none. */
export type HeatLayer = {
  /** The answer, once read, or the last one while the next is read; undefined when it failed. */
  answer: MapAnswer | undefined;
  /** Still being read: a map waits for it, so a print holds it. */
  pending: boolean;
  /** Why the heat is not drawn, in one sentence; empty when it is. */
  note: string;
  /** The reader turned the heat off. */
  shown: boolean;
  onShown: (shown: boolean) => void;
};

/**
 * A map block's heat layer: read from the page read's `map_heat` part beside
 * the points, under the page's filters and period. A refusal, such as a
 * masked latitude, draws no heat and says why; the points stand on their own.
 * Null when the block has none.
 */
export function useHeatLayer({
  inputs,
  filters,
  parameter,
  scope,
  anonymous,
}: {
  inputs: Readonly<Record<string, unknown>>;
  filters: PageFilters;
  parameter: Parameter;
  scope: PageViewer | null | undefined;
  anonymous: boolean;
}): HeatLayer | null {
  const heat = useMemo(() => mapHeatOf(inputs), [inputs]);
  const drawn = inputs.draw !== undefined;
  const descriptor = usePageMetricRead(scope, heat?.metric ?? NO_HEAT.metric);
  const read = useBlockRead();
  const [heatless, setHeatless] = useBlockView("map", "heatless");
  const query = heatQuery(
    heat ?? NO_HEAT,
    filters,
    parameter,
    descriptor ?? undefined,
    partSource(read ?? undefined, partNames.mapHeat),
    anonymous,
  );
  const on = heat !== null && !drawn && descriptor !== null && read !== null;
  // The page read keeps the heat it has while the next is read for the same
  // filters, as it keeps the points; new filters wait for their own heat.
  const answer = useQuery({ ...query, enabled: on });
  const { data, error, isPlaceholderData } = answer;
  // A masked place or weight draws no heat at all, rather than a wrong one.
  const drawable = useMemo(
    () => (data?.masked === true ? { ...data, points: [] } : data),
    [data],
  );
  if (heat === null || drawn) return null;
  return {
    answer: drawable,
    pending: error === null && (data === undefined || isPlaceholderData),
    note: heatNote(drawable, error, anonymous),
    shown: heatless !== "1",
    onShown: (shown) => {
      setHeatless(shown ? undefined : "1");
    },
  };
}

/** What the heat leaves out, in a sentence or two; empty when it draws all it read. */
export function heatNote(
  answer: MapAnswer | undefined,
  error: Error | null,
  anonymous: boolean,
): string {
  if (error !== null)
    return `The heat is not shown: ${error.message.replace(/\.?$/u, ".")}`;
  if (answer === undefined) return "";
  if (answer.masked === true)
    return `The heat is not shown: a place's latitude, longitude or ${answer.label} is masked for you.`;
  return [
    answer.missing > 0
      ? `${answer.missing.toLocaleString()} ${answer.missing === 1 ? "heat place has" : "heat places have"} no usable latitude or longitude.`
      : "",
    answer.capped
      ? `${anonymous ? "The public demo draws" : "The heat draws"} the ${answer.points.length.toLocaleString()} places with the highest ${answer.label}.`
      : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * Sets an element's ramp of heat colours; a `style` attribute would need the
 * CSP's leave.
 */
const ramped =
  (colours: readonly string[]) => (element: HTMLElement | null) => {
    element?.style.setProperty(
      "--heat-ramp",
      `linear-gradient(to right, ${colours.join(", ")})`,
    );
  };

/**
 * The heat's legend: its colours from the first warmth to the busiest, and
 * its metric's name. Pressed, it turns the heat off and on. A print says the
 * same without a button. `chip` stands it in a street map's bar.
 */
export function HeatSwitch({
  name,
  shown,
  onShown,
  still,
  chip = false,
}: {
  name: string;
  shown: boolean;
  onShown: (shown: boolean) => void;
  still: boolean;
  chip?: boolean;
}) {
  const dark = useShownTheme() === "dark";
  const colours = useMemo(() => heatRamp(dark), [dark]);
  const body = (
    <>
      <span
        className="map-heat-ramp"
        aria-hidden="true"
        ref={ramped(colours)}
      />
      <span className="map-heat-name">
        <span className="map-heat-kind">Heat:</span> {name}
      </span>
    </>
  );
  const className = chip ? "map-heat city-chip" : "map-heat";
  if (still)
    return (
      <p className={className} data-map-heat>
        {body}
      </p>
    );
  return (
    <button
      type="button"
      className={className}
      data-map-heat
      aria-pressed={shown}
      aria-label={`Heat: ${name}`}
      title={shown ? `Hide the heat of ${name}` : `Show the heat of ${name}`}
      onClick={() => {
        onShown(!shown);
      }}
    >
      <Flame size={15} aria-hidden="true" className="map-heat-icon" />
      {body}
    </button>
  );
}
