import { gzipSync } from "node:zlib";
import type pg from "pg";
import { createMapTiles } from "../src/services/map-tiles.js";

export const TILE_VERSION = "0123456789abcdef0123456789abcdef";
export const TILE = { z: 10, x: 487, y: 391 };
export const TILE_PATH = `/api/v1/map-tiles/${TILE_VERSION}/10/487/391`;
/** What the tile opens to: a layer with nothing in it. */
export const TILE_BYTES = Buffer.from([0x1a, 0x02, 0x78, 0x02]);
export const TILE_GZIP = gzipSync(TILE_BYTES);
export const AREAS = [
  { minzoom: 0, maxzoom: 5, bounds: [-180, -85, 180, 85] },
  { minzoom: 6, maxzoom: 15, bounds: [-9.25, 38.65, -9.05, 38.85] },
];
export const NAMES = [{ name: "Alfama", lon: -9.13, lat: 38.711, rank: 1 }];

/** Stores one set of one tile, as the map_tiles job leaves it. */
export async function storeTile(migrator: pg.Pool): Promise<void> {
  await migrator.query("delete from map_tile_set");
  await migrator.query(
    `with job as (
       insert into run (job, trigger, git_sha, status)
       values ('map_tiles', 'manual', 'test', 'passed') returning id
     )
     insert into map_tile_set (version, places_digest, build, areas, names, tiles, bytes, run_id)
     select $1, $2, '20261214', $3, $4, 1, $5, id from job`,
    [
      TILE_VERSION,
      "a".repeat(64),
      JSON.stringify(AREAS),
      JSON.stringify(NAMES),
      TILE_GZIP.length,
    ],
  );
  await migrator.query(
    "insert into map_tile (version, z, x, y, data) values ($1, $2, $3, $4, $5)",
    [TILE_VERSION, TILE.z, TILE.x, TILE.y, TILE_GZIP],
  );
}

export const mapTiles = (pool: pg.Pool) => createMapTiles({ pool });
