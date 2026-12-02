import { queryOptions } from "@tanstack/react-query";
import { readArea, readBook } from "./area-api";

/** The Metrics Book for the team the switcher shows; "" is All teams. */
export const bookQuery = (team: string) =>
  queryOptions({
    queryKey: ["book", "overview", team],
    queryFn: () => readBook(team),
    staleTime: 60_000,
  });

/**
 * The book's guides, areas and team without values, for the sidebar on
 * every page: it reads no metric, so it costs no anfra query or allowance.
 */
export const bookNavQuery = (team: string) =>
  queryOptions({
    queryKey: ["book", "nav", team],
    queryFn: () => readBook(team, false),
    staleTime: 60_000,
  });

export const areaQuery = (area: string) =>
  queryOptions({
    queryKey: ["book", "area", area],
    queryFn: () => readArea(area),
    staleTime: 60_000,
    retry: false,
  });

/** "8 min read" for a guide or an area; never a total. */
export const readingTime = (minutes: number | null | undefined) =>
  minutes === null || minutes === undefined
    ? null
    : `${String(minutes)} min read`;
