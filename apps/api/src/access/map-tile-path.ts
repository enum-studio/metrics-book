/** The stored set's name, as the runner writes it (map_tile_set_shape_check). */
export const MAP_TILE_VERSION = /^[0-9a-f]{16,64}$/u;
/** The deepest zoom the store holds (map_tile_place_check). */
export const MAP_TILE_MAX_ZOOM = 15;

const TILE =
  /^\/api\/v1\/map-tiles\/[0-9a-f]{16,64}\/(0|[1-9][0-9]?)\/(0|[1-9][0-9]{0,4})\/(0|[1-9][0-9]{0,4})$/u;

/** Whether the path names one map tile: whole numbers that exist at their zoom. */
export function isMapTilePath(path: string): boolean {
  const match = TILE.exec(path);
  if (match === null) return false;
  const [z, x, y] = match.slice(1).map(Number);
  return (
    z !== undefined &&
    x !== undefined &&
    y !== undefined &&
    z <= MAP_TILE_MAX_ZOOM &&
    x < 2 ** z &&
    y < 2 ** z
  );
}

/**
 * A read of one map tile. A map view asks for 5 to 40 of them, and each is
 * one key read of public OpenStreetMap data, so it counts as the app's own
 * build files do: against the asset allowance and outside data admission, and
 * impersonation allows it without a record. The route checks its credential.
 */
export function isMapTileRequest(method: string, path: string): boolean {
  return (method === "GET" || method === "HEAD") && isMapTilePath(path);
}
