import type { AddProtocolAction } from "maplibre-gl";
import { api } from "../../api/client";

/** The streets the deployment holds (GET /api/v1/map-tiles): which tiles, and the district names the far zooms lack. */
export type MapTiles = {
  /** Names the extract, so its tiles keep for good; null before one is fetched. */
  version: string | null;
  areas: readonly {
    minzoom: number;
    maxzoom: number;
    /** West, south, east, north in degrees. */
    bounds: readonly [number, number, number, number];
  }[];
  names: readonly { name: string; lon: number; lat: number; rank: number }[];
  /** Who made the map: every street map shows them all, in this order. */
  credits: readonly { label: string; url: string }[];
};

/** The scheme of the map's own tile addresses, which `loadTile` answers. */
export const TILE_SCHEME = "mb-tiles";
export const tileUrl = (version: string) =>
  `${TILE_SCHEME}://${version}/{z}/{x}/{y}`;

const column = (longitude: number, zoom: number) =>
  ((longitude + 180) / 360) * 2 ** zoom;
const row = (latitude: number, zoom: number) => {
  const angle =
    (Math.max(-85.0511, Math.min(85.0511, latitude)) * Math.PI) / 180;
  return (
    ((1 - Math.log(Math.tan(angle) + 1 / Math.cos(angle)) / Math.PI) / 2) *
    2 ** zoom
  );
};

/** Whether the extract covers a tile. Outside it the map keeps the coarser tile above it. */
export function covered(
  areas: MapTiles["areas"],
  zoom: number,
  x: number,
  y: number,
): boolean {
  return areas.some(
    ({ minzoom, maxzoom, bounds: [west, south, east, north] }) => {
      if (zoom < minzoom || zoom > maxzoom) return false;
      return (
        x >= Math.floor(column(west, zoom)) &&
        x <= Math.floor(column(east, zoom)) &&
        y >= Math.floor(row(north, zoom)) &&
        y <= Math.floor(row(south, zoom))
      );
    },
  );
}

/** Answers the map's tile requests from the app's own API, and asks for none the extract lacks. */
export const loadTile =
  (areas: (version: string) => MapTiles["areas"]): AddProtocolAction =>
  async ({ url }, abort) => {
    const [version = "", z = "", x = "", y = ""] = url
      .slice(`${TILE_SCHEME}://`.length)
      .split("/");
    if (!covered(areas(version), Number(z), Number(x), Number(y)))
      throw new Error("No streets here.");
    const { data, response } = await api
      .GET("/api/v1/map-tiles/{version}/{z}/{x}/{y}", {
        params: { path: { version, z, x, y } },
        parseAs: "arrayBuffer",
        signal: abort.signal,
      })
      .catch((cause: unknown) => {
        throw abort.signal.aborted
          ? cause
          : Object.assign(new Error("The streets did not answer.", { cause }), {
              name: "StreetsUnread",
            });
      });
    // A tile the extract lacks is open sea; anything else is a failure to say.
    if (data === undefined)
      throw Object.assign(
        new Error(`The streets answered ${String(response.status)}.`),
        { name: response.status === 404 ? "NoStreets" : "StreetsUnread" },
      );
    return { data };
  };
