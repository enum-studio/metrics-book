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
import { pointId, type Bounds, type MapPoint } from "../map-layout";
import { basemapLayers, DISTRICTS, LONGEST_DISTRICT, STREETS } from "./basemap";
import { cityColours, readCityRoles, type CityRoles } from "./colours";
import { drawImage, passing, textWidth } from "./images";
import {
  CLUSTER_LAYER,
  FOCUS,
  focusData,
  focusLayers,
  heatFeatures,
  heatLayer,
  HEAT_POINTS,
  heatSource,
  heatStrength,
  HOT_LAYER,
  imagesInUse,
  keepsLand,
  MOST_PILLS,
  nameBox,
  PILL_LAYER,
  pilledPoints,
  POINT_LAYERS,
  pointFeatures,
  pointLayers,
  POINTS,
  pointSource,
  SIDES,
  type CityView,
  type Looks,
  type PointData,
  type Side,
} from "./points";
import {
  closeUp,
  loadTile,
  TILE_SCHEME,
  tileUrl,
  type MapTiles,
} from "./tiles";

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
  /** Goes back to where the map stood before `reveal`, unless the reader moved it. */
  leave: () => void;
};

export type CityMapProps = {
  ref?: Ref<CityMapHandle>;
  tiles: MapTiles & { version: string };
  points: readonly MapPoint[];
  /** Places of their own drawn as heat under the points; none when undefined. */
  heat?: readonly MapPoint[] | undefined;
  view: CityView;
  /** The lowest values get their numbers first, not the highest. */
  lowest: boolean;
  /** The colour of each category; a point without one takes the accent. */
  categories: ReadonlyMap<string, string>;
  text: (value: MapPoint["value"]) => string;
  /** The values are amounts, so the larger one has the larger disc. */
  sized?: boolean;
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
  /** Whether streets the extract holds could not be read. */
  onMissing: (missing: boolean) => void;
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

/** What numbers are chosen for: the view and as much again around it. */
type Seen = { view: Bounds; zoom: number; width: number; height: number };

function seenFrom(map: StreetMap): Seen {
  const { clientWidth: width, clientHeight: height } = map.getContainer();
  const low = map.unproject([-width / 2, height * 1.5]);
  const high = map.unproject([width * 1.5, -height / 2]);
  return {
    view: { west: low.lng, south: low.lat, east: high.lng, north: high.lat },
    zoom: map.getZoom(),
    width: width * 2,
    height: height * 2,
  };
}

/** Whether a view still lies in what was seen, at about the same scale, so its numbers can stay. */
function stillSeen(map: StreetMap, { view, zoom }: Seen): boolean {
  if (Math.abs(map.getZoom() - zoom) > 0.2) return false;
  const bounds = map.getBounds();
  return (
    bounds.getWest() >= view.west &&
    bounds.getEast() <= view.east &&
    bounds.getSouth() >= view.south &&
    bounds.getNorth() <= view.north
  );
}

/** What the map draws in a box of px, in those of the layers it has now, topmost first. */
const drawnIn = (
  map: StreetMap,
  [left, top, right, bottom]: readonly [number, number, number, number],
  layers: readonly string[],
) =>
  map.queryRenderedFeatures(
    [
      [left, top],
      [right, bottom],
    ],
    { layers: layers.filter((id) => map.getLayer(id) !== undefined) },
  );

/**
 * Where the name of the point under the pointer goes: where its own name
 * stands already, else where it covers no other point, so it neither jumps
 * nor hides a number.
 */
function sideOf(
  map: StreetMap,
  {
    properties: { id, name, reach },
    geometry: { coordinates },
  }: PointData["features"][number],
  font: string,
): Side {
  const { x, y } = map.project(coordinates);
  const width = textWidth(String(name), font);
  let free: Side | undefined;
  for (const side of SIDES) {
    const [left, top, right, bottom] = nameBox(side, Number(reach), width);
    const found = drawnIn(
      map,
      [x + left, y + top, x + right, y + bottom],
      POINT_LAYERS,
    );
    if (
      found.some(
        ({ layer, properties }) =>
          layer.id === PILL_LAYER && properties.id === id,
      )
    )
      return side;
    if (found.every(({ properties }) => properties.id === id)) free ??= side;
  }
  return free ?? "right";
}

const NO_PILLS: ReadonlySet<string> = new Set();

function cityStyle(
  roles: CityRoles,
  tiles: CityMapProps["tiles"],
  looks: Looks,
  view: CityView,
  features: PointData,
  open: string | null,
  strength: ReturnType<typeof heatStrength>,
  under: { data: PointData; strength: ReturnType<typeof heatStrength> } | null,
): StyleSpecification {
  const base = basemapLayers(roles, looks.colours);
  const points = pointLayers(view, looks, open, strength);
  // The heat lies on the land but under the names, so they stay readable.
  const names = base.findIndex(({ type }) => type === "symbol");
  const land = base.slice(0, names);
  const named = base.slice(names);
  // A heat of other places lies there too, with the points over it all.
  const heat =
    under === null
      ? []
      : [
          heatLayer(
            "heat-under",
            HEAT_POINTS,
            looks.colours,
            under.strength,
            0.72,
          ),
        ];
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
      ...(under !== null && { [HEAT_POINTS]: heatSource(under.data) }),
    },
    layers: [
      ...(view === "heatmap"
        ? [...land, ...heat, ...points, ...named]
        : [...land, ...heat, ...named, ...points]),
      ...focusLayers(looks),
    ],
  };
}

