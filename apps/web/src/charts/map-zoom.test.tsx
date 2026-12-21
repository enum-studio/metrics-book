import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { echarts } from "./echarts";
import { GeoComponent } from "echarts/components";
import { ScatterChart } from "echarts/charts";
import type { MapChartProps, MapRoam } from "./map";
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
// One theme object, as the app's hook keeps it until the theme changes.
const theme = vi.hoisted(
  () =>
    ({
      roles: {
        current: "current-role",
        previous: "previous-role",
        surface: "surface-role",
        "surface-raised": "surface-raised-role",
        "chart-grid": "chart-grid-role",
        "chart-axis": "chart-axis-role",
        "chart-text": "chart-text-role",
      },
      categorical: ["category-1-role"],
      echarts: {},
    }) as unknown as ChartTheme,
);
vi.mock("./theme", () => ({ useChartTheme: () => theme }));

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
        sized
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

/** The ResizeObserver the map makes, so a test can say the box changed size. */
function observe() {
  const observed: (() => void)[] = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        observed.push(callback);
      }
      observe = vi.fn();
      disconnect = vi.fn();
    },
  );
  return () => {
    act(() => {
      for (const callback of observed) callback();
    });
  };
}

/** The map's box is `size.width` by `size.height` px. */
function sizeBox(size: { width: number; height: number }) {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(
    () => size.width,
  );
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(
    () => size.height,
  );
}

const points = [place("a", 5, 5), place("b", 5.5, 5.5), place("c", 25, 25)];
const props = {
  points,
  colour: "value",
  sized: true,
  scale: { min: 0, max: 1 },
  fit: fitBounds(points),
  categories: [""],
  label: "Visits",
  metric: "Visits",
  format: String,
} satisfies Omit<MapChartProps, "view">;

/** One or two maps that share one roam, as the block holds it. */
function Held({
  view,
  halves = 1,
  format = String,
}: {
  view: MapChartProps["view"];
  halves?: number;
  format?: MapChartProps["format"];
}) {
  const [roam, setRoam] = useState<MapRoam | null>(null);
  return (
    <>
      {Array.from({ length: halves }, (_, index) => (
        <MapChart
          key={index}
          {...props}
          format={format}
          view={view}
          roam={roam}
          onRoam={setRoam}
        />
      ))}
    </>
  );
}

const charts = () =>
  [...document.querySelectorAll<HTMLElement>("[role=img]")].map((element) => {
    const chart = echarts.getInstanceByDom(element);
    if (chart === undefined) throw new Error("the map drew no chart");
    return chart;
  });
const geoOf = (chart: ReturnType<typeof charts>[number]) =>
  (chart.getOption().geo as { zoom?: number; center?: number[] }[])[0];
const zoomIn = (chart: ReturnType<typeof charts>[number]) => {
  act(() => {
    chart.dispatchAction({
      type: "geoRoam",
      componentType: "geo",
      geoIndex: 0,
      zoom: 4,
      originX: 200,
      originY: 100,
    });
  });
};

it("shows a point's tooltip, though the countries under it have none", () => {
  observe();
  sizeBox({ width: 600, height: 400 });
  const format = vi.fn(String);
  const container = document.body.appendChild(document.createElement("div"));
  act(() => {
    root = createRoot(container);
    root.render(<Held view="points" format={format} />);
  });
  const [chart] = charts();
  if (chart === undefined) throw new Error("the map drew no chart");
  expect(format).not.toHaveBeenCalled();
  act(() => {
    chart.dispatchAction({ type: "showTip", seriesIndex: 0, dataIndex: 0 });
  });
  // The tooltip's formatter wrote the point's value.
  expect(format).toHaveBeenCalledWith(1);
});

it("keeps the reader's zoom when the view changes", () => {
  observe();
  sizeBox({ width: 600, height: 400 });
  const container = document.body.appendChild(document.createElement("div"));
  act(() => {
    root = createRoot(container);
    root.render(<Held view="clusters" />);
  });
  const [before] = charts();
  if (before === undefined) throw new Error("the map drew no chart");
  zoomIn(before);
  const zoomed = geoOf(before)?.zoom ?? 0;
  expect(zoomed).toBeGreaterThan(1);
  const center = before.convertFromPixel({ geoIndex: 0 }, [300, 200]);
  act(() => {
    root?.render(<Held view="points" />);
  });
  const [after] = charts();
  if (after === undefined) throw new Error("the map drew no chart");
  expect(geoOf(after)?.zoom).toBeCloseTo(zoomed, 5);
  const moved = after.convertFromPixel({ geoIndex: 0 }, [300, 200]);
  expect(moved[0]).toBeCloseTo(center[0] ?? 0, 5);
  expect(moved[1]).toBeCloseTo(center[1] ?? 0, 5);
});

