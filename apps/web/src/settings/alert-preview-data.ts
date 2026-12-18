import { queryOptions } from "@tanstack/react-query";
import { api, read } from "../api/client";
import type { paths } from "../api/schema";

type Preview = paths["/api/v1/alerts/preview"]["post"];
export type AlertPreviewInput = NonNullable<
  Preview["requestBody"]
>["content"]["application/json"];
export type AlertPreview =
  Preview["responses"][200]["content"]["application/json"];
export type PreviewPeriod = AlertPreview["periods"][number];
export type PreviewGroup = AlertPreview["latest"]["groups"][number];
export type AlertDraft = NonNullable<AlertPreviewInput["draft"]>;
export type AlertCondition = AlertDraft["when"];
export type AlertFilter = NonNullable<AlertDraft["filters"]>[number];

/** How many periods a row's trend reads, and a draft's preview. */
export const ROW_PERIODS = 12;
export const DRAFT_PERIODS = 6;

/**
 * One rule over its last complete periods, as the person looking
 * (POST /api/v1/alerts/preview): Cerbos decides and the audit records every
 * period it reads, so a row and its open sheet share one answer.
 */
export const alertPreviewQuery = (input: AlertPreviewInput) =>
  queryOptions({
    queryKey: ["alert-preview", input],
    queryFn: ({ signal }) =>
      read(api.POST("/api/v1/alerts/preview", { body: input, signal })),
    staleTime: 5 * 60_000,
    retry: false,
  });

/** The preview of a saved rule: the caller's own, a team's or the project's. */
export type SavedRule =
  | { kind: "personal"; id: string }
  | { kind: "team"; id: string }
  | { kind: "project"; name: string };

export const savedPreviewInput = (rule: SavedRule): AlertPreviewInput =>
  rule.kind === "personal"
    ? { personal: rule.id, periods: ROW_PERIODS }
    : rule.kind === "team"
      ? { team: rule.id, periods: ROW_PERIODS }
      : { rule: rule.name, periods: ROW_PERIODS };

/** Whether the latest complete period has a value over the limit. */
export const isOver = (preview: AlertPreview | undefined) =>
  preview !== undefined &&
  !preview.masked &&
  (preview.periods.at(-1)?.over ?? 0) > 0;
