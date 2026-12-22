import { formatValue } from "@metrics-book/charts";
import { numeric, type MapPoint } from "../../../charts/map-layout";
import { linkedPage } from "../../entity";
import type { MapAnswer } from "./data";

/** A point's value as text: the metric's format for a number, the text itself otherwise. */
export function valueText(
  value: MapPoint["value"],
  format: string | null,
  brand: Parameters<typeof formatValue>[2],
) {
  if (value === null) return "No value";
  return numeric(value) ? formatValue(value, format, brand) : value;
}

/** The entity page a point opens, when the map links its points; none for a masked key. */
export const pointPage = (link: unknown, point: MapPoint) =>
  typeof link === "string" && point.keyMasked !== true
    ? linkedPage(link, point.key)
    : null;

/** What the map leaves out, in one line; empty when it shows everything. */
export const mapNotes = (
  { missing, capped, points, label }: MapAnswer,
  { anonymous, undated }: { anonymous: boolean; undated: boolean },
) =>
  [
    missing > 0
      ? `${missing.toLocaleString()} ${missing === 1 ? "point has" : "points have"} no usable latitude or longitude and ${missing === 1 ? "is" : "are"} not on the map.`
      : "",
    capped
      ? `${anonymous ? "The public demo shows" : "The map shows"} the ${points.length.toLocaleString()} points with the highest ${label}.${anonymous ? " Narrow the period or a filter to see the rest." : ""}`
      : "",
    undated ? `${label} has no date, so the map shows no comparison.` : "",
  ]
    .filter(Boolean)
    .join(" ");