it("zooms both halves of a split map together", () => {
  observe();
  sizeBox({ width: 600, height: 400 });
  const container = document.body.appendChild(document.createElement("div"));
  act(() => {
    root = createRoot(container);
    root.render(<Held view="points" halves={2} />);
  });
  const [left, right] = charts();
  if (left === undefined || right === undefined)
    throw new Error("the map drew no halves");
  zoomIn(left);
  expect(geoOf(right)?.zoom).toBeCloseTo(geoOf(left)?.zoom ?? 0, 5);
  const [x, y] = left.convertFromPixel({ geoIndex: 0 }, [100, 100]);
  const [otherX, otherY] = right.convertFromPixel({ geoIndex: 0 }, [100, 100]);
  expect(otherX).toBeCloseTo(x ?? 0, 6);
  expect(otherY).toBeCloseTo(y ?? 0, 6);
});

it("moves the other half on a wheel roam, which carries a zoom and no pan, out to the zoom limit", () => {
  observe();
  sizeBox({ width: 600, height: 400 });
  const container = document.body.appendChild(document.createElement("div"));
  act(() => {
    root = createRoot(container);
    root.render(<Held view="points" halves={2} />);
  });
  const [left, right] = charts();
  if (left === undefined || right === undefined)
    throw new Error("the map drew no halves");
  const same = () => {
    expect(geoOf(right)?.zoom).toBeCloseTo(geoOf(left)?.zoom ?? 0, 5);
    const [x, y] = left.convertFromPixel({ geoIndex: 0 }, [120, 90]);
    const [otherX, otherY] = right.convertFromPixel({ geoIndex: 0 }, [120, 90]);
    expect(otherX).toBeCloseTo(x ?? 0, 6);
    expect(otherY).toBeCloseTo(y ?? 0, 6);
  };
  const wheel = (on: typeof left, zoom: number) => {
    act(() => {
      // As ECharts' roam controller sends a wheel turn: a scale about the
      // pointer, no dx or dy.
      on.dispatchAction({
        type: "geoRoam",
        componentType: "geo",
        geoIndex: 0,
        zoom,
        originX: 450,
        originY: 120,
      });
    });
  };
  wheel(left, 0.5);
  expect(geoOf(left)?.zoom).toBeLessThan(1);
  same();
  // Past the limit the zoom stops, and the other half stops with it.
  wheel(left, 0.0001);
  same();
  // And the other half's wheel moves this one.
  wheel(right, 8);
  same();
});

/** The degrees at the box's four edges, as the map shows them now. */
function edges(chart: ReturnType<typeof charts>[number]) {
  const [west, north] = chart.convertFromPixel({ geoIndex: 0 }, [0, 0]);
  const [east, south] = chart.convertFromPixel({ geoIndex: 0 }, [
    chart.getWidth(),
    chart.getHeight(),
  ]);
  return {
    west: west ?? NaN,
    east: east ?? NaN,
    north: north ?? NaN,
    south: south ?? NaN,
  };
}

const roamBy = (
  chart: ReturnType<typeof charts>[number],
  motion: {
    dx?: number;
    dy?: number;
    zoom?: number;
    originX?: number;
    originY?: number;
  },
) => {
  act(() => {
    chart.dispatchAction({
      type: "geoRoam",
      componentType: "geo",
      geoIndex: 0,
      originX: 40,
      originY: 30,
      ...motion,
    });
  });
};

it("stops a pan with the view's edge at the world's edge, and the other half stops with it", () => {
  observe();
  sizeBox({ width: 600, height: 400 });
  const container = document.body.appendChild(document.createElement("div"));
  act(() => {
    root = createRoot(container);
    root.render(<Held view="points" halves={2} />);
  });
  const [left, right] = charts();
  if (left === undefined || right === undefined)
    throw new Error("the map drew no halves");
  const same = () => {
    const [one, other] = [edges(left), edges(right)];
    expect(other.west).toBeCloseTo(one.west, 6);
    expect(other.north).toBeCloseTo(one.north, 6);
    expect(geoOf(right)?.zoom).toBeCloseTo(geoOf(left)?.zoom ?? 0, 5);
  };
  const before = edges(left);
  // Content dragged right and down: the view runs west and north.
  roamBy(left, { dx: 1e6, dy: 1e6 });
  let now = edges(left);
  expect(now.west).toBeCloseTo(-180, 5);
  expect(now.north).toBeCloseTo(90, 5);
  expect(now.east - now.west).toBeCloseTo(before.east - before.west, 5);
  expect(now.north - now.south).toBeCloseTo(before.north - before.south, 5);
  same();
  roamBy(left, { dx: -1e6, dy: -1e6 });
  now = edges(left);
  expect(now.east).toBeCloseTo(180, 5);
  expect(now.south).toBeCloseTo(-90, 5);
  same();
});

