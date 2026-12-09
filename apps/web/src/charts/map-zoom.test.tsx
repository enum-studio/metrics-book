import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { echarts } from "./echarts";
import { GeoComponent } from "echarts/components";
import { ScatterChart } from "echarts/charts";
import { fitBounds, type MapPoint } from "./map-layout";
import type { ChartTheme } from "./theme";

// Real ECharts, with a one-square basemap in place of the world: the zoom a
// reader sets is ECharts' own state, so a stub could not show it kept.
vi.mock("./geo", () => {
  echarts.use([GeoComponent, ScatterChart]);
  echarts.registerMap("world", {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        properties: { name: "Square" },
        geometry: {
          type: "Polygon",
          coordinates: [
            [
              [0, 0],
              [30, 0],
              [30, 30],
              [0, 30],
              [0, 0],
            ],
          ],
        },
      },
    ],
  } as unknown as Parameters<typeof echarts.registerMap>[1]);
  return { BASEMAP: "world", echarts };
});
vi.mock("./theme", () => ({
  useChartTheme: () =>
    ({
      roles: {
        current: "#123456",
        previous: "#654321",
        surface: "#ffffff",
        "surface-raised": "#eeeeee",
        "chart-grid": "#cccccc",
      },
      categorical: ["#111111"],
      echarts: {},
    }) as unknown as ChartTheme,
}));

import MapChart from "./map";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const place = (key: string, longitude: number, latitude: number): MapPoint => ({
  key,
  label: key,
  longitude,
  latitude,
  category: null,
  value: 1,
});

it("keeps the reader's zoom and pan when clusters regroup", () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      disconnect = vi.fn();
    },
  );
  // a and b sit close enough to share a cluster until the reader zooms in.
  const points = [place("a", 5, 5), place("b", 5.5, 5.5), place("c", 25, 25)];
  const container = document.body.appendChild(document.createElement("div"));
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
  act(() => {
    root = createRoot(container);
    root.render(
      <MapChart
        points={points}
        view="clusters"
        colour="value"
        scale={{ min: 0, max: 1 }}
        fit={fitBounds(points)}
        categories={[""]}
        label="Visits"
        metric="Visits"
        format={String}
      />,
    );
  });
  const chart = echarts.getInstanceByDom(
    container.querySelector("[role=img]") as HTMLElement,
  );
  if (chart === undefined) throw new Error("the map drew no chart");
  const geo = () =>
    (chart.getOption().geo as { zoom?: number; center?: number[] }[])[0];
  const fitted = geo()?.zoom ?? 1;
  const clusters = () => JSON.stringify(chart.getOption().series);
  const grouped = clusters();
  act(() => {
    chart.dispatchAction({
      type: "geoRoam",
      componentType: "geo",
      geoIndex: 0,
      zoom: 4,
      originX: 300,
      originY: 200,
    });
  });
  const zoomed = geo()?.zoom ?? 0;
  expect(zoomed).toBeGreaterThan(fitted);
  // The georoam handler has regrouped the clusters, and the zoom stayed.
  expect(clusters()).not.toBe(grouped);
  expect(geo()?.zoom).toBeCloseTo(zoomed, 5);
});
