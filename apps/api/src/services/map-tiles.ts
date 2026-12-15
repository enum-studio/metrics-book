import { gunzip } from "node:zlib";
import type { Pool } from "pg";
import { z } from "zod";
import {
  MAP_TILE_MAX_ZOOM,
  MAP_TILE_VERSION,
} from "../access/map-tile-path.js";
import { notFound, unavailable } from "./service-error.js";
import { SlotWaitExpired, slots } from "./slots.js";

/** Tiles read at once, so a burst of them leaves the pool to data requests. */
const TILE_READS = 2;
const TILE_WAIT_MS = 2_000;
/** What one tile may open to; the runner refuses a larger one (jobs/map_tiles.py). */
const TILE_OPENED_BYTES = 16 * 1024 * 1024;

const longitude = z.number().min(-180).max(180);
const latitude = z.number().min(-90).max(90);
const zoom = z.number().int().min(0).max(MAP_TILE_MAX_ZOOM);

export const mapTileIndex = z.strictObject({
  version: z
    .string()
    .regex(MAP_TILE_VERSION)
    .nullable()
    .describe(
      "The stored set, for the path of its tiles. Null until the map_tiles job has stored one.",
    ),
  areas: z
    .array(
      z.strictObject({
        minzoom: zoom,
        maxzoom: zoom,
        bounds: z
          .tuple([longitude, latitude, longitude, latitude])
          .describe("West, south, east, north, in degrees."),
      }),
    )
    .describe("Where the set has tiles, and for which zooms."),
  names: z
    .array(
      z.strictObject({
        name: z.string(),
        lon: longitude,
        lat: latitude,
        rank: z.number().int().min(1).max(2),
      }),
    )
    .describe(
      "Districts of the places the pages name, the largest first. Rank 1 is a district, rank 2 a smaller neighbourhood.",
    ),
  credit: z
    .strictObject({ label: z.string(), url: z.url() })
    .describe("The credit a map drawn from these tiles must show."),
});
export type MapTileIndex = z.infer<typeof mapTileIndex>;

const CREDIT = {
  label: "© OpenStreetMap",
  url: "https://www.openstreetmap.org/copyright",
};
const stored = mapTileIndex.pick({ areas: true, names: true }).extend({
  version: z.string().regex(MAP_TILE_VERSION),
});

export type MapTileKey = { version: string; z: number; x: number; y: number };
export type MapTiles = ReturnType<typeof createMapTiles>;

/**
 * The stored map tiles. They are public OpenStreetMap data with nothing of the
 * project in them but the bounds its pages name, so no dataset decision is
 * made and no audit row written; the routes check the credential
 * (docs/decisions/map_tiles.md).
 */
export function createMapTiles({ pool }: { pool: Pick<Pool, "query"> }) {
  const reads = slots(TILE_READS, TILE_WAIT_MS);
  return {
    async index(): Promise<MapTileIndex> {
      const { rows } = await pool
        .query("select version, areas, names from map_tile_set")
        .catch((cause: unknown) => {
          throw unavailable(cause);
        });
      const [row] = rows as unknown[];
      if (row === undefined)
        return { version: null, areas: [], names: [], credit: CREDIT };
      return { ...stored.parse(row), credit: CREDIT };
    },
    /** One tile as stored: a gzip of a Mapbox vector tile. */
    async tile(key: MapTileKey): Promise<Uint8Array<ArrayBuffer>> {
      const release = await reads.hold().catch((cause: unknown) => {
        throw cause instanceof SlotWaitExpired ? unavailable(cause) : cause;
      });
      try {
        const { rows } = await pool
          .query<{ data: Buffer }>(
            "select data from map_tile where version = $1 and z = $2 and x = $3 and y = $4",
            [key.version, key.z, key.x, key.y],
          )
          .catch((cause: unknown) => {
            throw unavailable(cause);
          });
        const [row] = rows;
        if (row === undefined) throw notFound("map_tile_not_found");
        return new Uint8Array(row.data);
      } finally {
        release();
      }
    },
  };
}

/** The tile itself, for a client that says it does not take gzip. */
export function openedTile(
  tile: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
  return new Promise((resolve, reject) => {
    gunzip(tile, { maxOutputLength: TILE_OPENED_BYTES }, (error, opened) => {
      if (error) reject(error);
      else resolve(new Uint8Array(opened));
    });
  });
}
