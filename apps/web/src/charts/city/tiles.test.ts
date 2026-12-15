import { afterEach, expect, it, vi } from "vitest";
import { covered, loadTile, tileUrl } from "./tiles";

const AREAS = [
  { minzoom: 0, maxzoom: 5, bounds: [-180, -85, 180, 85] as const },
  { minzoom: 11, maxzoom: 15, bounds: [-9.3, 38.6, -9, 38.9] as const },
];
afterEach(() => {
  vi.unstubAllGlobals();
});

it("knows the tiles the extract holds", () => {
  expect(covered(AREAS, 3, 0, 0)).toBe(true);
  // Lisbon's tile at zoom 11, then one beside the area and a zoom it skips.
  expect(covered(AREAS, 11, 971, 785)).toBe(true);
  expect(covered(AREAS, 11, 900, 785)).toBe(false);
  expect(covered(AREAS, 8, 121, 98)).toBe(false);
});

const ask = (z: number, x: number, y: number) =>
  loadTile(() => AREAS)(
    {
      url: tileUrl("abc")
        .replace("{z}", String(z))
        .replace("{x}", String(x))
        .replace("{y}", String(y)),
    },
    new AbortController(),
  );

it("reads a tile from the app's own api and asks for none the extract lacks", async () => {
  const fetched = vi.fn<typeof fetch>(() =>
    Promise.resolve(new Response(new Uint8Array([1, 2]))),
  );
  vi.stubGlobal("fetch", fetched);
  await ask(11, 971, 785);
  expect(fetched.mock.calls.map(([url]) => url)).toEqual([
    "/api/v1/map-tiles/abc/11/971/785",
  ]);
  await expect(ask(11, 900, 785)).rejects.toThrow("No streets here.");
  expect(fetched).toHaveBeenCalledTimes(1);
});

it("tells a tile that does not exist from streets that could not be read", async () => {
  const status = (code: number) =>
    vi.stubGlobal("fetch", () =>
      Promise.resolve(new Response(null, { status: code })),
    );
  status(404);
  await expect(ask(11, 971, 785)).rejects.toMatchObject({ name: "NoStreets" });
  status(503);
  await expect(ask(11, 971, 785)).rejects.toMatchObject({
    name: "StreetsUnread",
  });
});
