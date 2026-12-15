import { queryOptions } from "@tanstack/react-query";
import { api, read } from "../../../api/client";
import type { MapTiles } from "../../../charts/city/tiles";

const NONE: MapTiles = {
  version: null,
  areas: [],
  names: [],
  credit: { label: "", url: "" },
};

/** The api names the credit even with no streets stored, so one without it was never read. */
const unread = (streets: MapTiles | undefined) => streets?.credit.url === "";

/**
 * The streets this deployment holds. A refusal reads as none: the block then
 * draws its plain map, and an export is not failed for want of streets.
 */
export const streetsQuery = queryOptions<MapTiles>({
  queryKey: ["map-tiles"],
  staleTime: ({ state }) => (unread(state.data) ? 0 : 60 * 60_000),
  // A deploy or a lost connection must not leave the plain map up.
  refetchInterval: ({ state }) => (unread(state.data) ? 30_000 : false),
  retry: false,
  queryFn: async ({ signal }) => {
    try {
      const { areas, ...streets } = await read(
        api.GET("/api/v1/map-tiles", { signal }),
      );
      return {
        ...streets,
        areas: areas.map(
          ({
            bounds: [west = 0, south = 0, east = 0, north = 0],
            ...zooms
          }) => ({
            ...zooms,
            bounds: [west, south, east, north],
          }),
        ),
      };
    } catch (error) {
      if (signal.aborted) throw error;
      return NONE;
    }
  },
});

let able: boolean | undefined;
/** Whether this browser can draw the streets, which MapLibre does in WebGL 2. */
export function drawsStreets(): boolean {
  if (able === undefined) {
    const context = document.createElement("canvas").getContext("webgl2");
    able = context !== null;
    // A page holds few contexts, and this one has answered.
    context?.getExtension("WEBGL_lose_context")?.loseContext();
  }
  return able;
}
