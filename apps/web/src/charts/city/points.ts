import type {
  ExpressionSpecification,
  FilterSpecification,
  GeoJSONSourceSpecification,
  LayerSpecification,
} from "maplibre-gl";
import { numeric, type MapPoint } from "../map-layout";
import { textFont } from "./basemap";
import { faded, mix, type CityColours, type CityRoles } from "./colours";
import { imageId, PILL_RISE, pillWidth } from "./images";
import { categoryIcon } from "./kinds";

export type CityView = "points" | "heatmap" | "clusters";

export const POINTS = "points";
/** Layers a pointer can land on, topmost first. */
export const POINT_LAYERS = ["point-pill", "point-dot"] as const;
export const CLUSTER_LAYER = "cluster";

/** The points as GeoJSON, the form the map reads. */
export type PointData = {
  type: "FeatureCollection";
  features: {
    type: "Feature";
    id: number;
    properties: Record<string, string | number>;
    geometry: { type: "Point"; coordinates: [number, number] };
  }[];
};

const NAME_SIZE = 12.5;

/** White or near-black, whichever reads better on the colour. */
export function inkOn(colour: string): string {
  const at = (from: number) => {
    const part = Number.parseInt(colour.slice(from, from + 2), 16) / 255;
    return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
  };
  const light = 0.2126 * at(1) + 0.7152 * at(3) + 0.0722 * at(5);
  return 1.05 / (light + 0.05) >= 3 ? "#ffffff" : "#16201f";
}

export type Looks = {
  roles: CityRoles;
  colours: CityColours;
  /** The colour of each category; a point without one takes the accent. */
  categories: ReadonlyMap<string, string>;
  text: (value: MapPoint["value"]) => string;
  /** The brand's font for the pills' numbers. */
  numberFont: string;
};

const colourOf = (point: MapPoint, looks: Looks) =>
  (point.category === null
    ? undefined
    : looks.categories.get(point.category)) ?? looks.roles.accent;

/** The points as the map reads them: the list's first comes first, so it gets its pill when two collide. */
export function pointFeatures(
  points: readonly MapPoint[],
  looks: Looks,
  lowest = false,
): PointData {
  const { roles } = looks;
  const value = ({ value: each }: MapPoint) =>
    numeric(each) ? (lowest ? -each : each) : -Infinity;
  const ranked = points
    .map((point, index) => ({ point, index }))
    .sort((left, right) => value(right.point) - value(left.point) || 0);
  const largest = Math.max(
    0,
    ...points.map(({ value: each }) => (numeric(each) ? each : 0)),
  );
  return {
    type: "FeatureCollection",
    features: ranked.map(({ point, index }, rank) => {
      const colour = colourOf(point, looks);
      const icon = categoryIcon(point.category);
      const ink = inkOn(colour);
      const text = point.value === null ? "" : looks.text(point.value);
      const edge = roles.dark
        ? mix(roles.raised, roles.ink, 0.14)
        : mix(roles.raised, "#000000", 0.08);
      return {
        type: "Feature",
        id: index,
        properties: {
          index,
          rank,
          name: point.label,
          colour,
          weight:
            numeric(point.value) && point.value > 0 && largest > 0
              ? Math.sqrt(point.value / largest)
              : 0,
          pill: imageId(
            "pill",
            icon,
            text,
            colour,
            ink,
            roles.raised,
            roles.ink,
            edge,
            looks.numberFont,
          ),
          hot: imageId(
            "pill",
            icon,
            text,
            ink,
            colour,
            colour,
            ink,
            colour,
            looks.numberFont,
          ),
          dot: imageId(
            "dot",
            colour,
            roles.dark ? mix(roles.page, "#000000", 0.3) : "#ffffff",
          ),
          pin: imageId(
            "pin",
            icon,
            colour,
            ink,
            roles.dark ? roles.page : "#ffffff",
          ),
          reach: Math.round(pillWidth(text, looks.numberFont) / 2),
        },
        geometry: {
          type: "Point",
          coordinates: [point.longitude, point.latitude],
        },
      };
    }),
  };
}

