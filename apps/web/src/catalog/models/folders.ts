import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { api, read } from "../../api/client";
import type { operations } from "../../api/schema";
import type { ModelFilter } from "../../url-state";

export type FolderAnswer =
  operations["list_model_folder"]["responses"][200]["content"]["application/json"];
export type ChildFolder = FolderAnswer["folders"][number];
export type FolderModel = FolderAnswer["models"][number];

/**
 * Every folder of the dbt project in one answer: the project's counts and
 * each folder's counts at any depth. The overview, a folder's heading and
 * cards, and the sidebar's tree all read it, so opening a folder six levels
 * down costs one request instead of one per level.
 */
export const folderIndexQuery = queryOptions({
  queryKey: ["catalog", "model-folder-index"],
  queryFn: ({ signal }) =>
    read(
      api.GET("/api/v1/catalog/models/folders", {
        params: { query: { path: "", descendants: "true", limit: 1 } },
        signal,
      }),
    ),
});

/** A folder's own summary in the index; undefined for the root and for a folder the index lacks. */
export function folderIn(index: FolderAnswer, path: string) {
  return index.descendants?.find((folder) => folder.path === path);
}

/** The folders directly in `path`, from the index. */
export function childrenIn(
  index: FolderAnswer,
  path: string,
): readonly ChildFolder[] {
  if (path === "") return index.folders;
  const prefix = `${path}/`;
  return (index.descendants ?? []).filter(
    (folder) =>
      folder.path.startsWith(prefix) &&
      !folder.path.slice(prefix.length).includes("/"),
  );
}

/** How many models sit directly in `path`, not in a folder below it. */
export function ownCountIn(index: FolderAnswer, path: string) {
  const total =
    path === "" ? index.model_count : (folderIn(index, path)?.model_count ?? 0);
  return childrenIn(index, path).reduce(
    (left, folder) => left - folder.model_count,
    total,
  );
}

/** A folder's own models, page after page, for a folder holding more than one page. */
export const folderModelsQuery = (path: string) =>
  infiniteQueryOptions({
    queryKey: ["catalog", "model-folders", path, "models"],
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) =>
      read(
        api.GET("/api/v1/catalog/models/folders", {
          params: { query: { path, offset: pageParam } },
          signal,
        }),
      ),
    getNextPageParam: (page) => page.next_offset ?? undefined,
  });

/** Models across the project, or below a folder, that match a search or a health filter. */
export const modelSearchQuery = (input: {
  q?: string;
  only?: ModelFilter;
  path?: string;
}) =>
  infiniteQueryOptions({
    queryKey: [
      "catalog",
      "models",
      input.q ?? "",
      input.only ?? "",
      input.path ?? "",
    ],
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) =>
      read(
        api.GET("/api/v1/catalog/models", {
          params: {
            query: {
              ...(input.q !== undefined && { q: input.q }),
              ...(input.only !== undefined && { only: input.only }),
              ...(input.path !== undefined && { path: input.path }),
              offset: pageParam,
            },
          },
          signal,
        }),
      ),
    getNextPageParam: (page) => page.next_offset ?? undefined,
  });

/** Models in the order the API sends them, grouped by the folder each sits in. */
export function byFolder(models: readonly FolderModel[]) {
  return [...Map.groupBy(models, (model) => model.folder)];
}

export const folderName = (path: string) => path.split("/").at(-1) ?? path;
