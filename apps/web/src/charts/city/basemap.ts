import type {
  ExpressionSpecification,
  FilterSpecification,
  LayerSpecification,
  SymbolLayerSpecification,
} from "maplibre-gl";
import type { CityColours, CityRoles } from "./colours";
import { imageId } from "./images";
import type { IconName } from "./icons";

/** The map's own source: the streets. */
export const STREETS = "streets";
/** District names the streets' tiles hold only from zoom 12, so the opening view has them too. */
export const DISTRICTS = "districts";

type Tone = "transit" | "garden" | "place";

/** The landmarks a map names, each with its pictogram and one of three quiet tones. */
const LANDMARKS: Readonly<Record<string, readonly [IconName, Tone]>> = {
  station: ["train-front", "transit"],
  aerodrome: ["plane", "transit"],
  ferry_terminal: ["ship", "transit"],
  park: ["tree-palm", "garden"],
  golf_course: ["flag", "garden"],
  zoo: ["tree-palm", "garden"],
  beach: ["umbrella", "garden"],
  marina: ["anchor", "transit"],
  mall: ["shopping-bag", "place"],
  hospital: ["hospital", "place"],
  university: ["graduation-cap", "place"],
  attraction: ["camera", "place"],
  museum: ["landmark", "place"],
  stadium: ["trophy", "place"],
};

/** A width that grows with the zoom as roads do on the ground. */
const growing = (
  ...stops: (number | ExpressionSpecification)[]
): ExpressionSpecification =>
  [
    "interpolate",
    ["exponential", 1.6],
    ["zoom"],
    ...stops,
  ] as ExpressionSpecification;

const kind = (...kinds: string[]): ExpressionSpecification => [
  "in",
  ["get", "kind"],
  ["literal", kinds],
];

// A name in English, else the local one where the letters draw without
// shaping; Arabic would draw as loose, backward letters, so it is left out.
const NAME: ExpressionSpecification = [
  "coalesce",
  ["get", "name:en"],
  [
    "case",
    [
      "in",
      ["coalesce", ["get", "script"], "Latin"],
      [
        "literal",
        ["Latin", "Han", "Hiragana", "Katakana", "Hangul", "Cyrillic", "Greek"],
      ],
    ],
    ["get", "name"],
    "",
  ],
];

/** The text before a mark: the first of "E11;E10", or a road without its "(south)". */
const before = (
  mark: string,
  text: ExpressionSpecification,
): ExpressionSpecification => [
  "case",
  ["in", mark, text],
  ["slice", text, 0, ["index-of", mark, text]],
  text,
];

/** A road's number, such as E11. */
const ROAD_NUMBER = before(";", ["coalesce", ["get", "ref"], ""]);

