import { HeatmapChart, ScatterChart } from "echarts/charts";
import type { HeatmapSeriesOption, ScatterSeriesOption } from "echarts/charts";
import { GeoComponent, VisualMapComponent } from "echarts/components";
import type {
  GeoComponentOption,
  LegendComponentOption,
  TooltipComponentOption,
  VisualMapComponentOption,
} from "echarts/components";
import type { ComposeOption } from "echarts/core";
import { feature } from "topojson-client";
// Natural Earth's countries at 1:50m (public domain), as TopoJSON from the
// world-atlas package (ISC). It is bundled into this module's own chunk and
// served from the app's origin: the content policy lets no tile server in.
import world from "world-atlas/countries-50m.json";
import { echarts } from "./echarts";

/**
 * The map block's part of ECharts: a geo component over one registered
 * basemap, points, a heatmap and the visual map the heatmap colours by. Only
 * a map block loads this module, through `import()`, so neither the basemap
 * nor these chart types weigh on any other screen.
 */
echarts.use([GeoComponent, VisualMapComponent, ScatterChart, HeatmapChart]);

/** The registered basemap's name, which a geo component names in `map`. */
export const BASEMAP = "world";

type Topology = {
  type: "Topology";
  objects: { countries: unknown };
};

type Ring = [number, number][];
type Geometry =
  | { type: "Polygon"; coordinates: Ring[] }
  | { type: "MultiPolygon"; coordinates: Ring[][] };

/**
 * Clip a ring to the longitudes between `low` and `high` (Sutherland-Hodgman
 * against two vertical lines). The edge that joins the cut points lies on the
 * line itself, so a ring that spanned the line closes along it.
 */
function clip(ring: Ring, low: number, high: number): Ring {
  let points = ring.slice(0, -1);
  for (const [inside, edge] of [
    [(x: number) => x >= low, low],
    [(x: number) => x <= high, high],
  ] as const) {
    const next: Ring = [];
    points.forEach((current, index) => {
      const before = points[(index + points.length - 1) % points.length];
      if (before === undefined) return;
      if (inside(current[0]) !== inside(before[0])) {
        const along = (edge - before[0]) / (current[0] - before[0]);
        next.push([edge, before[1] + along * (current[1] - before[1])]);
      }
      if (inside(current[0])) next.push(current);
    });
    points = next;
  }
  const first = points[0];
  return first === undefined || points.length < 3 ? [] : [...points, first];
}

/**
 * The rings of one polygon cut at the antimeridian. The atlas is made for a
 * globe: Russia, Fiji and Antarctica run from -180 to 180, which drawn flat
 * would close each ring with a strip across the whole map. A ring is first
 * made continuous (a jump of more than 180 degrees wraps by 360), a ring that
 * encloses a pole is closed through that pole, and the ring is then clipped to
 * each 360 degree window it reaches and shifted back into -180..180.
 */
function cutRing(ring: Ring): Ring[] {
  const walked: Ring = [];
  let shift = 0;
  ring.forEach(([longitude, latitude], index) => {
    const before = ring[index - 1];
    if (before !== undefined) {
      const jump = longitude - before[0];
      if (jump > 180) shift -= 360;
      else if (jump < -180) shift += 360;
    }
    walked.push([longitude + shift, latitude]);
  });
  const first = walked[0];
  const last = walked[walked.length - 1];
  if (first === undefined || last === undefined) return [];
  if (Math.abs(last[0] - first[0]) > 180) {
    const mean = walked.reduce((sum, [, latitude]) => sum + latitude, 0);
    const pole = mean < 0 ? -90 : 90;
    walked.pop();
    // Along the pole in steps of 90 degrees, so no edge spans half the globe.
    const steps = Math.ceil(Math.abs(first[0] - last[0]) / 90);
    walked.push([last[0], pole]);
    for (let step = 1; step < steps; step += 1)
      walked.push([last[0] + ((first[0] - last[0]) * step) / steps, pole]);
    walked.push([first[0], pole], first);
  }
  const west = Math.min(...walked.map(([longitude]) => longitude));
  const east = Math.max(...walked.map(([longitude]) => longitude));
  const pieces: Ring[] = [];
  for (
    let window = Math.floor((west + 180) / 360);
    window <= Math.floor((east + 180) / 360);
    window += 1
  ) {
    const piece = clip(walked, window * 360 - 180, window * 360 + 180);
    if (piece.length > 0)
      pieces.push(
        piece.map(([longitude, latitude]) => [
          longitude - window * 360,
          latitude,
        ]),
      );
  }
  return pieces;
}

/**
 * Every polygon of a geometry with its rings cut at the antimeridian. A ring
 * that does not reach it comes back as it was.
 */
export function cutAtAntimeridian(geometry: Geometry): Geometry {
  const polygons =
    geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
  const cut: Ring[][] = [];
  for (const [outer, ...holes] of polygons) {
    if (outer === undefined) continue;
    const parts = cutRing(outer);
    const rest = holes.flatMap(cutRing);
    parts.forEach((part, index) =>
      cut.push(index === 0 ? [part, ...rest] : [part]),
    );
  }
  return { type: "MultiPolygon", coordinates: cut };
}

if (echarts.getMap(BASEMAP) == null) {
  const topology = world as Topology;
  const countries = feature(topology, topology.objects.countries) as {
    features: { geometry: Geometry }[];
  };
  echarts.registerMap(BASEMAP, {
    ...countries,
    features: countries.features.map((country) => ({
      ...country,
      geometry: cutAtAntimeridian(country.geometry),
    })),
  } as unknown as Parameters<typeof echarts.registerMap>[1]);
}

/** An option built only from what the map registers, with the shared tooltip and legend. */
export type GeoOption = ComposeOption<
  | GeoComponentOption
  | VisualMapComponentOption
  | ScatterSeriesOption
  | HeatmapSeriesOption
  | TooltipComponentOption
  | LegendComponentOption
>;

export { echarts };
