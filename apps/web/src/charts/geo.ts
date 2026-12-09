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

if (echarts.getMap(BASEMAP) == null) {
  const topology = world as Topology;
  echarts.registerMap(
    BASEMAP,
    feature(topology, topology.objects.countries) as Parameters<
      typeof echarts.registerMap
    >[1],
  );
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