/** Streets under governed points: the map MapLibre draws from the deployment's own tiles. */
export default function CityMap({
  ref,
  tiles,
  points,
  heat,
  view,
  lowest,
  categories,
  text,
  sized = false,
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
  // Where the map stood when a point opened.
  const before = useRef<{ center: [number, number]; zoom: number } | null>(
    null,
  );
  const openId = open === null ? null : pointId(open);
  const hotId = hot === null ? null : pointId(hot);
  const [seen, setSeen] = useState<Seen | null>(null);
  const pilled = useMemo(() => {
    if (points.length <= MOST_PILLS) return null;
    return seen === null
      ? NO_PILLS
      : pilledPoints(points, lowest, seen.view, seen);
  }, [points, lowest, seen]);

  const { roles, looks } = useMemo(() => {
    const read = readCityRoles(shown === "dark");
    return {
      roles: read,
      looks: {
        roles: read,
        colours: cityColours(read),
        categories,
        text,
        sized,
        numberFont: read.font,
      } satisfies Looks,
    };
  }, [shown, categories, text, sized]);
  const features = useMemo(
    () => pointFeatures(points, looks, lowest, pilled),
    [points, looks, lowest, pilled],
  );
  // It follows the points' values alone, not which of them carry a number now.
  const strength = useMemo(
    () =>
      view === "heatmap" ? heatStrength(pointFeatures(points, looks)) : [],
    [view, points, looks],
  );
  const under = useMemo(() => {
    if (heat === undefined) return null;
    const data = heatFeatures(heat);
    return { data, strength: heatStrength(data) };
  }, [heat]);
  const style = useMemo(
    () =>
      cityStyle(roles, tiles, looks, view, features, openId, strength, under),
    [roles, tiles, looks, view, features, openId, strength, under],
  );

  // The map outlives renders, so its handlers read the last render's values.
  const inUse = useMemo(
    () => imagesInUse(features, focusData(features, openId, hotId)),
    [features, openId, hotId],
  );
  const byId = useMemo(
    () => new Map(points.map((point) => [pointId(point), point])),
    [points],
  );
  const now = useRef({
    style,
    padding,
    inUse,
    byId,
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
      inUse,
      byId,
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
      if (error instanceof Error && error.name === "StreetsUnread") {
        unread = true;
        now.current.onMissing(true);
      }
    });
    let unread = false;
    const tell = () => {
      now.current.onBounds(shownBounds(made, now.current.padding));
      setSeen((before) =>
        before !== null && stillSeen(made, before) ? before : seenFrom(made),
      );
      if (!unread) return;
      // The next move asks again for the streets that did not come.
      unread = false;
      now.current.onMissing(false);
      made.refreshTiles(STREETS);
    };
    made.on("moveend", tell);
    // A reader who moves the map themselves stays where they went.
    made.on("movestart", (event) => {
      if (event.originalEvent !== undefined) before.current = null;
    });
    // A number no longer shown gives its image back.
    made.on("idle", () => {
      for (const id of made.listImages())
        if (passing(id) && !now.current.inUse.has(id)) made.removeImage(id);
    });
    made.once("idle", () => {
      setDrawn(true);
    });
    // The point under the pointer keeps it while its hot copy is there too,
    // but never from a point that stands there itself.
    const at = ({ x, y }: { x: number; y: number }) => {
      const near = [x - 4, y - 4, x + 4, y + 4] as const;
      return (
        drawnIn(made, near, [CLUSTER_LAYER, ...POINT_LAYERS])[0] ??
        drawnIn(made, near, [HOT_LAYER])[0]
      );
    };
    let over: string | null = null;
    const hover = (id: string | null) => {
      if (id === over) return;
      over = id;
      now.current.onHover(
        id === null ? null : (now.current.byId.get(id) ?? null),
      );
    };
    let pointer: { x: number; y: number } | null = null;
    const look = () => {
      if (pointer === null) return;
      const found = at(pointer);
      made.getCanvas().style.cursor = found === undefined ? "" : "pointer";
      const id: unknown = found?.properties.id;
      hover(typeof id === "string" ? id : null);
    };
    // A tap is followed by a mouse move of its own, and no mouse ever leaves.
    let touched = false;
    made.getCanvas().addEventListener("pointerdown", ({ pointerType }) => {
      touched = pointerType === "touch";
    });
    made.getCanvas().addEventListener("pointermove", ({ pointerType }) => {
      touched = pointerType === "touch";
    });
    made.on("mousemove", ({ point }) => {
      if (touched) return;
      pointer = point;
      look();
    });
    made.on("mouseout", () => {
      pointer = null;
      hover(null);
    });
    // A zoom moves the points under a pointer that rests.
    made.on("idle", look);
    made.on("click", ({ point }) => {
      const found = at(point);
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
      const chosen = now.current.byId.get(String(found.properties.id));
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
  const lit = useRef<number | null>(null);
  useEffect(() => {
    if (map?.getSource(POINTS) === undefined) return;
    const feature =
      hotId === openId
        ? undefined
        : features.features.find(({ properties: { id } }) => id === hotId);
    // Set to false, never removed: MapLibre fails on a state that is removed
    // and set again on a source just made anew, as a change of view makes it.
    if (lit.current !== null)
      map.setFeatureState({ source: POINTS, id: lit.current }, { hot: false });
    lit.current = feature?.id ?? null;
    if (feature !== undefined)
      map.setFeatureState({ source: POINTS, id: feature.id }, { hot: true });
    const draw = (side?: Side) =>
      void map
        .getSource<GeoJSONSource>(FOCUS)
        ?.setData(focusData(features, openId, hotId, side));
    if (feature === undefined) {
      draw();
      return;
    }
    let side = sideOf(map, feature, looks.numberFont);
    draw(side);
    // A zoom brings other points beside it.
    const turn = () => {
      const next = sideOf(map, feature, looks.numberFont);
      if (next === side) return;
      side = next;
      draw(side);
    };
    map.on("idle", turn);
    return () => {
      map.off("idle", turn);
    };
  }, [map, style, features, looks, openId, hotId]);
  useEffect(() => {
    map?.getCanvas().setAttribute("aria-label", label);
  }, [map, label]);
  // A list that opens or folds covers or frees land; the streets stay put,
  // but under a list that rises on a phone the land in view does.
  const room = useRef(padding);
  useEffect(() => {
    if (map === null) return;
    const was = room.current;
    room.current = padding;
    // On the way back from a point, or to one, the map ends where it means to
    // in the room that is left: moving it now would stop it half way.
    if (map.isMoving()) {
      const settle = () => {
        map.jumpTo({ padding: room.current });
      };
      map.once("moveend", settle);
      return () => {
        map.off("moveend", settle);
      };
    }
    const land =
      was !== padding && keepsLand(was, padding)
        ? boxOf(shownBounds(map, was))
        : null;
    const { clientWidth: width, clientHeight: height } = map.getContainer();
    const { top, right, bottom, left } = padding;
    map.jumpTo({
      center: map.unproject([
        (left + width - right) / 2,
        (top + height - bottom) / 2,
      ]),
      padding,
    });
    // The map's own room counts in a fit, so the fit names no more.
    if (land !== null) map.fitBounds(land, { duration: 0 });
  }, [map, padding]);

  useImperativeHandle(
    ref,
    () => ({
      show: (bounds) => {
        before.current = null;
        // The block may have grown since the last frame.
        map?.resize();
        map?.fitBounds(boxOf(bounds), {
          duration: 1400,
        });
      },
      reveal: (point) => {
        if (map === null) return;
        const { lng, lat } = map.getCenter();
        before.current ??= { center: [lng, lat], zoom: map.getZoom() };
        map.easeTo({
          center: [point.longitude, point.latitude],
          zoom: Math.max(closeUp(point, points, tiles.areas), map.getZoom()),
          duration: 700,
        });
      },
      leave: () => {
        if (before.current === null) return;
        map?.easeTo({ ...before.current, duration: 700 });
        before.current = null;
      },
    }),
    [map, points, tiles.areas],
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
            before.current = null;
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
            before.current = null;
            map?.zoomOut();
          }}
        >
          <Minus size={18} aria-hidden="true" />
        </button>
      </div>
    </>
  );
}
