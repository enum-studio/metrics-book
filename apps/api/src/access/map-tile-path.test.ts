import { expect, it } from "vitest";
import { exportReadPath } from "../auth/page-export-path.js";
import { isMapTilePath, isMapTileRequest } from "./map-tile-path.js";

const VERSION = "0123456789abcdef";
const TILES = `/api/v1/map-tiles/${VERSION}`;
const LOOK_ALIKES = [
  "/api/v1/map-tiles",
  "/api/v1/map-tiles/",
  TILES,
  `${TILES}/10/487`,
  `${TILES}/10/487/391/`,
  `${TILES}/10/487/391/extra`,
  `${TILES}//10/487/391`,
  `${TILES}/10/487/391.pbf`,
  `${TILES}/10/487/391%00`,
  `${TILES}/10/487/391\n`,
  `${TILES}/10/0487/391`,
  `${TILES}/10/-1/391`,
  `${TILES}/10/1e2/391`,
  `${TILES}/10/487/1024`,
  `${TILES}/10/1024/391`,
  `${TILES}/0/1/0`,
  `${TILES}/16/0/0`,
  `${TILES}/10/487/../391`,
  "/api/v1/map-tiles/0123456789ABCDEF/10/487/391",
  "/api/v1/map-tiles/0123456789abcde/10/487/391",
  "/api/v1/map-tiles/../me/10/487/391",
  `/API/v1/map-tiles/${VERSION}/10/487/391`,
  `/api/v1/query/map-tiles/${VERSION}/10/487/391`,
];

it("names a tile by its set and a place that exists at its zoom", () => {
  for (const path of [
    `${TILES}/0/0/0`,
    `${TILES}/10/487/391`,
    `${TILES}/10/1023/1023`,
    `${TILES}/15/32767/32767`,
    `/api/v1/map-tiles/${"a".repeat(64)}/10/487/391`,
  ]) {
    expect(isMapTilePath(path), path).toBe(true);
    expect(isMapTileRequest("GET", path), path).toBe(true);
    expect(isMapTileRequest("HEAD", path), path).toBe(true);
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS", "get"])
      expect(isMapTileRequest(method, path), method).toBe(false);
  }
  for (const path of LOOK_ALIKES) expect(isMapTilePath(path), path).toBe(false);
});

it("lets a page export read the street map and nothing that only looks like it", () => {
  const allowed = (method: string, path: string) =>
    exportReadPath(method, path, "sales/overview", []);
  expect(allowed("GET", "/api/v1/map-tiles")).toBe(true);
  expect(allowed("GET", `${TILES}/10/487/391`)).toBe(true);
  expect(allowed("POST", "/api/v1/map-tiles")).toBe(false);
  expect(allowed("POST", `${TILES}/10/487/391`)).toBe(false);
  for (const path of LOOK_ALIKES.slice(1))
    expect(allowed("GET", path), path).toBe(false);
});
