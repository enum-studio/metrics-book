import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useParams, useSearch } from "@tanstack/react-router";
import { Layers, Package } from "lucide-react";
import {
  type FolderLevel,
  type SidebarFolder,
  SidebarFolders,
  SidebarLink,
} from "../../shell/sidebar-folders";
import { nodeId } from "../lineage/queries";
import {
  type ChildFolder,
  childrenIn,
  folderIndexQuery,
  modelSearchQuery,
  ownCountIn,
} from "./folders";

/** The folder a model's own page sits in, found through the model search. */
function useModelFolder(node: string | undefined) {
  const id = node === undefined ? undefined : nodeId(node);
  const name = id?.startsWith("dbt_model:")
    ? id.slice("dbt_model:".length)
    : undefined;
  const hits = useInfiniteQuery({
    ...modelSearchQuery({ q: name ?? "" }),
    enabled: name !== undefined,
  });
  return hits.data?.pages
    .flatMap((page) => page.models)
    .find((model) => model.id === id)?.folder;
}

function sidebarFolder(folder: ChildFolder): SidebarFolder {
  const name = folder.package ? "Packages" : folder.name;
  return {
    path: folder.path,
    name,
    count: folder.model_count,
    folders: folder.folder_count,
    flagged: folder.failing_count > 0,
    label: `${name}, ${String(folder.model_count)} models${folder.failing_count > 0 ? `, ${String(folder.failing_count)} with failing tests` : ""}`,
    ...(folder.package && { icon: Package, foldable: false }),
  };
}

/**
 * One dbt folder's children, from the one answer that holds every folder.
 * Every level reads the same query, so a deep folder opens in one request.
 */
function useModelLevel(path: string): {
  data: FolderLevel | undefined;
  isError: boolean;
} {
  const index = useQuery(folderIndexQuery);
  return {
    data:
      index.data === undefined
        ? undefined
        : {
            folders: childrenIn(index.data, path).map(sidebarFolder),
            items: ownCountIn(index.data, path),
          },
    isError: index.isError,
  };
}

/**
 * dbt models' folders in the sidebar (spec N4). On the dbt models page the
 * open folder is the page; on a model's own page its folder is open and
 * marked as the model's location.
 */
export function ModelFoldersNav() {
  const search = useSearch({
    from: "/shell/tree/catalog/models",
    shouldThrow: false,
  });
  const { node } = useParams({ strict: false });
  const modelFolder = useModelFolder(search === undefined ? node : undefined);
  const onModelsPage = search !== undefined;
  const current = onModelsPage ? (search.path ?? "") : (modelFolder ?? "");
  return (
    <SidebarFolders
      label="dbt model folders"
      heading="Folders"
      treeLabel="Project folders"
      openKey="mb-model-folders-open"
      firstOpen={["models"]}
      useLevel={useModelLevel}
      link={(path) => ({ to: "/catalog/models", search: { path } })}
      current={current}
      mark={onModelsPage ? "page" : "location"}
      top={
        <SidebarLink
          icon={Layers}
          label="Overview"
          link={{ to: "/catalog/models", search: {} }}
          current={onModelsPage && current === ""}
        />
      }
    />
  );
}
