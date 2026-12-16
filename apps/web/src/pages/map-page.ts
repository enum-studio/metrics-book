import { mapPlaces } from "./blocks/map/place";
import { inputsOf } from "./blocks/types";
import type { Page } from "./data";

/**
 * Whether the page is a map: a dashboard whose only block is a street map, in
 * a section without a title. Such a map fills the window under a slim header.
 */
export function isMapPage({ kind, sections }: Page): boolean {
  const [section, ...others] = sections;
  const [block, ...more] = section?.blocks ?? [];
  return (
    kind === "dashboard" &&
    others.length === 0 &&
    more.length === 0 &&
    section?.title === undefined &&
    block !== undefined &&
    "map" in block &&
    inputsOf(block.map).draw === undefined &&
    mapPlaces(inputsOf(block.map)).length > 0
  );
}
