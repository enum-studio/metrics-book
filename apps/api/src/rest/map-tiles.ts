import { Hono } from "hono";
import { describeRoute } from "hono-openapi";
import { z } from "zod";
import {
  MAP_TILE_MAX_ZOOM,
  MAP_TILE_VERSION,
} from "../access/map-tile-path.js";
import { answer } from "../admin/routes.js";
import type { Authenticate, Resource } from "../auth/authenticate.js";
import { bufferedQueryResponse } from "../http/query-response.js";
import { mapTileIndex, type MapTiles } from "../services/map-tiles.js";
import {
  callers,
  describe,
  emptyQuery,
  type RestEnv,
  validate,
} from "./validation.js";
// Who may call these: any credential the resource takes
callers("any", "get_map_tiles", "get_map_tile");

const TILE_TYPE = "application/vnd.mapbox-vector-tile";
const whole = (maximum: number) =>
  z
    .string()
    .regex(/^(?:0|[1-9][0-9]{0,4})$/u, "Use a whole number.")
    .transform(Number)
    .pipe(z.number().int().max(maximum));
const tileKey = z
  .strictObject({
    version: z
      .string()
      .regex(
        MAP_TILE_VERSION,
        "Use the version GET /api/v1/map-tiles returns.",
      ),
    z: whole(MAP_TILE_MAX_ZOOM),
    x: whole(2 ** MAP_TILE_MAX_ZOOM - 1),
    y: whole(2 ** MAP_TILE_MAX_ZOOM - 1),
  })
  .refine(({ z: zoom, x }) => x < 2 ** zoom, {
    path: ["x"],
    message: "At zoom z, x and y are below 2 to the power z.",
  })
  .refine(({ z: zoom, y }) => y < 2 ** zoom, {
    path: ["y"],
    message: "At zoom z, x and y are below 2 to the power z.",
  });

export function mapTileRoutes(
  authenticate: Authenticate,
  resource: Resource,
  tiles: MapTiles,
) {
  return new Hono<RestEnv>()
    .get(
      "/map-tiles",
      async (c, next) => {
        c.set("principal", await authenticate(c, resource));
        return next();
      },
      describe(
        "get_map_tiles",
        {
          summary:
            "Get the stored street map: its version, areas and districts",
          description:
            "The tiles are cut from the Protomaps daily build of OpenStreetMap for the places the project's map blocks name. Before the first set is stored, version is null and the lists are empty. Show every entry of credits on each map drawn from them.",
        },
        mapTileIndex,
      ),
      validate("query", emptyQuery),
      (c) =>
        answer(c, async () => {
          c.header("Cache-Control", "private, no-store");
          return c.json(await tiles.index());
        }),
    )
    .get(
      "/map-tiles/:version/:z/:x/:y",
      async (c, next) => {
        c.set("principal", await authenticate(c, resource));
        return next();
      },
      describe(
        "get_map_tile",
        {
          summary: "Get one tile of the stored street map",
          description:
            "A Mapbox vector tile, always sent as gzip, whatever Accept-Encoding says. A version's tiles never change, so a browser keeps them for a year.",
        },
        z.string(),
      ),
      describeRoute({
        responses: {
          200: {
            description: "The vector tile.",
            content: {
              [TILE_TYPE]: { schema: { type: "string", format: "binary" } },
            },
          },
        },
      }),
      validate("param", tileKey),
      validate("query", emptyQuery),
      (c) =>
        answer(c, async () => {
          const tile = await tiles.tile(
            c.req.valid("param"),
            c.get("principal"),
          );
          // In pieces, so a client that stops reading is seen to.
          return bufferedQueryResponse(
            Buffer.from(tile.buffer, tile.byteOffset, tile.byteLength),
            {
              "Content-Type": TILE_TYPE,
              // HTTP lets a server ignore Accept-Encoding, and every browser
              // takes gzip: opening a tile here would cost the api its memory.
              "Content-Encoding": "gzip",
              "X-Content-Type-Options": "nosniff",
              "Cache-Control": "private, max-age=31536000, immutable",
            },
          );
        }),
    );
}