it.each([
  [341, 318, false],
  [310, 382, false],
  [1200, 300, true],
])(
  "at the zoom floor in a %ix%i box the view is the whole world, however it was panned",
  (width, height, wide) => {
    observe();
    sizeBox({ width, height });
    const container = document.body.appendChild(document.createElement("div"));
    act(() => {
      root = createRoot(container);
      root.render(<Held view="points" halves={2} />);
    });
    const [chart, other] = charts();
    if (chart === undefined || other === undefined)
      throw new Error("the map drew no halves");
    // Off centre, then out to the floor about a corner.
    roamBy(chart, { dx: -80, dy: 50 });
    roamBy(chart, { zoom: 0.0001, originX: width - 5, originY: 7 });
    for (const each of [chart, other]) {
      const view = edges(each);
      if (wide) {
        // Latitude fills the height, so the view is wider than the world and
        // sits on its middle across, with no pole past the box. Up and down
        // it shows 170 degrees, so it has 10 degrees of play and may rest on
        // either pole.
        expect(view.west).toBeLessThan(-180);
        expect(view.east).toBeGreaterThan(180);
        expect(view.north).toBeLessThanOrEqual(90 + 1e-6);
        expect(view.south).toBeGreaterThanOrEqual(-90 - 1e-6);
      } else {
        expect(view.west).toBeCloseTo(-180, 4);
        expect(view.east).toBeCloseTo(180, 4);
      }
      expect(geoOf(each)?.center?.[0]).toBeCloseTo(0, 4);
      if (!wide) {
        expect((view.north + view.south) / 2).toBeCloseTo(0, 4);
        expect(geoOf(each)?.center?.[1]).toBeCloseTo(0, 4);
      }
    }
    // Dragging at the floor moves nothing.
    roamBy(chart, { dx: 90, dy: -90 });
    expect(geoOf(chart)?.center?.[0]).toBeCloseTo(0, 4);
    if (!wide) expect(geoOf(chart)?.center?.[1]).toBeCloseTo(0, 4);
  },
);

it("keeps the east edge inside the world when the box widens", () => {
  const resized = observe();
  const size = { width: 400, height: 400 };
  sizeBox(size);
  const container = document.body.appendChild(document.createElement("div"));
  act(() => {
    root = createRoot(container);
    root.render(<Held view="points" />);
  });
  const [chart] = charts();
  if (chart === undefined) throw new Error("the map drew no chart");
  zoomIn(chart);
  roamBy(chart, { dx: -1e6, dy: 0 });
  expect(edges(chart).east).toBeCloseTo(180, 5);
  size.width = 1400;
  resized();
  expect(edges(chart).east).toBeLessThanOrEqual(180 + 1e-6);
  expect(edges(chart).west).toBeGreaterThanOrEqual(-180 - 1e-6);
});

it("regroups and reports once per roam that the edge clamp moves", () => {
  observe();
  sizeBox({ width: 600, height: 400 });
  const onBounds = vi.fn();
  const onRoam = vi.fn();
  const container = document.body.appendChild(document.createElement("div"));
  act(() => {
    root = createRoot(container);
    root.render(
      <MapChart
        {...props}
        view="points"
        roam={null}
        onRoam={onRoam}
        onBounds={onBounds}
      />,
    );
  });
  const [chart] = charts();
  if (chart === undefined) throw new Error("the map drew no chart");
  roamBy(chart, { dx: -1e6, dy: 0 });
  onBounds.mockClear();
  onRoam.mockClear();
  // Already at the east edge, so this roam is moved back by the clamp.
  roamBy(chart, { dx: -500, dy: 0 });
  expect(onBounds).toHaveBeenCalledTimes(1);
  expect(onRoam).toHaveBeenCalledTimes(1);
});

it("fits a point at 88.5 north inside a view whose top stops at the pole", () => {
  observe();
  sizeBox({ width: 600, height: 400 });
  const polar = [place("pole", 10, 88.5)];
  const container = document.body.appendChild(document.createElement("div"));
  act(() => {
    root = createRoot(container);
    root.render(
      <MapChart
        {...props}
        points={polar}
        fit={fitBounds(polar)}
        view="points"
      />,
    );
  });
  const [chart] = charts();
  if (chart === undefined) throw new Error("the map drew no chart");
  const view = edges(chart);
  expect(view.north).toBeLessThanOrEqual(90 + 1e-6);
  expect(view.north).toBeGreaterThan(88.5);
  expect(view.south).toBeLessThan(88.5);
  expect(view.west).toBeLessThan(10);
  expect(view.east).toBeGreaterThan(10);
});