export const pointSource = (
  data: PointData,
  view: CityView,
): GeoJSONSourceSpecification => ({
  type: "geojson",
  data,
  ...(view === "clusters"
    ? { cluster: true, clusterRadius: 56, clusterMaxZoom: 15 }
    : {}),
});

/** A name beside its pill: where it starts follows the pill's own width. */
const nameAnchors = (): ExpressionSpecification => {
  const rise = -(PILL_RISE - 2.5) / NAME_SIZE;
  const at = (reach: number) => {
    const out = (reach + 5) / NAME_SIZE;
    return [
      "literal",
      ["left", [out, rise], "right", [-out, rise], "top", [0, 0.3]],
    ];
  };
  const steps = Array.from({ length: 22 }, (_, step) => 14 + step * 3);
  return [
    "step",
    ["get", "reach"],
    at(14),
    ...steps.flatMap((reach) => [reach, at(reach + 2)]),
  ] as unknown as ExpressionSpecification;
};

const PILL_LAYOUT = {
  "icon-anchor": "bottom" as const,
  // The image keeps the shadow's room under the tail, so the tail's tip is the place.
  "icon-offset": [0, 5] as [number, number],
  "symbol-sort-key": ["get", "rank"] as ExpressionSpecification,
};

/** The points and their numbers, over the streets; the open one has a pin of its own. */
export function pointLayers(
  view: CityView,
  looks: Looks,
  selected: number | null,
): LayerSpecification[] {
  const { roles, colours } = looks;
  if (view === "heatmap") {
    const ramp = roles.sequential;
    const at = (index: number) => ramp[index] ?? roles.accent;
    const steps = roles.dark ? [2, 3, 4, 5] : [3, 4, 5, 6];
    const [low, mid, high, top] = steps.map(at) as [
      string,
      string,
      string,
      string,
    ];
    return [
      {
        id: "heat",
        type: "heatmap",
        source: POINTS,
        paint: {
          "heatmap-weight": ["max", 0.06, ["get", "weight"]],
          "heatmap-radius": [
            "interpolate",
            ["exponential", 1.5],
            ["zoom"],
            8,
            18,
            11,
            36,
            13,
            64,
            16,
            130,
          ],
          "heatmap-intensity": [
            "interpolate",
            ["linear"],
            ["zoom"],
            8,
            0.4,
            11,
            0.6,
            14,
            1,
          ],
          "heatmap-opacity": 0.82,
          "heatmap-color": [
            "interpolate",
            ["linear"],
            ["heatmap-density"],
            0,
            faded(low, 0),
            0.12,
            faded(low, 0.55),
            0.4,
            mid,
            0.7,
            high,
            1,
            top,
          ],
        },
      },
    ];
  }
  const single: FilterSpecification = [
    "all",
    ["!", ["has", "point_count"]],
    ["!=", ["get", "index"], selected ?? -1],
  ];
  const clusterRadius: ExpressionSpecification = [
    "step",
    ["get", "point_count"],
    15,
    10,
    18,
    25,
    22,
    100,
    28,
  ];
  const name = {
    "text-field": [
      "step",
      ["zoom"],
      "",
      11.9,
      ["get", "name"],
    ] as ExpressionSpecification,
    "text-font": textFont(roles.font),
    "text-size": NAME_SIZE,
    "text-max-width": 9,
    "text-justify": "auto" as const,
    "text-variable-anchor-offset": nameAnchors() as never,
  };
  const ink = {
    "text-color": roles.ink,
    "text-halo-color": colours.halo,
    "text-halo-width": 1.7,
  };
  return [
    {
      // Holds each dot's room against the streets' own names, unseen.
      id: "point-room",
      type: "symbol",
      source: POINTS,
      filter: single,
      layout: {
        "icon-image": ["get", "dot"],
        "icon-size": 0.8,
        "icon-padding": 0,
        "icon-allow-overlap": true,
      },
      paint: { "icon-opacity": 0 },
    },
    {
      // Placed after the pills and without taking room of its own: a dot goes
      // where a pill has it covered, and never pushes another dot away.
      id: "point-dot",
      type: "symbol",
      source: POINTS,
      filter: single,
      layout: {
        "icon-image": ["get", "dot"],
        "icon-size": [
          "interpolate",
          ["linear"],
          ["zoom"],
          9,
          ["+", 0.45, ["*", 0.25, ["get", "weight"]]],
          14,
          ["+", 0.7, ["*", 0.4, ["get", "weight"]]],
        ],
        "icon-padding": 0,
        "icon-ignore-placement": true,
        "symbol-sort-key": ["get", "rank"],
      },
    },
    ...(view === "clusters"
      ? ([
          {
            id: "cluster-ring",
            type: "circle",
            source: POINTS,
            filter: ["has", "point_count"],
            paint: {
              "circle-color": roles.accent,
              "circle-opacity": 0.24,
              "circle-radius": ["+", clusterRadius, 5],
            },
          },
          {
            id: CLUSTER_LAYER,
            type: "circle",
            source: POINTS,
            filter: ["has", "point_count"],
            paint: {
              "circle-color": roles.accent,
              "circle-radius": clusterRadius,
            },
          },
          {
            id: "cluster-count",
            type: "symbol",
            source: POINTS,
            filter: ["has", "point_count"],
            layout: {
              "text-field": ["get", "point_count_abbreviated"],
              "text-font": textFont(roles.font, "Semibold"),
              "text-size": 13,
              "text-allow-overlap": true,
              "text-ignore-placement": false,
            },
            paint: { "text-color": roles.accentInk },
          },
        ] satisfies LayerSpecification[])
      : []),
    {
      id: "point-pill",
      type: "symbol",
      source: POINTS,
      filter: single,
      layout: {
        ...name,
        ...PILL_LAYOUT,
        "icon-image": ["get", "pill"],
        "icon-padding": 1,
        "text-optional": true,
      },
      paint: ink,
    },
  ];
}

