import { api, read } from "../api/client";
import type { components } from "../api/schema";

export type Book = components["schemas"]["Book"];
export type BookArea = Book["areas"][number];
/** What GET /api/v1/book/areas/{area} answers. */
export type AreaAnswer = components["schemas"]["BookArea"];
export type AreaTier = AreaAnswer["tiers"][number];
export type AreaMetric = AreaTier["metrics"][number];
export type AreaSumTerm = NonNullable<AreaAnswer["sum"]>["terms"][number];

export const readArea = (area: string) =>
  read(
    api.GET("/api/v1/book/areas/{area}", {
      params: { path: { area } },
    }),
  );

/** The book for a team; without values it reads no metric, for the sidebar. */
export const readBook = (team: string, values = true) =>
  read(
    api.GET("/api/v1/book", {
      params: {
        query: {
          ...(team !== "" && { team }),
          ...(!values && { values: "false" as const }),
        },
      },
    }),
  );
