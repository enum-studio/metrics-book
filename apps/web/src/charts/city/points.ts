import type {
  ExpressionSpecification,
  FilterSpecification,
  GeoJSONSourceSpecification,
  LayerSpecification,
} from "maplibre-gl";
import {
  numeric,
  pointId,
  rampStep,
  type Bounds,
  type MapPoint,
  valueRange,
} from "../map-layout";
import { textFont } from "./basemap";

/** The room a map leaves free for land, in px from each side. */
type Room = { top: number; right: number; bottom: number; left: number };

/**
 * Whether a change of room keeps the land in view, smaller, rather than the
 * streets where they are: a list that rises from below on a phone covers most
 * of the map, and the list holds what is in view. A list that folds beside the
 * map, or a row of choices that wraps, leaves the streets as they are.
 */
export const keepsLand = (before: Room, after: Room) =>
  before.bottom !== after.bottom;
import {
  BLACK,
  faded,
  mix,
  WHITE,
  type CityColours,
  type CityRoles,
} from "./colours";
import { imageId, PILL_DISC, PILL_RISE, pillWidth } from "./images";
import { categoryIcon } from "./kinds";

export type CityView = "points" | "heatmap" | "clusters";

export const POINTS = "points";
/** The source of a heat layer drawn under the points, from places of its own. */
export const HEAT_POINTS = "heat-points";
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
  /** The values are amounts, so the larger one has the larger disc. */
  sized: boolean;
  /** The brand's font for the pills' numbers. */
  numberFont: string;
};

/**
 * A point's colour: its category's, or how high its value is on a map that
 * has no categories. The ramp's faintest steps are left out: they are the
 * colour of the land. A point without a value is grey, so it never looks like
 * the best or the worst.
 */
const colourOf = (
  point: MapPoint,
  looks: Looks,
  range: ReturnType<typeof valueRange>,
) => {
  const { categories, roles } = looks;
  const own =
    point.category === null ? undefined : categories.get(point.category);
  if (own !== undefined) return own;
  if (point.value === null) return mix(roles.raised, roles.inkMuted, 0.6);
  if (categories.size > 0) return roles.accent;
  const shades = roles.sequential.slice(2);
  const step =
    range === null ? null : rampStep(point.value, range, shades.length);
  return (step === null ? undefined : shades[step]) ?? roles.accent;
};

/** A disc without a value, and the least one with: small, and still in sight. */
const LEAST_DISC = 3;
/** One size for values that do not add up, such as an average. */
const EVEN_DISC = 7;

/**
 * How large a point's disc is in its pill, in px. A type fills it with its
 * pictogram. Without types an amount is read from the disc's area, so the
 * place that sells most is seen before any number is read.
 */
const discOf = (point: MapPoint, looks: Looks, largest: number) => {
  if (point.category !== null) return PILL_DISC;
  if (point.value === null) return LEAST_DISC;
  return looks.sized
    ? Math.max(LEAST_DISC, PILL_DISC * weightOf(point.value, largest))
    : EVEN_DISC;
};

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

const largestOf = (points: readonly MapPoint[]) =>
  Math.max(0, ...points.map(({ value }) => (numeric(value) ? value : 0)));

/** What a place adds to the heat, against the largest value on the map. */
const weightOf = (value: MapPoint["value"], largest: number) =>
  numeric(value) && value > 0 && largest > 0 ? Math.sqrt(value / largest) : 0;

/**
 * A heat layer's places as the map reads them: where each is and what it
 * weighs. A place without a positive value adds no heat at all, unlike a
 * point in the heatmap view, which always shows: the heat is its metric.
 */
export function heatFeatures(points: readonly MapPoint[]): PointData {
  const largest = largestOf(points);
  const weighed = points.filter(({ value }) => weightOf(value, largest) > 0);
  return {
    type: "FeatureCollection",
    features: weighed.map((point, rank) => ({
      type: "Feature",
      id: rank,
      properties: { weight: weightOf(point.value, largest) },
      geometry: {
        type: "Point",
        coordinates: [point.longitude, point.latitude],
      },
    })),
  };
}

