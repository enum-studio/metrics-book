import {
  addProtocol,
  LngLatBounds,
  Map as StreetMap,
  setWorkerUrl,
  type GeoJSONSource,
  type StyleSpecification,
} from "maplibre-gl";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import { Minus, Plus } from "lucide-react";
import {
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type Ref,
} from "react";
import { useShownTheme } from "../../shell/theme";
import type { Bounds, MapPoint } from "../map-layout";
import { basemapLayers, DISTRICTS, LONGEST_DISTRICT, STREETS } from "./basemap";
import { cityColours, readCityRoles, type CityRoles } from "./colours";
import { drawImage } from "./images";
import {
  CLUSTER_LAYER,
  FOCUS,
  focusData,
  focusLayers,
  POINT_LAYERS,
  pointFeatures,
  pointLayers,
  POINTS,
  pointSource,
  type CityView,
  type Looks,
  type PointData,
} from "./points";
import { loadTile, TILE_SCHEME, tileUrl, type MapTiles } from "./tiles";

setWorkerUrl(workerUrl);

/** The tiles each extract covers, for the one protocol every map on the page shares. */
const extracts = new Map<string, MapTiles["areas"]>();
addProtocol(
  TILE_SCHEME,
  loadTile((version) => extracts.get(version) ?? []),
);

export type Padding = {
  top: number;
  right: number;
  bottom: number;
  left: number;
};

export type CityMapHandle = {
  /** Moves to a box of land. */
  show: (bounds: Bounds) => void;
  /** Brings one point to the middle, close enough to read the street. */
  reveal: (point: MapPoint) => void;
};

export type CityMapProps = {
  ref?: Ref<CityMapHandle>;
  tiles: MapTiles & { version: string };
  points: readonly MapPoint[];
  view: CityView;
  /** The lowest values get their numbers first, not the highest. */
  lowest: boolean;
  /** The colour of each category; a point without one takes the accent. */
  categories: ReadonlyMap<string, string>;
  text: (value: MapPoint["value"]) => string;
  /** Where the map opens. */
  start: Bounds;
  /** What lies over the map's edges, in px, so a place is shown beside it. */
  padding: Padding;
  open: MapPoint | null;
  hot: MapPoint | null;
  label: string;
  /** The land in view, clear of the padding, as the map opens and after each move. */
  onBounds: (bounds: Bounds) => void;
  onHover: (point: MapPoint | null) => void;
  onOpen: (point: MapPoint) => void;
  /** Streets the extract holds could not be read. */
  onMissing: () => void;
  /** Drawn for a print or a preview: the picture is kept for the printer. */
  still: boolean;
  /** This browser cannot draw the map. */
  onUnable: () => void;
};

const boxOf = ({ west, south, east, north }: Bounds) =>
  new LngLatBounds([west, south], [east, north]);

/** The land between the paddings, in degrees. */
function shownBounds(map: StreetMap, padding: Padding): Bounds {
  const { clientWidth: width, clientHeight: height } = map.getContainer();
  const low = map.unproject([padding.left, height - padding.bottom]);
  const high = map.unproject([width - padding.right, padding.top]);
  return { west: low.lng, south: low.lat, east: high.lng, north: high.lat };
}

