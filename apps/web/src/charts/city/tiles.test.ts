import { afterEach, expect, it, vi } from "vitest";
import { api } from "../../api/client";
import { covered, loadTile, tileUrl } from "./tiles";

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
