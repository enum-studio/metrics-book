import { queryOptions } from "@tanstack/react-query";
import { api, read } from "../../api/client";
import type { Tree } from "../../api/catalog";
export type Model = NonNullable<Tree["models"]>[number];
export type Folder = {
  name: string;
  path: string;
  folders: Folder[];
  models: Model[];
};
export function filename(model: Model) {
  return model.project_path?.split("/").at(-1) ?? model.name;
}
export function folderTree(models: Model[]): Folder {
  const root: Folder = { name: "", path: "", folders: [], models: [] };
  for (const model of models) {
    let parent = root;
    // The repository wraps the dbt project in transform/. Show paths from dbt_project.yml.
    const path = model.project_path?.replace(/^transform\//u, "");
    for (const name of path?.split("/").slice(0, -1) ?? []) {
      let folder = parent.folders.find((child) => child.name === name);
      if (!folder) {
        folder = {
          name,
          path: parent.path ? parent.path + "/" + name : name,
          folders: [],
          models: [],
        };
        parent.folders.push(folder);
      }
      parent = folder;
    }
    parent.models.push(model);
  }
  function sort(folder: Folder) {
    folder.models.sort(
      (a, b) =>
        filename(a).localeCompare(filename(b)) || a.id.localeCompare(b.id),
    );
    folder.folders.sort((a, b) => a.name.localeCompare(b.name));
    folder.folders.forEach(sort);
  }
  sort(root);
  return root;
}
export const directoryQuery = queryOptions({
  queryKey: ["catalog", "dbt-models"],
  queryFn: async ({ signal }) => {
    const models: Model[] = [];
    let offset = 0;
    for (;;) {
      const page = await read(
        api.GET("/api/v1/catalog/tree", {
          params: { query: { include_models: "true", model_offset: offset } },
          signal,
        }),
      );
      models.push(...(page.models ?? []));
      if (page.next_model_offset == null) return models;
      if (page.next_model_offset <= offset)
        throw new Error("The model directory returned an invalid next page.");
      offset = page.next_model_offset;
    }
  },
});