/** The points as the map reads them: the list's first comes first, so it gets its pill when two collide. */
export function pointFeatures(
  points: readonly MapPoint[],
  looks: Looks,
  lowest = false,
  pilled: ReadonlySet<string> | null = null,
): PointData {
  const { roles } = looks;
  const largest = largestOf(points);
  const range = valueRange(points);
  return {
    type: "FeatureCollection",
    features: ranked(points, lowest).map((point, rank) => {
      const id = pointId(point);
      const colour = colourOf(point, looks, range);
      const icon = categoryIcon(point.category);
      const held = point.category === null ? "" : icon;
      const disc = discOf(point, looks, largest).toFixed(1);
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
          weight: weightOf(point.value, largest),
          pill: imageId(
            "pill",
            held,
            text,
            colour,
            ink,
            roles.raised,
            roles.ink,
            edge,
            looks.numberFont,
            disc,
          ),
          hot: imageId(
            "pill",
            held,
            text,
            ink,
            colour,
            colour,
            ink,
            colour,
            looks.numberFont,
            disc,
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

/** The least a point adds to the heat, so one without a value still shows. */
const LEAST_WEIGHT = 0.06;
const WARMTH: ExpressionSpecification = [
  "max",
  LEAST_WEIGHT,
  ["get", "weight"],
];

export const pointSource = (
  data: PointData,
  view: CityView,
): GeoJSONSourceSpecification => ({
  type: "geojson",
  data,
  ...(view === "clusters"
    ? { cluster: true, clusterRadius: 56, clusterMaxZoom: 15 }
    : {}),
  ...(view === "heatmap" ? HEAT_CLUSTERS : {}),
});

/**
 * MapLibre leaves out a point too faint to see, however many lie together, so
 * the heat draws those a few px apart as one with the warmth of all.
 */
const HEAT_CLUSTERS = {
  cluster: true,
  clusterRadius: 5,
  // Past the map's nearest zoom, 18.5.
  maxzoom: 19,
  clusterMaxZoom: 18,
  clusterProperties: { warmth: ["+", WARMTH] },
} satisfies Partial<GeoJSONSourceSpecification>;

/** The source of a heat layer under the points. */
export const heatSource = (data: PointData): GeoJSONSourceSpecification => ({
  type: "geojson",
  data,
  ...HEAT_CLUSTERS,
});

/**
 * A heatmap of a source's places, from the colours' first warmth to the
 * busiest. Under the points it is a little fainter, so the streets and the
 * points' own colours stay readable through it.
 */
export function heatLayer(
  id: string,
  source: string,
  colours: CityColours,
  strength: readonly (readonly [number, number])[],
  opacity = 0.82,
): LayerSpecification {
  const [edge, low, mid, high, top] = colours.heat;
  return {
    id,
    type: "heatmap",
    source,
    paint: {
      "heatmap-weight": ["case", ["has", "warmth"], ["get", "warmth"], WARMTH],
      "heatmap-radius": [
        "interpolate",
        ["exponential", HEAT_BASE],
        ["zoom"],
        ...HEAT_RADII.flat(),
      ],
      "heatmap-intensity": [
        "interpolate",
        ["linear"],
        ["zoom"],
        ...strength.flat(),
      ] as unknown as ExpressionSpecification,
      "heatmap-opacity": opacity,
      "heatmap-color": [
        "interpolate",
        ["linear"],
        ["heatmap-density"],
        0,
        faded(edge, 0),
        0.1,
        faded(edge, 0.6),
        0.3,
        low,
        0.55,
        mid,
        0.8,
        high,
        1,
        top,
      ],
    },
  };
}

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

/** How far a point's warmth reaches, in px, by zoom; the steps between grow by this base. */
const HEAT_BASE = 1.5;
const HEAT_RADII = [
  [8, 18],
  [11, 36],
  [13, 64],
  [16, 130],
] as const;
/** The zooms the strength is worked out at: the map's own, from far to near. */
const HEAT_ZOOMS = Array.from({ length: 18 }, (_, step) => step + 2);
/** The warmth a point of weight 1 has at its middle, as MapLibre draws it. */
const PEAK = 1 / Math.sqrt(2 * Math.PI);
/** Cells to a point's reach, and the most of them along one side of the world. */
const CELLS = 3;
const ROW = 2 ** 25;
/** The latitude a web map ends at; nearer a pole a place is endlessly far away. */
const MOST_LATITUDE = 85.0511;

/** HEAT_RADII at one zoom, as MapLibre reads them. */
function heatRadius(zoom: number): number {
  let [from, radius]: readonly [number, number] = HEAT_RADII[0];
  if (zoom <= from) return radius;
  for (const [to, wide] of HEAT_RADII.slice(1)) {
    if (zoom < to)
      return (
        radius +
        ((wide - radius) * (HEAT_BASE ** (zoom - from) - 1)) /
          (HEAT_BASE ** (to - from) - 1)
      );
    [from, radius] = [to, wide];
  }
  return radius;
}

type Warm = { x: number; y: number; weight: number };

/** The most warmth the points have together at one spot, when each reaches this far. */
function warmest(points: readonly Warm[], reach: number): number {
  // Points in one cell count as one, so every cell can be looked at.
  const size = reach / CELLS;
  const cells = new Map<number, Warm>();
  for (const { x, y, weight } of points) {
    const key = Math.floor(x / size) * ROW + Math.floor(y / size);
    const held = cells.get(key) ?? { x: 0, y: 0, weight: 0 };
    const sum = held.weight + weight;
    cells.set(key, {
      x: held.x + ((x - held.x) * weight) / sum,
      y: held.y + ((y - held.y) * weight) / sum,
      weight: sum,
    });
  }
  let most = 0;
  for (const [key, { x, y }] of cells) {
    let warmth = 0;
    for (let across = -CELLS; across <= CELLS; across += 1)
      for (let down = -CELLS; down <= CELLS; down += 1) {
        const near = cells.get(key + across * ROW + down);
        if (near === undefined) continue;
        const away = ((near.x - x) ** 2 + (near.y - y) ** 2) / reach ** 2;
        warmth += near.weight * Math.exp(-4.5 * away);
      }
    most = Math.max(most, warmth);
  }
  return most;
}

/**
 * How strongly the heat is drawn at each zoom, so that the busiest land on the
 * map takes the last colour and the rest is measured against it. Points draw
 * apart as the map comes closer, so one strength for all zooms would leave a
 * near map pale and a far one all red.
 */
export function heatStrength({
  features,
}: PointData): readonly (readonly [number, number])[] {
  // Where the map draws each, as a share of the whole world's width.
  const points = features.map(
    ({
      properties: { weight },
      geometry: {
        coordinates: [longitude, latitude],
      },
    }) => {
      const shown = Math.max(-MOST_LATITUDE, Math.min(MOST_LATITUDE, latitude));
      const angle = (shown * Math.PI) / 180;
      return {
        weight: Math.max(LEAST_WEIGHT, Number(weight)),
        x: longitude / 360 + 0.5,
        y: 0.5 - Math.log(Math.tan(Math.PI / 4 + angle / 2)) / (2 * Math.PI),
      };
    },
  );
  return HEAT_ZOOMS.map((zoom) => {
    // The world is 512 px wide at zoom 0.
    const reach = heatRadius(zoom) / (512 * 2 ** zoom);
    // One point with a value is the least that counts as busy.
    return [zoom, 1 / (Math.max(1, warmest(points, reach)) * PEAK)] as const;
  });
}

/** The points and their numbers, over the streets; the open one has a pin of its own. */
export function pointLayers(
  view: CityView,
  looks: Looks,
  selected: string | null,
  /** From heatStrength, when the view is the heatmap. */
  strength: readonly (readonly [number, number])[] = [],
): LayerSpecification[] {
  const { roles, colours } = looks;
  if (view === "heatmap") return [heatLayer("heat", POINTS, colours, strength)];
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
