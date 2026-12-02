import { queryOptions } from "@tanstack/react-query";
import { api, read } from "./client";
import type { components } from "./schema";

export type TeamHome = components["schemas"]["TeamHome"];
export type CurationSlot = components["schemas"]["CurationSlot"];
export type CurationChange = components["schemas"]["CurationChange"];
export const ownHomeQuery = queryOptions({
  queryKey: ["curation", "home"],
  queryFn: () => read(api.GET("/api/v1/me/home")),
});
export const teamsQuery = queryOptions({
  queryKey: ["curation", "teams"],
  queryFn: async () => {
    const teams: TeamHome[] = [];
    let cursor: string | undefined;
    do {
      const page = await read(
        api.GET("/api/v1/curation/teams", {
          params: { query: { manage: true, limit: 200, cursor } },
        }),
      );
      teams.push(...page.sections);
      cursor = page.next_cursor ?? undefined;
    } while (cursor !== undefined);
    return teams;
  },
});
export const readTeam = (role: string) =>
  read(
    api.GET("/api/v1/curation/teams/{role}", {
      params: { path: { role }, query: { manage: true } },
    }),
  );
export const changeCuration = (body: CurationChange) =>
  read(api.POST("/api/v1/curation/changes", { body }));
