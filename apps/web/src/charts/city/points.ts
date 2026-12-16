import type {
  ExpressionSpecification,
  FilterSpecification,
  GeoJSONSourceSpecification,
  LayerSpecification,
} from "maplibre-gl";
import { numeric, pointId, type Bounds, type MapPoint } from "../map-layout";
import { textFont } from "./basemap";
import {
  BLACK,
  faded,
  mix,
  WHITE,
  type CityColours,
  type CityRoles,
} from "./colours";
import { imageId, PILL_RISE, pillWidth } from "./images";
import { categoryIcon } from "./kinds";

export type CityView = "points" | "heatmap" | "clusters";

export const POINTS = "points";
/** Layers a pointer can land on, topmost first. */
export const PILL_LAYER = "point-pill";
export const POINT_LAYERS = [PILL_LAYER, "point-dot"] as const;
export const CLUSTER_LAYER = "cluster";

/** The points as GeoJSON, the form the map reads. */
export type PointData = {
  type: "FeatureCollection";
  features: {
    type: "Feature";
    id: number;
    properties: Record<string, string | number | boolean>;
    geometry: { type: "Point"; coordinates: [number, number] };
  }[];
};

const NAME_SIZE = 12.5;

/** White or black, whichever reads better on the colour. */
export function inkOn(colour: string): string {
  const at = (from: number) => {
    const part = Number.parseInt(colour.slice(from, from + 2), 16) / 255;
    return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
  };
  const light = 0.2126 * at(1) + 0.7152 * at(3) + 0.0722 * at(5);
  return 1.05 / (light + 0.05) >= 3 ? WHITE : BLACK;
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

/** The points in the list's order: highest first, or lowest. */
const ranked = (points: readonly MapPoint[], lowest: boolean) => {
  const value = ({ value: each }: MapPoint) =>
    numeric(each) ? (lowest ? -each : each) : -Infinity;
  return [...points].sort((left, right) => value(right) - value(left) || 0);
};

/**
 * The most points that carry their number at once. Each number is an image of
 * its own, which the map holds for every tile it is on, drawn or not.
 */
export const MOST_PILLS = 300;

/** The least room a pill takes on the map, in px. */
const ROOM = { width: 44, height: 24 } as const;

/**
 * The points that may carry their number in a view: the first of each patch of
 * land a pill would cover, since a second one there has no room. Null when all
 * may, as there are few.
 */
export function pilledPoints(
  points: readonly MapPoint[],
  lowest: boolean,
  { west, south, east, north }: Bounds,
  size: { width: number; height: number },
): ReadonlySet<string> | null {
  if (points.length <= MOST_PILLS) return null;
  const across = (ROOM.width / Math.max(1, size.width)) * (east - west);
  const down = (ROOM.height / Math.max(1, size.height)) * (north - south);
  const taken = new Set<string>();
  const found = new Set<string>();
  for (const point of ranked(points, lowest)) {
    const { longitude, latitude } = point;
    if (
      longitude < west ||
      longitude > east ||
      latitude < south ||
      latitude > north
    )
      continue;
    const patch = `${String(Math.floor((longitude - west) / across))} ${String(Math.floor((latitude - south) / down))}`;
    if (taken.has(patch)) continue;
    taken.add(patch);
    found.add(pointId(point));
    if (found.size === MOST_PILLS) break;
  }
  return found;
}

/** The points as the map reads them: the list's first comes first, so it gets its pill when two collide. */
export function pointFeatures(
  points: readonly MapPoint[],
  looks: Looks,
  lowest = false,
  pilled: ReadonlySet<string> | null = null,
): PointData {
  const { roles } = looks;
  const largest = Math.max(
    0,
    ...points.map(({ value: each }) => (numeric(each) ? each : 0)),
  );
  return {
    type: "FeatureCollection",
    features: ranked(points, lowest).map((point, rank) => {
      const id = pointId(point);
      const colour = colourOf(point, looks);
      const icon = categoryIcon(point.category);
      const ink = inkOn(colour);
      const text = point.value === null ? "" : looks.text(point.value);
      const edge = roles.dark
        ? mix(roles.raised, roles.ink, 0.14)
        : mix(roles.raised, BLACK, 0.08);
      return {
        type: "Feature",
        id: rank,
        properties: {
          id,
          pilled: pilled === null || pilled.has(id),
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
            roles.dark ? mix(roles.page, BLACK, 0.3) : WHITE,
          ),
          pin: imageId(
            "pin",
            icon,
            colour,
            ink,
            roles.dark ? roles.page : WHITE,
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

/** Where a name can stand by its pill, in the order it is tried. */
export const SIDES = ["right", "left", "below"] as const;
export type Side = (typeof SIDES)[number];

const NAME_WIDTH = 9 * NAME_SIZE;
const NAME_RISE = PILL_RISE - 2.5;

/**
 * The land a name takes on one side of its place, in px from the place: left,
 * top, right, bottom. It starts clear of the pill's own image.
 */
export function nameBox(
  side: Side,
  reach: number,
  width: number,
): readonly [number, number, number, number] {
  const wide = Math.min(width, NAME_WIDTH);
  const near = reach + 10;
  const far = reach + 5 + wide;
  if (side === "below") return [-wide / 2, 10, wide / 2, 18];
  return side === "right"
    ? [near, -NAME_RISE - 6, far, -NAME_RISE + 6]
    : [-far, -NAME_RISE - 6, -near, -NAME_RISE + 6];
}

/** A name beside its pill: where it starts follows the pill's own width. */
const nameAnchors = (
  sides: readonly Side[] = SIDES,
): ExpressionSpecification => {
  const rise = -NAME_RISE / NAME_SIZE;
  const at = (reach: number) => {
    const out = (reach + 5) / NAME_SIZE;
    const anchors = {
      right: ["left", [out, rise]],
      left: ["right", [-out, rise]],
      below: ["top", [0, 0.3]],
    };
    return ["literal", sides.flatMap((side) => anchors[side])];
  };
  const steps = Array.from({ length: 22 }, (_, step) => 14 + step * 3);
  return [
    "step",
    ["get", "reach"],
    at(14),
    ...steps.flatMap((reach) => [reach, at(reach + 2)]),
  ] as unknown as ExpressionSpecification;
};

/** Unseen while the point is under the pointer, when its hot copy stands in. */
const UNLESS_HOT: ExpressionSpecification = [
  "case",
  ["boolean", ["feature-state", "hot"], false],
  0,
  1,
];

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
  selected: string | null,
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
    ["!=", ["get", "id"], selected ?? ""],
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
      paint: { "icon-opacity": UNLESS_HOT },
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
      id: PILL_LAYER,
      type: "symbol",
      source: POINTS,
      filter: [
        ...single,
        ["==", ["get", "pilled"], true],
      ] as unknown as FilterSpecification,
      layout: {
        ...name,
        ...PILL_LAYOUT,
        "icon-image": ["get", "pill"],
        "icon-padding": 1,
        "text-optional": true,
      },
      paint: { ...ink, "text-opacity": UNLESS_HOT },
    },
  ];
}

/** Every image of a number or a pin the map draws now; the others can go. */
export function imagesInUse(
  ...drawn: readonly PointData[]
): ReadonlySet<unknown> {
  return new Set(
    drawn.flatMap(({ features }) =>
      features.flatMap(({ properties: { pill, hot, pin, pilled, role } }) => [
        ...(pilled === true ? [pill] : []),
        ...(role === undefined ? [] : [hot, pin]),
      ]),
    ),
  );
}

/** The open point and the one under the pointer, over everything, whatever the view gathers them into. */
export const FOCUS = "focus";
export const HOT_LAYER = "focus-hot";

export function focusData(
  features: PointData,
  open: string | null,
  hot: string | null,
  /** Where the hot point's name stands. */
  side: Side = "right",
): PointData {
  const at = (id: string | null, role: string) =>
    features.features
      .filter((feature) => id !== null && feature.properties.id === id)
      .map((feature) => ({
        ...feature,
        properties: { ...feature.properties, role, side },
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
      // It stands on its own point and takes no room: were it to push the
      // point itself off the map, the pointer would lose what it is on.
      id: HOT_LAYER,
      type: "symbol",
      source: FOCUS,
      filter: ["==", ["get", "role"], "hot"],
      layout: {
        ...PILL_LAYOUT,
        "icon-image": ["get", "hot"],
        "icon-allow-overlap": true,
        "icon-ignore-placement": true,
        "text-field": ["get", "name"],
        "text-font": textFont(roles.font, "Semibold"),
        "text-size": NAME_SIZE,
        "text-max-width": 9,
        "text-justify": "auto",
        "text-variable-anchor-offset": [
          "match",
          ["get", "side"],
          "left",
          nameAnchors(["left"]),
          "below",
          nameAnchors(["below"]),
          nameAnchors(["right"]),
        ] as never,
        "text-allow-overlap": true,
        "text-ignore-placement": true,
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
