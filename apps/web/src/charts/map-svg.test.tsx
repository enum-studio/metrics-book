import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { echarts } from "./geo";
import MapChart, { type MapChartProps } from "./map";
import { fitBounds, type MapPoint } from "./map-layout";
import type { ChartTheme } from "./theme";

// The api serves the app under `default-src 'self'` with no `img-src data:`,
// so an <image> whose href is a data: URL shows as a broken image there.
// ECharts' SVG renderer writes one for anything it draws on a canvas, such as
// its own heatmap layer. This draws every view with real ECharts and the real
// basemap, on a canvas that answers as a browser's does, and reads the SVG.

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
      categorical: ["category-1-role", "category-2-role"],
      echarts: {},
    }) as unknown as ChartTheme,
);
vi.mock("./theme", () => ({ useChartTheme: () => theme }));

/**
 * A 2d context that takes every call, as a browser's does, so a layer drawn
 * on a canvas reaches the SVG as the data: image a browser would get.
 */
function canvasContext(): CanvasRenderingContext2D {
  const known: Record<string | symbol, unknown> = {
    measureText: (text: string) => ({ width: text.length * 7 }),
    getImageData: (_x: number, _y: number, width: number, height: number) => ({
      width,
      height,
      data: new Uint8ClampedArray(Math.max(0, width * height * 4)).fill(255),
    }),
  };
  return new Proxy(known, {
    get: (target, name) => (name in target ? target[name] : () => undefined),
    set: (target, name, value) => {
      target[name] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
}

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | undefined;
beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    canvasContext,
  );
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
    "data:image/png;base64,iVBORw0KGgo=",
  );
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(640);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(384);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
      disconnect = vi.fn();
    },
  );
  const style = document.documentElement.style;
  // Named colours: ECharts interpolates the ramp, so each step must parse.
  [
    "lavender",
    "lightsteelblue",
    "lightslategray",
    "slategray",
    "dimgray",
    "darkslategray",
    "black",
  ].forEach((colour, index) => {
    style.setProperty(`--mb-seq-${String(index + 1)}`, colour);
  });
});
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
  document.documentElement.removeAttribute("style");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// Stores around Copenhagen and Oslo, some close enough to cluster and to
// heap up in the heatmap.
const points: MapPoint[] = Array.from({ length: 40 }, (_, index) => ({
  key: `store-${String(index)}`,
  label: `Store ${String(index)}`,
  longitude: (index % 2 === 0 ? 12.5 : 10.7) + (index % 5) * 0.05,
  latitude: (index % 2 === 0 ? 55.7 : 59.9) + (index % 7) * 0.04,
  category: index % 3 === 0 ? "Outlet" : "Flagship",
  value: 10 + index * 7,
}));

const SHAPES: Pick<MapChartProps, "view" | "colour">[] = [
  { view: "points", colour: "value" },
  { view: "points", colour: "category" },
  { view: "clusters", colour: "value" },
  { view: "heatmap", colour: "value" },
];

it.each(SHAPES)(
  "draws the $view view, coloured by $colour, with no image the CSP would refuse",
  ({ view, colour }) => {
    const container = document.body.appendChild(document.createElement("div"));
    act(() => {
      root = createRoot(container);
      root.render(
        <MapChart
          points={points}
          view={view}
          colour={colour}
          sized
          scale={{ min: 10, max: 283 }}
          fit={fitBounds(points)}
          categories={["Flagship", "Outlet"]}
          label="Store visits"
          metric="Store visits"
          format={String}
        />,
      );
    });
    const element = container.querySelector<HTMLElement>("[role=img]");
    if (element === null) throw new Error("no map box");
    const chart = echarts.getInstanceByDom(element);
    if (chart === undefined) throw new Error("the map drew no chart");
    // Everything ECharts would paint over the next frames, painted now.
    act(() => {
      chart.getZr().flush();
    });
    const svg = element.querySelector("svg");
    if (svg === null) throw new Error("the map drew no SVG");
    // The basemap and the view's shapes were drawn, so the check read a map.
    expect(svg.querySelectorAll("path").length).toBeGreaterThan(100);
    expect(svg.querySelectorAll("image")).toHaveLength(0);
    expect(container.innerHTML).not.toMatch(/data:/iu);
  },
);

it("draws a point's label as text, never as markup, in its tooltip", () => {
  const hostile = "<img src=x onerror=alert(1)>";
  const named: MapPoint[] = [
    { ...(points[0] as MapPoint), label: hostile, category: hostile },
  ];
  const container = document.body.appendChild(document.createElement("div"));
  act(() => {
    root = createRoot(container);
    root.render(
      <MapChart
        points={named}
        view="points"
        colour="category"
        sized
        scale={{ min: 10, max: 283 }}
        fit={fitBounds(named)}
        categories={[hostile]}
        label={hostile}
        metric={hostile}
        format={String}
      />,
    );
  });
  const element = container.querySelector<HTMLElement>("[role=img]");
  if (element === null) throw new Error("no map box");
  const chart = echarts.getInstanceByDom(element);
  if (chart === undefined) throw new Error("the map drew no chart");
  act(() => {
    chart.dispatchAction({ type: "showTip", seriesIndex: 0, dataIndex: 0 });
    chart.getZr().flush();
  });
  expect(container.querySelector("img")).toBeNull();
  expect(document.body.querySelector("img")).toBeNull();
});