function cityStyle(
  roles: CityRoles,
  tiles: CityMapProps["tiles"],
  looks: Looks,
  view: CityView,
  features: PointData,
  open: number | null,
): StyleSpecification {
  const base = basemapLayers(roles, looks.colours);
  const points = pointLayers(view, looks, open);
  // The heat lies on the land but under the names, so they stay readable.
  const names = base.findIndex(({ type }) => type === "symbol");
  return {
    version: 8,
    sources: {
      [STREETS]: {
        type: "vector",
        tiles: [tileUrl(tiles.version)],
        minzoom: 0,
        maxzoom: Math.max(0, ...tiles.areas.map(({ maxzoom }) => maxzoom)),
      },
      [DISTRICTS]: {
        type: "geojson",
        data: {
          type: "FeatureCollection",
          features: tiles.names
            .filter(({ name }) => name.length <= LONGEST_DISTRICT)
            .map(({ name, rank, lon, lat }) => ({
              type: "Feature",
              properties: { name, rank },
              geometry: { type: "Point", coordinates: [lon, lat] },
            })),
        },
      },
      [POINTS]: pointSource(features, view),
      [FOCUS]: { type: "geojson", data: focusData(features, open, null) },
    },
    layers: [
      ...(view === "heatmap"
        ? [...base.slice(0, names), ...points, ...base.slice(names)]
        : [...base, ...points]),
      ...focusLayers(looks),
    ],
  };
}

