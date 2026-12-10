import { useQuery } from "@tanstack/react-query";
import { Link, useSearch } from "@tanstack/react-router";
import { Bookmark, Pin, type LucideIcon } from "lucide-react";
import {
  type FolderLevel,
  type SidebarFolder,
  SidebarFolders,
} from "../shell/sidebar-folders";
import { NAV_ROW } from "../shell/tree";
import { NewFolder } from "./new-folder";
import { SPACE_TITLE } from "../space/title";
import { savedQuery, type SavedFolder } from "./queries";

/**
 * A folder's path in the sidebar tree is the chain of folder ids from the
 * top, `f1/f2`, as the tree finds a row's ancestors by it. The address is
 * the last id.
 */
const lastId = (path: string) => path.split("/").at(-1) ?? "";

/** The chain of ids from the top folder down to `id`. */
function chain(folders: readonly SavedFolder[], id: string) {
  const ids: string[] = [];
  let folder = folders.find((each) => each.id === id);
  while (folder !== undefined && ids.length < folders.length) {
    ids.unshift(folder.id);
    const parent: string | null = folder.parent_id;
    folder = folders.find((each) => each.id === parent);
  }
  return ids.join("/");
}

/** One folder's children, from the one list the api answers. */
function useSavedLevel(
  path: string,
  enabled: boolean,
): { data: FolderLevel | undefined; isError: boolean } {
  const saved = useQuery({
    ...savedQuery,
    ...(enabled ? {} : { enabled: false }),
  });
  if (saved.data === undefined)
    return { data: undefined, isError: saved.isError };
  const { folders, items } = saved.data;
  const parent = path === "" ? null : lastId(path);
  const children = (id: string | null) =>
    folders.filter((each) => each.parent_id === id);
  const shown: SidebarFolder[] = children(parent)
    .sort((a, b) => a.position - b.position || a.name.localeCompare(b.name))
    .map((folder) => ({
      path: path === "" ? folder.id : `${path}/${folder.id}`,
      name: folder.name,
      count: folder.count,
      folders: children(folder.id).length,
    }));
  return {
    data: {
      folders: shown,
      items:
        parent === null
          ? 0
          : items.filter((item) => item.folder_id === parent).length,
    },
    isError: saved.isError,
  };
}

const ROW = `${NAV_ROW} aria-[current=page]:bg-nav-highlight aria-[current=page]:font-medium aria-[current=page]:text-ink`;

function Place({
  icon: Icon,
  label,
  count,
  folder,
  current,
}: {
  icon: LucideIcon;
  label: string;
  count: number | undefined;
  folder: string | undefined;
  current: boolean;
}) {
  return (
    <Link
      to="/saved"
      search={folder === undefined ? {} : { folder }}
      className={ROW}
      activeProps={{ "aria-current": current ? "page" : undefined }}
      activeOptions={{ exact: true, includeSearch: true }}
      aria-label={count === undefined ? label : `${label}, ${String(count)}`}
    >
      <Icon size={15} aria-hidden="true" className="shrink-0" />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {count !== undefined && (
        <span
          className="shrink-0 text-meta text-ink-muted look-numbers tabular-nums"
          aria-hidden="true"
        >
          {count}
        </span>
      )}
    </Link>
  );
}

/**
 * Saved's folders in the sidebar while /saved is open (navigation spec N10):
 * All sections, Pinned, then the sections with their counts and a New section
 * button. The page shows the open folder alone.
 */
export function SavedNav() {
  // Not strict: the sidebar draws for the new path before its route is the
  // active match, on the way into the space from another page.
  const search: { folder?: unknown } = useSearch({ strict: false });
  const folder = typeof search.folder === "string" ? search.folder : "all";
  const saved = useQuery(savedQuery);
  const folders = saved.data?.folders ?? [];
  const current =
    folder === "all" || folder === "pinned" ? "" : chain(folders, folder);
  return (
    <SidebarFolders
      label="Your space sections"
      heading={SPACE_TITLE}
      treeLabel="Sections"
      openKey="mb-saved-folders-open"
      useLevel={useSavedLevel}
      link={(path) => ({ to: "/saved", search: { folder: lastId(path) } })}
      current={current}
      mark="page"
      foldChains={false}
      top={
        <>
          <Place
            icon={Bookmark}
            label="All sections"
            count={saved.data?.items.length}
            folder={undefined}
            current={folder === "all"}
          />
          <Place
            icon={Pin}
            label="Pinned"
            count={saved.data?.pinned_count}
            folder="pinned"
            current={folder === "pinned"}
          />
          <div role="separator" className="my-1 border-t border-border" />
        </>
      }
      footer={
        <NewFolder
          parent={null}
          folders={folders}
          label="New section"
          className="mb-button mt-2 w-full justify-center"
        />
      }
    />
  );
}
