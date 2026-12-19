import { queryOptions } from "@tanstack/react-query";
import { api, read } from "../api/client";
import type { paths } from "../api/schema";
export type Alerts =
  paths["/api/v1/me/alerts"]["get"]["responses"][200]["content"]["application/json"];
export type TeamAlert = Alerts["team_alerts"][number];
export type VisibleTeamAlert = TeamAlert & {
  label: string;
  metric: string;
  when: NonNullable<TeamAlert["when"]>;
};
// A withheld alert has no label, metric or condition to show.
export const isVisible = (alert: TeamAlert): alert is VisibleTeamAlert =>
  !alert.withheld &&
  alert.label !== null &&
  alert.metric !== null &&
  alert.when !== null;
export const WITHHELD_ALERT = "An alert on a metric you can't see";
export type AlertTeam = Alerts["teams"][number];
export type TeamInput =
  paths["/api/v1/teams/{role}/alerts"]["post"]["requestBody"]["content"]["application/json"];
export type TeamPatch =
  paths["/api/v1/teams/{role}/alerts/{id}"]["patch"]["requestBody"]["content"]["application/json"];
export const editorNames = (editors: { name: string | null }[]) =>
  new Intl.ListFormat("en", { style: "long", type: "conjunction" }).format(
    editors.map((editor) => editor.name ?? "Someone"),
  );
export const createTeamAlert = (role: string, body: TeamInput) =>
  read(
    api.POST("/api/v1/teams/{role}/alerts", {
      params: { path: { role } },
      body,
    }),
  );
export const updateTeamAlert = (alert: TeamAlert, body: TeamPatch) =>
  read(
    api.PATCH("/api/v1/teams/{role}/alerts/{id}", {
      params: { path: { role: alert.team, id: alert.id } },
      body,
    }),
  );
export const deleteTeamAlert = (alert: TeamAlert) =>
  read(
    api.DELETE("/api/v1/teams/{role}/alerts/{id}", {
      params: {
        path: { role: alert.team, id: alert.id },
        query: { revision: alert.revision },
      },
    }),
  );
export const resetTeamAlert = (role: string, id: string) =>
  read(
    api.POST("/api/v1/teams/{role}/alerts/{id}/reset", {
      params: { path: { role, id } },
    }),
  );
export const muteTeamAlert = (alert: TeamAlert) =>
  read(
    api.PUT("/api/v1/me/team-alerts/{id}/mute", {
      params: { path: { id: alert.id } },
      body: { muted: !alert.muted },
    }),
  );
export const teamHistoryQuery = (alert: TeamAlert) =>
  queryOptions({
    queryKey: ["team-alert-history", alert.id, alert.revision],
    queryFn: () =>
      read(
        api.GET("/api/v1/teams/{role}/alerts/{id}/history", {
          params: { path: { role: alert.team, id: alert.id } },
        }),
      ),
  });
