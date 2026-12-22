import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../../api/client";
import { closeUp, covered, loadTile, tileUrl } from "./tiles";

const AREAS = [
  { minzoom: 0, maxzoom: 5, bounds: [-180, -85, 180, 85] as const },
  { minzoom: 11, maxzoom: 15, bounds: [-9.3, 38.6, -9, 38.9] as const },
];
afterEach(() => {
  vi.restoreAllMocks();
});
/** What the api answers each tile with. */
const answers = (status: number) =>
  vi.spyOn(api, "GET").mockImplementation(() =>
    Promise.resolve({
      ...(status === 200 && { data: new ArrayBuffer(2) }),
      response: new Response(null, { status }),
    } as never),
  );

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
  const asked = answers(200);
  await ask(11, 971, 785);
  expect(asked).toHaveBeenCalledWith(
    "/api/v1/map-tiles/{version}/{z}/{x}/{y}",
    expect.objectContaining({
      params: { path: { version: "abc", z: "11", x: "971", y: "785" } },
    }),
  );
  await expect(ask(11, 900, 785)).rejects.toThrow("No streets here.");
  expect(asked).toHaveBeenCalledTimes(1);
});

it("tells a tile that does not exist from streets that could not be read", async () => {
  answers(404);
  await expect(ask(11, 971, 785)).rejects.toMatchObject({ name: "NoStreets" });
  answers(503);
  await expect(ask(11, 971, 785)).rejects.toMatchObject({
    name: "StreetsUnread",
  });
  vi.spyOn(api, "GET").mockRejectedValue(new TypeError("Failed to fetch"));
  await expect(ask(11, 971, 785)).rejects.toMatchObject({
    name: "StreetsUnread",
  });
});

describe("how close the map goes to a point", () => {
  const areas = [
    { minzoom: 0, maxzoom: 5, bounds: [-180, -85, 180, 85] as const },
    { minzoom: 11, maxzoom: 15, bounds: [12, 55, 13, 56] as const },
  ];
  const at = (longitude: number, latitude: number) => ({ longitude, latitude });

  it("reads the street among the venues of one city", () => {
    const venues = [at(12.5, 55.6), at(12.503, 55.6), at(12.506, 55.602)];
    expect(closeUp(venues[0] ?? at(0, 0), venues, areas)).toBe(14.5);
  });

  it("stays as far out as a city reads when the points are cities", () => {
    const cities = [at(12.5, 55.6), at(10.2, 56.1), at(18.1, 59.3)];
    const zoom = closeUp(cities[0] ?? at(0, 0), cities, areas);
    expect(zoom).toBeGreaterThan(8);
    expect(zoom).toBeLessThan(10.5);
  });

  it("goes no closer than the land it holds", () => {
    const venues = [at(2.35, 48.85), at(2.353, 48.85)];
    expect(closeUp(venues[0] ?? at(0, 0), venues, areas)).toBe(7);
  });
});