/** A text font stack: the weight's name first, which the map reads the weight from, then the brand's family. */
export const textFont = (
  font: string,
  weight: "Regular" | "Medium" | "Semibold" = "Medium",
) => [
  weight,
  ...font
    .split(",")
    .map((family) => family.trim().replace(/^["']|["']$/gu, "")),
];

/** A district's name fits on a sign; a longer one is a building or a camp, named for itself. */
export const LONGEST_DISTRICT = 24;

/** The streets, under every layer of the data. */
export function basemapLayers(
  roles: CityRoles,
  colours: CityColours,
): LayerSpecification[] {
  const open: FilterSpecification = ["!", ["has", "is_tunnel"]];
  const service: ExpressionSpecification = [
    "==",
    ["coalesce", ["get", "kind_detail"], ""],
    "service",
  ];
  const road = (
    id: string,
    kinds: string[],
    colour: string,
    width: ExpressionSpecification,
    minzoom = 0,
  ): LayerSpecification => ({
    id,
    type: "line",
    source: STREETS,
    "source-layer": "roads",
    minzoom,
    filter: ["all", open, kind(...kinds)] as FilterSpecification,
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": colour, "line-width": width },
  });
  const area = (
    id: string,
    layer: string,
    kinds: string[],
    colour: string,
  ): LayerSpecification => ({
    id,
    type: "fill",
    source: STREETS,
    "source-layer": layer,
    filter: kind(...kinds),
    paint: { "fill-color": colour },
  });
  const label = (
    id: string,
    layer: string,
    filter: ExpressionSpecification,
    layout: SymbolLayerSpecification["layout"],
    colour: string | ExpressionSpecification,
    zooms: { minzoom?: number; maxzoom?: number } = {},
  ): LayerSpecification => ({
    id,
    type: "symbol",
    source: STREETS,
    "source-layer": layer,
    filter,
    layout: {
      "text-field": NAME,
      "text-font": textFont(roles.font),
      "text-padding": 6,
      ...layout,
    },
    paint: {
      "text-color": colour,
      "text-halo-color": colours.halo,
      "text-halo-width": 1.4,
    },
    ...zooms,
  });
  const tone = {
    transit: colours.transit,
    garden: colours.parkLabel,
    place: colours.place,
  };
  const named = Object.entries(LANDMARKS);
  const of = (wanted: Tone) =>
    named.filter(([, [, each]]) => each === wanted).map(([name]) => name);
  return [
    {
      id: "ground",
      type: "background",
      paint: { "background-color": colours.water },
    },
    {
      id: "earth",
      type: "fill",
      source: STREETS,
      "source-layer": "earth",
      filter: ["==", ["geometry-type"], "Polygon"],
      paint: { "fill-color": colours.land },
    },
    area(
      "built",
      "landuse",
      [
        "industrial",
        "school",
        "university",
        "college",
        "hospital",
        "aerodrome",
        "military",
        "pedestrian",
        "commercial",
      ],
      colours.built,
    ),
    area("sand", "landuse", ["beach", "sand"], colours.sand),
    area(
      "green",
      "landuse",
      [
        "park",
        "national_park",
        "nature_reserve",
        "forest",
        "wood",
        "golf_course",
        "grass",
        "garden",
        "cemetery",
        "playground",
        "pitch",
        "zoo",
        "village_green",
        "allotments",
        "protected_area",
        "recreation_ground",
        "scrub",
        "grassland",
      ],
      colours.park,
    ),
    {
      id: "water",
      type: "fill",
      source: STREETS,
      "source-layer": "water",
      filter: ["==", ["geometry-type"], "Polygon"],
      paint: { "fill-color": colours.water },
    },
    {
      id: "river",
      type: "line",
      source: STREETS,
      "source-layer": "water",
      filter: [
        "all",
        ["==", ["geometry-type"], "LineString"],
        kind("river", "canal"),
      ],
      paint: {
        "line-color": colours.water,
        "line-width": growing(9, 0.5, 18, 12),
      },
    },
    area("pier", "landuse", ["pier"], colours.land),
    {
      id: "building",
      type: "fill",
      source: STREETS,
      "source-layer": "buildings",
      minzoom: 14,
      filter: kind("building", "building_part"),
      paint: {
        "fill-color": colours.building,
        "fill-opacity": ["interpolate", ["linear"], ["zoom"], 14, 0, 15, 0.06],
      },
    },
    road(
      "path",
      ["path", "other"],
      colours.road,
      growing(14, 0, 16, 0.8, 20, 4),
      14,
    ),
    road(
      "minor",
      ["minor_road"],
      colours.road,
      growing(11.5, 0, 13, 0.7, 15, ["case", service, 1.3, 3], 18, [
        "case",
        service,
        7,
        13,
      ]),
      11,
    ),
    road(
      "major-casing",
      ["major_road"],
      colours.casing,
      growing(11, 0, 12, 1.6, 13, 3.4, 15, 7, 18, 20),
      11,
    ),
    road(
      "highway-casing",
      ["highway"],
      colours.highwayCasing,
      growing(9, 0, 10, 2.2, 12, 4, 15, 9, 18, 24),
      9,
    ),
    road(
      "major",
      ["major_road"],
      colours.road,
      growing(6, 0, 9, 0.8, 11, 1.2, 13, 2.6, 15, 5.8, 18, 18),
    ),
    road(
      "highway",
      ["highway"],
      colours.highway,
      growing(4, 0.3, 8, 1.1, 10, 1.6, 12, 2.9, 15, 7.4, 18, 22),
    ),
    {
      id: "runway",
      type: "line",
      source: STREETS,
      "source-layer": "roads",
      minzoom: 10,
      filter: [
        "in",
        ["coalesce", ["get", "kind_detail"], ""],
        ["literal", ["runway", "taxiway"]],
      ],
      paint: {
        "line-color": colours.road,
        "line-width": growing(
          10,
          ["match", ["get", "kind_detail"], "runway", 1.5, 0.3],
          18,
          ["match", ["get", "kind_detail"], "runway", 60, 18],
        ),
      },
    },
    {
      id: "rail",
      type: "line",
      source: STREETS,
      "source-layer": "roads",
      minzoom: 11,
      filter: ["all", open, kind("rail")] as FilterSpecification,
      paint: {
        "line-color": colours.rail,
        "line-width": growing(11, 0.6, 18, 2),
      },
    },
    {
      id: "border",
      type: "line",
      source: STREETS,
      "source-layer": "boundaries",
      paint: {
        "line-color": colours.border,
        "line-width": ["case", ["<=", ["get", "kind_detail"], 2], 1, 0.6],
        "line-dasharray": [4, 3],
        "line-opacity": ["case", ["<=", ["get", "kind_detail"], 2], 0.8, 0.4],
      },
    },
    {
      ...label(
        "water-name",
        "water",
        kind("sea", "ocean", "bay", "strait", "fjord", "lake"),
        {
          "text-font": textFont(roles.font, "Regular"),
          "text-size": 12,
          "text-letter-spacing": 0.06,
          "text-max-width": 7,
        },
        colours.waterLabel,
      ),
      paint: {
        "text-color": colours.waterLabel,
        "text-halo-color": colours.water,
        "text-halo-width": 1,
      },
    } as LayerSpecification,
    label(
      "street-name",
      "roads",
      kind("minor_road"),
      {
        "text-field": before(" (", NAME),
        "symbol-placement": "line",
        "text-max-angle": 25,
        "text-size": 11,
        "symbol-spacing": 360,
        "text-font": textFont(roles.font, "Regular"),
      },
      colours.label,
      { minzoom: 15 },
    ),
    label(
      "road-name",
      "roads",
      kind("highway", "major_road"),
      {
        "text-field": before(" (", NAME),
        "symbol-placement": "line",
        "text-max-angle": 25,
        "text-size": ["interpolate", ["linear"], ["zoom"], 12, 10.5, 16, 12.5],
        "symbol-spacing": 420,
      },
      colours.label,
      { minzoom: 12.5 },
    ),
    {
      id: "shield",
      type: "symbol",
      source: STREETS,
      "source-layer": "roads",
      minzoom: 9.5,
      filter: [
        "all",
        kind("highway", "major_road"),
        ["has", "ref"],
        ["<=", ["length", ROAD_NUMBER], 5],
      ],
      layout: {
        "symbol-placement": "line",
        "symbol-spacing": 300,
        "text-field": ROAD_NUMBER,
        "text-font": textFont(roles.font, "Semibold"),
        "text-size": 10,
        "text-rotation-alignment": "viewport",
        "icon-rotation-alignment": "viewport",
        "icon-image": imageId("shield", colours.shield, colours.halo),
        "icon-text-fit": "both",
        "icon-text-fit-padding": [1, 2, 1, 2],
        "text-padding": 12,
        "icon-padding": 12,
      },
      paint: { "text-color": colours.shieldInk },
    },
    {
      id: "landmark",
      type: "symbol",
      source: STREETS,
      "source-layer": "pois",
      minzoom: 12.6,
      filter: [
        "all",
        kind(...Object.keys(LANDMARKS)),
        ["!=", NAME, ""],
        [
          "<=",
          [
            "match",
            ["get", "kind"],
            ["station", "aerodrome", "beach", "marina", "golf_course"],
            0,
            ["park", "mall", "attraction", "stadium", "zoo"],
            13.8,
            14.8,
          ],
          ["zoom"],
        ],
      ],
      layout: {
        "icon-image": [
          "match",
          ["get", "kind"],
          ...named.flatMap(([name, [icon, each]]) => [
            name,
            imageId("landmark", icon, tone[each], colours.halo, colours.halo),
          ]),
          "",
        ] as unknown as ExpressionSpecification,
        "icon-size": 0.9,
        "icon-padding": 8,
        "text-field": NAME,
        "text-font": textFont(roles.font, "Regular"),
        "text-size": 11,
        "text-anchor": "top",
        "text-offset": [0, 0.9],
        "text-max-width": 8,
        "text-optional": true,
        "symbol-sort-key": ["coalesce", ["get", "min_zoom"], 15],
      },
      paint: {
        "text-color": [
          "match",
          ["get", "kind"],
          of("transit"),
          tone.transit,
          of("garden"),
          tone.garden,
          tone.place,
        ],
        "text-halo-color": colours.halo,
        "text-halo-width": 1.4,
      },
    },
    {
      id: "district-far",
      type: "symbol",
      source: DISTRICTS,
      minzoom: 10.2,
      maxzoom: 12,
      filter: [
        "step",
        ["zoom"],
        ["==", ["get", "rank"], 1],
        11.4,
        true,
      ] as unknown as FilterSpecification,
      layout: {
        "text-field": ["upcase", ["get", "name"]],
        "text-font": textFont(roles.font, "Semibold"),
        "text-size": 10.5,
        "text-letter-spacing": 0.1,
        "text-max-width": 8,
        "text-padding": 14,
        "symbol-sort-key": ["get", "rank"],
      },
      paint: {
        "text-color": colours.label,
        "text-halo-color": colours.halo,
        "text-halo-width": 1.4,
      },
    },
    label(
      "district",
      "places",
      [
        "all",
        kind("neighbourhood", "macrohood"),
        ["<=", ["length", NAME], LONGEST_DISTRICT],
      ],
      {
        "text-field": ["upcase", NAME],
        "text-font": textFont(roles.font, "Semibold"),
        "text-size": ["interpolate", ["linear"], ["zoom"], 12, 11, 15, 13.5],
        "text-letter-spacing": 0.1,
        "text-max-width": 8,
        "symbol-sort-key": ["coalesce", ["get", "min_zoom"], 99],
      },
      colours.label,
      { minzoom: 12, maxzoom: 16.5 },
    ),
    label(
      "city",
      "places",
      [
        "all",
        kind("locality"),
        [
          "!",
          [
            "in",
            ["coalesce", ["get", "kind_detail"], ""],
            ["literal", ["locality", "hamlet", "isolated_dwelling", "farm"]],
          ],
        ],
      ],
      {
        "text-font": textFont(roles.font, "Semibold"),
        "text-size": [
          "interpolate",
          ["linear"],
          ["zoom"],
          6,
          ["case", ["<", ["coalesce", ["get", "min_zoom"], 9], 6], 14, 11],
          12,
          ["case", ["<", ["coalesce", ["get", "min_zoom"], 9], 6], 20, 13.5],
        ],
        "text-max-width": 8,
        "symbol-sort-key": ["coalesce", ["get", "min_zoom"], 99],
      },
      colours.strong,
      { maxzoom: 13 },
    ),
    label(
      "country",
      "places",
      kind("country"),
      { "text-size": 13, "text-letter-spacing": 0.08 },
      colours.label,
      { maxzoom: 7 },
    ),
  ];
}
