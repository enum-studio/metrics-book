import { queryOptions } from "@tanstack/react-query";
import { api, read } from "../api/client";
import type { paths } from "../api/schema";

export type PersonalAlertInput =
  paths["/api/v1/me/alerts"]["post"]["requestBody"]["content"]["application/json"];
export type PersonalAlert =
  paths["/api/v1/me/alerts"]["get"]["responses"][200]["content"]["application/json"]["alerts"][number];

export const personalAlertsQuery = queryOptions({
  queryKey: ["personal-alerts"],
  queryFn: () => read(api.GET("/api/v1/me/alerts")),
});

export const createPersonalAlert = (body: PersonalAlertInput) =>
  read(api.POST("/api/v1/me/alerts", { body }));

export const resetPersonalAlert = (id: string) =>
  read(api.POST("/api/v1/me/alerts/{id}/reset", { params: { path: { id } } }));

/** Changes nothing but the limit: no check starts and nothing is sent again. */
export const setPersonalAlertLimit = (
  id: string,
  max_messages: PersonalAlert["max_messages"],
) =>
  read(
    api.PATCH("/api/v1/me/alerts/{id}", {
      params: { path: { id } },
      body: { max_messages },
    }),
  );

export const removePersonalAlert = (id: string) =>
  read(api.DELETE("/api/v1/me/alerts/{id}", { params: { path: { id } } }));