/** The open point and the one under the pointer, over everything, whatever the view gathers them into. */
export const FOCUS = "focus";

export function focusData(
  features: PointData,
  open: number | null,
  hot: number | null,
): PointData {
  const at = (index: number | null, role: string) =>
    features.features
      .filter((feature) => index !== null && feature.id === index)
      .map((feature) => ({
        ...feature,
        properties: { ...feature.properties, role },
      }));
  return {
    type: "FeatureCollection",
    features: [...(hot === open ? [] : at(hot, "hot")), ...at(open, "open")],
  };
}

export const focusLayers = ({
  roles,
  colours,
}: Looks): LayerSpecification[] => {
  const ink = {
    "text-color": roles.ink,
    "text-halo-color": colours.halo,
    "text-halo-width": 2,
  };
  return [
    {
      id: "focus-hot",
      type: "symbol",
      source: FOCUS,
      filter: ["==", ["get", "role"], "hot"],
      layout: {
        ...PILL_LAYOUT,
        "icon-image": ["get", "hot"],
        "icon-allow-overlap": true,
        "text-field": ["get", "name"],
        "text-font": textFont(roles.font, "Semibold"),
        "text-size": NAME_SIZE,
        "text-max-width": 9,
        "text-justify": "auto",
        "text-variable-anchor-offset": nameAnchors() as never,
        "text-allow-overlap": true,
      },
      paint: ink,
    },
    {
      id: "focus-open",
      type: "symbol",
      source: FOCUS,
      filter: ["==", ["get", "role"], "open"],
      layout: {
        "icon-image": ["get", "pin"],
        "icon-anchor": "bottom",
        "icon-offset": [0, 5],
        "icon-allow-overlap": true,
        "text-field": ["get", "name"],
        "text-font": textFont(roles.font, "Semibold"),
        "text-size": 14,
        "text-max-width": 9,
        "text-justify": "auto",
        "text-variable-anchor-offset": [
          "left",
          [1.8, -2],
          "right",
          [-1.8, -2],
          "top",
          [0, 0.3],
        ],
        "text-allow-overlap": true,
      },
      paint: ink,
    },
  ];
};
