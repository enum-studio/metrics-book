import { createRoot } from "react-dom/client";
import type { MapPoint } from "../../../charts/map-layout";
import { City, type CityMetric } from "./city";
import "../../../styles.css";

/*
 * The street map with made-up places and no streets, drawn by MapLibre
 * itself. Only city-hover-browser.test.ts serves it.
 *
 * In a window 1280 px wide the map opens with "Harbour" in the middle of the
 * land beside the list, and one px is STEP degrees, so each place is named by
 * how far right and down of Harbour it stands.
 */
const MIDDLE = { longitude: -9.14, latitude: 38.72 };
const STEP = 0.0001;
const DOWN = STEP * Math.cos((MIDDLE.latitude * Math.PI) / 180);
/** The land between the list and the map's right edge: 1280 less 424 and 28. */
const ACROSS = 828;

const place = (
  label: string,
  [right, down]: [number, number],
  value: number,
  category = "gym",
): MapPoint => ({
  key: label.toLowerCase().replaceAll(" ", "-"),
  label,
  longitude: MIDDLE.longitude + right * STEP,
  latitude: MIDDLE.latitude - down * DOWN,
  category,
  value,
});
const POINTS = [
  place("Harbour", [0, 0], 5774),
  place("Station", [110, 0], 2646, "hotel"),
  // Under Harbour's number, so it is drawn as a dot.
  place("Old Mill", [14, 10], 12, "cafe"),
  place("Hill View", [-160, 90], 729, "hotel"),
  place("Gardens", [-146, 120], 502, "cafe"),
  // Fort stands where Lighthouse's name would go, so that name turns left.
  place("Fort", [310, -120], 400),
  place("Lighthouse", [230, -120], 109),
];
const bounds = {
  west: MIDDLE.longitude - (ACROSS / 2) * STEP,
  east: MIDDLE.longitude + (ACROSS / 2) * STEP,
  south: MIDDLE.latitude - 200 * DOWN,
  north: MIDDLE.latitude + 200 * DOWN,
};
const PLACES = [{ name: "Lisbon", bounds }];
const TILES = { version: "none", areas: [], names: [], credits: [] };
const CATEGORIES = new Map([
  ["gym", "var(--mb-cat-1)"],
  ["hotel", "var(--mb-cat-2)"],
  ["cafe", "var(--mb-cat-3)"],
]);
const METRICS: CityMetric[] = [
  {
    value: "visits",
    name: "Number of store visits",
    text: (value) => Number(value).toLocaleString("en"),
    values: undefined,
    capped: false,
    failed: false,
  },
];
const PHOTOS = new Map<string, string>();
const nothing = () => undefined;

const root = document.getElementById("root");
if (root === null) throw new Error("No root");
createRoot(root).render(
  <City
    tiles={TILES}
    places={PLACES}
    asked={undefined}
    opensEverywhere={false}
    onPlace={nothing}
    points={POINTS}
    capped={false}
    categories={CATEGORIES}
    metrics={METRICS}
    chosen="visits"
    drawn="visits"
    busy={false}
    onMetric={nothing}
    onFilters={nothing}
    changeOf={() => null}
    views={["points", "heatmap", "clusters"]}
    photos={PHOTOS}
    onListed={nothing}
    notes=""
    actions={null}
    page={null}
    still={false}
    onUnable={nothing}
  />,
);