/** Streets under governed points: the map MapLibre draws from the deployment's own tiles. */
export default function CityMap({
  ref,
  tiles,
  points,
  view,
  lowest,
  categories,
  text,
  start,
  padding,
  open,
  hot,
  label,
  onBounds,
  onHover,
  onOpen,
  onMissing,
  still,
  onUnable,
}: CityMapProps) {
  const box = useRef<HTMLDivElement>(null);
  const shown = useShownTheme();
  const [map, setMap] = useState<StreetMap | null>(null);
  const [drawn, setDrawn] = useState(false);
  const openAt = open === null ? -1 : points.indexOf(open);
  const hotAt = hot === null ? -1 : points.indexOf(hot);

  const { roles, looks } = useMemo(() => {
    const read = readCityRoles(shown === "dark");
    return {
      roles: read,
      looks: {
        roles: read,
        colours: cityColours(read),
        categories,
        text,
        numberFont: read.font,
      } satisfies Looks,
    };
  }, [shown, categories, text]);
  const features = useMemo(
    () => pointFeatures(points, looks, lowest),
    [points, looks, lowest],
  );
  const style = useMemo(
    () =>
      cityStyle(
        roles,
        tiles,
        looks,
        view,
        features,
        openAt < 0 ? null : openAt,
      ),
    [roles, tiles, looks, view, features, openAt],
  );

  // The map outlives renders, so its handlers read the last render's values.
  const now = useRef({
    style,
    padding,
    points,
    start,
    onBounds,
    onHover,
    onOpen,
    onMissing,
    onUnable,
  });
  useEffect(() => {
    now.current = {
      style,
      padding,
      points,
      start,
      onBounds,
      onHover,
      onOpen,
      onMissing,
      onUnable,
    };
  });

  useEffect(() => {
    const element = box.current;
    if (element === null) return;
    extracts.set(tiles.version, tiles.areas);
    let made: StreetMap;
    try {
      made = new StreetMap({
        container: element,
        style: now.current.style,
        bounds: boxOf(now.current.start),
        // The credit, the zoom buttons and the loading state are the app's own.
        attributionControl: false,
        dragRotate: false,
        pitchWithRotate: false,
        touchPitch: false,
        maxPitch: 0,
        maxZoom: 18.5,
        minZoom: 1.5,
        renderWorldCopies: false,
        fadeDuration: still ? 0 : 150,
        canvasContextAttributes: { preserveDrawingBuffer: still },
        locale: { "Map.Title": label },
      });
    } catch {
      now.current.onUnable();
      return;
    }
    // What lies over the edges stays out of every move: a zoom holds the
    // middle of the land in sight, and a place lands beside the list.
    made.setPadding(now.current.padding);
    made.fitBounds(boxOf(now.current.start), { duration: 0 });
    made.touchZoomRotate.disableRotation();
    made.keyboard.disableRotation();
    made.setMissingStyleImageResolver((id) => {
      const image = drawImage(id);
      if (image !== null && !made.hasImage(id))
        made.addImage(id, image.data, image.options);
    });
    made.on("error", ({ error }) => {
      // Outside the extract the map keeps its coarser tile: nothing is wrong.
      if (error instanceof Error && error.name === "StreetsUnread")
        now.current.onMissing();
    });
    const tell = () => {
      now.current.onBounds(shownBounds(made, now.current.padding));
    };
    made.on("moveend", tell);
    made.once("idle", () => {
      setDrawn(true);
    });
    const at = (point: { x: number; y: number }, layers: readonly string[]) =>
      made.queryRenderedFeatures(
        [
          [point.x - 4, point.y - 4],
          [point.x + 4, point.y + 4],
        ],
        { layers: layers.filter((id) => made.getLayer(id) !== undefined) },
      )[0];
    let over: number | null = null;
    const hover = (index: number | null) => {
      if (index === over) return;
      over = index;
      now.current.onHover(
        index === null ? null : (now.current.points[index] ?? null),
      );
    };
    made.on("mousemove", ({ point }) => {
      const found = at(point, [CLUSTER_LAYER, ...POINT_LAYERS]);
      made.getCanvas().style.cursor = found === undefined ? "" : "pointer";
      const index: unknown = found?.properties.index;
      hover(typeof index === "number" ? index : null);
    });
    made.on("mouseout", () => {
      hover(null);
    });
    made.on("click", ({ point }) => {
      const found = at(point, [CLUSTER_LAYER, ...POINT_LAYERS]);
      if (found === undefined) return;
      const cluster: unknown = found.properties.cluster_id;
      if (typeof cluster === "number") {
        // A cluster is a point; MapLibre's types leave the geometry open.
        const { coordinates } = found.geometry as unknown as {
          coordinates: [number, number];
        };
        void made
          .getSource<GeoJSONSource>(POINTS)
          ?.getClusterExpansionZoom(cluster)
          .then((zoom) => {
            made.easeTo({
              center: coordinates,
              zoom: zoom + 0.4,
            });
          });
        return;
      }
      const chosen = now.current.points[found.properties.index as number];
      if (chosen !== undefined) now.current.onOpen(chosen);
    });
    tell();
    setMap(made);
    return () => {
      setMap(null);
      setDrawn(false);
      made.remove();
    };
    // The map is made once per extract; every other change goes through its style.
  }, [tiles]);

  useEffect(() => {
    map?.setStyle(style);
  }, [map, style]);
  useEffect(() => {
    const source = map?.getSource<GeoJSONSource>(FOCUS);
    void source?.setData(
      focusData(features, openAt < 0 ? null : openAt, hotAt < 0 ? null : hotAt),
    );
  }, [map, style, features, openAt, hotAt]);
  useEffect(() => {
    map?.getCanvas().setAttribute("aria-label", label);
  }, [map, label]);
  // A panel that opens or folds changes what is in view without a move.
  useEffect(() => {
    map?.setPadding(padding);
    if (map !== null) now.current.onBounds(shownBounds(map, padding));
  }, [map, padding]);

  useImperativeHandle(
    ref,
    () => ({
      show: (bounds) => {
        map?.fitBounds(boxOf(bounds), {
          duration: 1400,
        });
      },
      reveal: (point) => {
        map?.easeTo({
          center: [point.longitude, point.latitude],
          zoom: Math.max(14.5, map.getZoom()),
          duration: 700,
        });
      },
    }),
    [map],
  );

  return (
    <>
      <div
        ref={box}
        className="city-canvas"
        data-custom-settled={drawn ? "passed" : "pending"}
        data-loading={drawn ? undefined : ""}
      />
      <div className="city-zoom">
        <button
          type="button"
          aria-label="Zoom in"
          title="Zoom in"
          onClick={() => {
            map?.zoomIn();
          }}
        >
          <Plus size={18} aria-hidden="true" />
        </button>
        <button
          type="button"
          aria-label="Zoom out"
          title="Zoom out"
          onClick={() => {
            map?.zoomOut();
          }}
        >
          <Minus size={18} aria-hidden="true" />
        </button>
      </div>
    </>
  );
}
