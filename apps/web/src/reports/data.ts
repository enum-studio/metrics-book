import { queryOptions } from "@tanstack/react-query";
import { api, read } from "../api/client";
import type { paths } from "../api/schema";
import type { Datasets } from "./host";
import type { Theme } from "../shell/theme";
import type { Dataset } from "../catalog/dataset/queries";

export type Report =
  paths["/api/v1/reports"]["get"]["responses"][200]["content"]["application/json"][number];
export type Definition =
  paths["/api/v1/reports/{path}/definition"]["get"]["responses"][200]["content"]["application/json"];
export const reportsQuery = queryOptions({
  queryKey: ["reports"],
  queryFn: () => read(api.GET("/api/v1/reports")),
});
export const reportQuery = (path: string) =>
  queryOptions({
    queryKey: ["reports", path],
    queryFn: () =>
      read(api.GET("/api/v1/reports/{path}", { params: { path: { path } } })),
  });
export const definitionQuery = (path: string) =>
  queryOptions({
    queryKey: ["reports", path, "definition"],
    queryFn: () =>
      read(
        api.GET("/api/v1/reports/{path}/definition", {
          params: { path: { path } },
        }),
      ),
  });
export class PreviewBusy extends Error {
  constructor(readonly delay: number) {
    super("Preview busy");
  }
}
export const previewQuery = (path: string, theme: Theme, client = api) =>
  queryOptions({
    queryKey: ["reports", path, "preview", theme],
    queryFn: async ({ signal }) => {
      const { data, response } = await client.GET(
        "/api/v1/reports/{path}/preview",
        {
          params: { path: { path }, query: { theme } },
          parseAs: "blob",
          signal,
        },
      );
      return previewResponse(data, response);
    },
    retry: (count, error) => count < 1 && error instanceof PreviewBusy,
    retryDelay: (_count, error) =>
      error instanceof PreviewBusy ? error.delay : 0,
    staleTime: Infinity,
  });

export function previewResponse(
  data: Blob | undefined,
  response: Response,
): Blob | null {
  if (response.status === 503)
    throw new PreviewBusy(
      Number(response.headers.get("retry-after") ?? "1") * 1000,
    );
  return response.ok && data !== undefined ? data : null;
}

// Remote images would disclose the viewer and are blocked by the SPA's policy.
export function reportImage(image: string | null): string | undefined {
  if (image === null) return undefined;
  const url = new URL(image);
  return url.protocol === "https:" && url.origin === location.origin
    ? url.href
    : undefined;
}

export function reportDataset(dataset: Dataset) {
  return {
    id: dataset.id,
    name: dataset.name,
    data_models: dataset.models.map((model) => ({
      id: model.id,
      name: model.name,
      fields: model.fields.map((field) => ({
        name: field.name,
        type: field.type ?? "unknown",
        is_custom_measure: false,
      })),
    })),
    metrics: dataset.metrics.map((metric) => ({
      name: metric.name,
      type: "number",
    })),
  };
}

export async function loadReportDatasets(
  names: readonly string[],
): Promise<Datasets> {
  return Object.fromEntries(
    await Promise.all(
      names.map(async (name) => {
        const dataset = await read(
          api.GET("/api/v1/datasets/{name}", { params: { path: { name } } }),
        );
        return [name, reportDataset(dataset)] as const;
      }),
    ),
  );
}