it("stops the view at the date line and the pole, not with the centre there", () => {
  observe();
  sizeBox({ width: 600, height: 400 });
  const container = document.body.appendChild(document.createElement("div"));
  act(() => {
    root = createRoot(container);
    root.render(<Held view="points" />);
  });
  const [chart] = charts();
  if (chart === undefined) throw new Error("the map drew no chart");
  roamBy(chart, { dx: -1e6, dy: 0 });
  // A centre of 180 would show out to 249 degrees; the edge stops at 180.
  expect(edges(chart).east).toBeCloseTo(180, 5);
  expect(Math.abs(geoOf(chart)?.center?.[0] ?? 0)).toBeLessThan(180);
  roamBy(chart, { dx: 0, dy: 1e6 });
  expect(edges(chart).north).toBeCloseTo(90, 5);
  expect(Math.abs(geoOf(chart)?.center?.[1] ?? 0)).toBeLessThan(90);
});

it("draws once its box has a size, and survives the box losing it", () => {
  const resized = observe();
  const size = { width: 0, height: 320 };
  sizeBox(size);
  const errors: unknown[] = [];
  const container = document.body.appendChild(document.createElement("div"));
  act(() => {
    root = createRoot(container);
    root.render(<Held view="clusters" />);
  });
  // Before its first layout the box has no width, so nothing is drawn yet.
  const element = container.querySelector<HTMLElement>("[role=img]");
  if (element === null) throw new Error("no map box");
  expect(echarts.getInstanceByDom(element)).toBeUndefined();
  try {
    resized();
  } catch (error) {
    errors.push(error);
  }
  size.width = 600;
  resized();
  const [chart] = charts();
  if (chart === undefined) throw new Error("the map drew no chart");
  zoomIn(chart);
  const zoomed = geoOf(chart)?.zoom ?? 0;
  // A reflow takes the width away and gives it back.
  size.width = 0;
  try {
    resized();
  } catch (error) {
    errors.push(error);
  }
  size.width = 500;
  resized();
  expect(errors).toEqual([]);
  expect(chart.getWidth()).toBe(500);
  expect(geoOf(chart)?.zoom).toBeCloseTo(zoomed, 5);
});

it("lays the heatmap out again on each zoom, its places' tooltips kept", () => {
  observe();
  sizeBox({ width: 600, height: 400 });
  const container = document.body.appendChild(document.createElement("div"));
  act(() => {
    root = createRoot(container);
    root.render(<Held view="heatmap" />);
  });
  const [chart] = charts();
  if (chart === undefined) throw new Error("the map drew no chart");
  const layers = () =>
    chart.getOption().series as {
      silent?: boolean;
      data: { value: number[] }[];
    }[];
  const [density, places] = layers();
  // The density is laid out on screen as soon as the map has a size.
  expect(density?.silent).toBe(true);
  expect(density?.data.length).toBeGreaterThan(0);
  expect(places?.data).toHaveLength(points.length);
  const before = JSON.stringify(density?.data);
  // Zoomed in about the point in the middle, so every point stays in view.
  const [middleX, middleY] = chart.convertToPixel({ geoIndex: 0 }, [15, 15]);
  act(() => {
    chart.dispatchAction({
      type: "geoRoam",
      componentType: "geo",
      geoIndex: 0,
      zoom: 1.5,
      originX: middleX,
      originY: middleY,
    });
  });
  const [zoomed, placesAfter] = layers();
  // The grid is laid out again in px, so zoomed in 1.5 times a cell spans
  // two thirds of the degrees it did.
  expect(JSON.stringify(zoomed?.data)).not.toBe(before);
  const cellDegrees = (data: { value: number[] }[] | undefined) => {
    const longitudes = [
      ...new Set(data?.map((datum) => (datum.value[0] ?? 0).toFixed(6))),
    ]
      .map(Number)
      .sort((left, right) => left - right);
    return Math.min(
      ...longitudes.slice(1).map((longitude, index) => {
        const previous = longitudes[index] ?? longitude;
        return longitude - previous;
      }),
    );
  };
  expect(cellDegrees(zoomed?.data)).toBeCloseTo(
    cellDegrees(density?.data) / 1.5,
    4,
  );
  expect(placesAfter?.data).toHaveLength(points.length);
});
