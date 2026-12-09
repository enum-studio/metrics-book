import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import {
  AlertTriangle,
  BookOpen,
  ChevronRight,
  Database,
  FileText,
  Folder,
  LayoutDashboard,
  type LucideIcon,
  MoreHorizontal,
  Table2,
  X,
  ChartColumn,
} from "lucide-react";
import { useEffect, useId, useRef, useState, type SubmitEvent } from "react";
import { ApiError } from "../api/client";
import { Popover } from "../shell/popover";
import { EmptyState, ErrorState, Loading, RefusalState } from "../shell/states";
import {
  folderRows,
  pinsQuery,
  refusalText,
  savedQuery,
  type SavedFolder,
  type SavedItem,
  useSavedActions,
} from "./queries";
import { NewFolder } from "./new-folder";
import { useUndoNotice } from "./undo";
import "./saved.css";

const route = getRouteApi("/shell/notree/saved");

/** The open folder and every folder beneath it. */
function inside(folders: readonly SavedFolder[], id: string): number {
  return (
    1 +
    folders
      .filter((each) => each.parent_id === id)
      .reduce((sum, each) => sum + inside(folders, each.id), 0)
  );
}

const KINDS: Record<SavedItem["kind"], [string, LucideIcon]> = {
  metric: ["Metric", ChartColumn],
  dataset: ["Dataset", Database],
  model: ["dbt model", Table2],
  page: ["Page", LayoutDashboard],
  report: ["Report", FileText],
  term: ["Term", BookOpen],
  source: ["Source", Database],
};

type Row = {
  kind: SavedItem["kind"];
  target: string;
  label: string;
  href: string | null;
  state: SavedItem["state"];
  folder_id?: string | null;
  created_at?: string;
};

/**
 * The Saved page (spec S1): the open folder alone, its sub-folders and items.
 * The folder tree is in the sidebar (`sidebar.tsx`). The URL holds the open
 * folder, which is `all`, `pinned` or a folder id.
 */
export default function SavedPage() {
  const cur = route.useSearch().folder ?? "all";
  const saved = useQuery(savedQuery);
  const pins = useQuery({ ...pinsQuery, enabled: cur === "pinned" });
  const notice = useUndoNotice();
  const refused = saved.error ?? (cur === "pinned" ? pins.error : null);
  if (refused instanceof ApiError && refused.status === 403)
    return <RefusalState error={refused} />;
  if (refused !== null)
    return (
      <ErrorState
        error={refused}
        retry={() => {
          void saved.refetch();
          if (cur === "pinned") void pins.refetch();
        }}
      />
    );
  if (saved.data === undefined) return <Loading what="your saved items" />;
  const { folders, items } = saved.data;
  const folder = folders.find((each) => each.id === cur);
  if (cur !== "all" && cur !== "pinned" && folder === undefined)
    return (
      <>
        <h1 className="page-title">Folder not found</h1>
        <p className="page-note">That folder was deleted or moved.</p>
        <Link to="/saved" className="mb-button mt-4">
          Open Saved
        </Link>
      </>
    );
  const title =
    cur === "all"
      ? "Saved"
      : cur === "pinned"
        ? "Pinned"
        : (folder?.name ?? "");
  const kids = folders.filter(
    (each) => each.parent_id === (cur === "all" ? null : cur),
  );
  const saving = cur === "all" ? items.length : (folder?.count ?? 0);
  // The root counts every folder; a folder counts only those below it.
  const deep = cur === "all" ? folders.length : inside(folders, cur) - 1;
  const plural = deep === 1 ? "folder" : "folders";
  const lede =
    cur === "pinned"
      ? "These sit on your home, in this order. Reorder them there."
      : saving === 0 && kids.length === 0
        ? null
        : kids.length === 0
          ? `${String(saving)} saved`
          : cur === "all"
            ? `${String(saving)} saved in ${String(deep)} ${plural}`
            : `${String(saving)} saved · ${String(deep)} ${plural} inside`;
  const rows: Row[] =
    cur === "pinned"
      ? (pins.data?.items ?? [])
          .filter((pin) => pin.kind !== "view")
          .map((pin) => ({ ...pin, kind: pin.kind as SavedItem["kind"] }))
      : cur === "all"
        ? items
        : items.filter((item) => item.folder_id === cur);
  const waiting = cur === "pinned" && pins.data === undefined;
  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="page-title wrap-anywhere">{title}</h1>
          {lede !== null && <p className="page-note">{lede}</p>}
        </div>
        {folder && (
          <div className="flex items-center gap-2">
            <NewFolder
              parent={folder}
              folders={folders}
              label="New folder inside"
            />
            <FolderMenu
              folder={folder}
              folders={folders}
              notice={notice.show}
            />
          </div>
        )}
      </div>
      <div className="mt-4 min-w-0">
        {waiting && <Loading what="your pins" />}
        {!waiting && kids.length + rows.length === 0 && (
          <EmptyState title={`Nothing in ${title} yet`}>
            {cur === "pinned"
              ? "Press P on a metric, a page or a dataset to pin it to your home."
              : cur === "all"
                ? "Only you see what you save. Press Save on a metric, a page or a dataset."
                : "Press Save on a metric, a page or a dataset and pick this folder."}
          </EmptyState>
        )}
        {!waiting && kids.length + rows.length > 0 && (
          <ul className="sv-list" aria-label={title}>
            {cur !== "pinned" &&
              kids.map((kid) => (
                <li key={kid.id} className="sv-row">
                  <span className="sv-ico">
                    <Folder size={16} aria-hidden="true" />
                  </span>
                  <span className="sv-text">
                    <Link
                      to="/saved"
                      search={{ folder: kid.id }}
                      className="font-medium text-ink"
                    >
                      {kid.name}
                    </Link>
                    <span className="sv-sub-line">
                      Folder · {kid.count} saved
                    </span>
                  </span>
                  <ChevronRight size={15} aria-hidden="true" />
                </li>
              ))}
            {rows.map((row) => (
              <ItemRow
                key={`${row.kind}:${row.target}`}
                row={row}
                cur={cur}
                folders={folders}
                notice={notice.show}
              />
            ))}
          </ul>
        )}
      </div>
      {notice.element}
    </>
  );
}

/** Rename or delete the open folder; deleting can be undone. */
function FolderMenu({
  folder,
  folders,
  notice,
}: {
  folder: SavedFolder;
  folders: readonly SavedFolder[];
  notice: (message: string, undo: () => Promise<unknown>) => void;
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  const field = useId();
  const navigate = route.useNavigate();
  const { folder: shown } = route.useSearch();
  const openFolder = useRef(shown);
  useEffect(() => {
    openFolder.current = shown;
  }, [shown]);
  const { renameFolder, deleteFolder, restoreFolder } = useSavedActions();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(folder.name);
  const parent = folders.find((each) => each.id === folder.parent_id);
  const rename = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (trimmed === "" || trimmed === folder.name) return;
    renameFolder.mutate(
      { id: folder.id, name: trimmed },
      {
        onSuccess: () => {
          setOpen(false);
        },
      },
    );
  };
  const remove = () => {
    deleteFolder.mutate(folder.id, {
      onSuccess: ({ undo }) => {
        setOpen(false);
        void navigate({
          search: parent ? { folder: parent.id } : {},
        });
        notice(`Deleted ${folder.name}`, async () => {
          const back = await restoreFolder.mutateAsync(undo);
          // The folder returns under a new id. Follow it when the person is still
          // where the delete left them or on the old id, and leave them if they went elsewhere.
          const now = openFolder.current;
          if (
            now === back.previous_id ||
            now === parent?.id ||
            (parent === undefined && now === undefined)
          )
            void navigate({ search: { folder: back.folder.id } });
        });
      },
    });
  };
  const failed = renameFolder.error ?? deleteFolder.error;
  return (
    <>
      <button
        ref={anchor}
        type="button"
        className="icon-button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Options for ${folder.name}`}
        title="Rename or delete"
        onClick={() => {
          renameFolder.reset();
          deleteFolder.reset();
          setName(folder.name);
          setOpen(!open);
        }}
      >
        <MoreHorizontal size={15} aria-hidden="true" />
      </button>
      <Popover
        anchor={anchor}
        open={open}
        title={folder.name}
        onClose={() => {
          setOpen(false);
        }}
      >
        <form className="sv-new" onSubmit={rename}>
          <label className="sr-only" htmlFor={field}>
            Folder name
          </label>
          <input
            id={field}
            className="field"
            maxLength={60}
            autoComplete="off"
            value={name}
            onChange={(event) => {
              setName(event.target.value);
            }}
          />
          <button type="submit" className="mb-button primary">
            Rename
          </button>
        </form>
        <button
          type="button"
          className="opt-row"
          disabled={deleteFolder.isPending}
          onClick={remove}
        >
          <X size={15} aria-hidden="true" />
          <span>
            Delete folder
            <span className="sv-sub">
              Its {folder.count} saved items move to{" "}
              {parent?.name ?? "All saved"}
            </span>
          </span>
        </button>
        {failed !== null && (
          <p className="sv-note" role="alert">
            {refusalText(failed, "That could not be changed.")}
          </p>
        )}
      </Popover>
    </>
  );
}

function ItemRow({
  row,
  cur,
  folders,
  notice,
}: {
  row: Row;
  cur: string;
  folders: readonly SavedFolder[];
  notice: (message: string, undo: () => Promise<unknown>) => void;
}) {
  const [kindLabel, Icon] = KINDS[row.kind];
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const { file, unfile } = useSavedActions();
  const placed = folders.find((each) => each.id === row.folder_id);
  const ref = { kind: row.kind, target: row.target };
  const pinnedView = cur === "pinned";
  const moveTo = (folder: SavedFolder) => {
    const before = row.folder_id ?? null;
    file.mutate(
      { ...ref, folder: folder.id },
      {
        onSuccess: () => {
          setOpen(false);
          notice(`Moved ${row.label} to ${folder.name}`, () =>
            file.mutateAsync({ ...ref, folder: before }),
          );
        },
      },
    );
  };
  const remove = () => {
    const before = row.folder_id ?? null;
    unfile.mutate(ref, {
      onSuccess: () => {
        setOpen(false);
        notice(`Removed ${row.label} from ${placed?.name ?? "Saved"}`, () =>
          file.mutateAsync({ ...ref, folder: before }),
        );
      },
    });
  };
  const failed = file.error ?? unfile.error;
  if (row.state === "moved_or_removed")
    return (
      <li className="sv-row">
        <span className="sv-ico">
          <AlertTriangle size={16} aria-hidden="true" />
        </span>
        <span className="sv-text">
          <strong>Moved or removed</strong>
          <span className="sv-sub-line">
            {row.target} is no longer in the catalog.
          </span>
        </span>
        {!pinnedView && (
          <button type="button" className="mb-button" onClick={remove}>
            Remove
          </button>
        )}
      </li>
    );
  return (
    <li className="sv-row">
      <span className="sv-ico">
        <Icon size={16} aria-hidden="true" />
      </span>
      <span className="sv-text">
        {row.href === null ? (
          <span className="font-medium">{row.label}</span>
        ) : (
          <Link to={row.href} className="font-medium text-ink">
            {row.label}
          </Link>
        )}
        <span className="sv-sub-line">{kindLabel}</span>
      </span>
      {cur === "all" && placed !== undefined && (
        <Link to="/saved" search={{ folder: placed.id }} className="sv-where">
          <Folder size={12} aria-hidden="true" />
          {placed.name}
        </Link>
      )}
      {!pinnedView && (
        <>
          <button
            ref={anchor}
            type="button"
            className="icon-button sv-more"
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-label={`Options for ${row.label}`}
            title="Move or remove"
            onClick={() => {
              file.reset();
              unfile.reset();
              setOpen(!open);
            }}
          >
            <MoreHorizontal size={15} aria-hidden="true" />
          </button>
          <Popover
            anchor={anchor}
            open={open}
            title={row.label}
            onClose={() => {
              setOpen(false);
            }}
          >
            <p className="sv-head">Move to</p>
            {folderRows(folders).map(({ folder, depth }) => (
              <button
                key={folder.id}
                type="button"
                className="opt-row sv-opt"
                data-depth={depth}
                aria-pressed={row.folder_id === folder.id}
                onClick={() => {
                  if (row.folder_id !== folder.id) moveTo(folder);
                }}
              >
                <Folder size={15} aria-hidden="true" />
                <span className="truncate">{folder.name}</span>
              </button>
            ))}
            <button type="button" className="opt-row" onClick={remove}>
              <X size={15} aria-hidden="true" />
              <span>Remove from Saved</span>
            </button>
            {failed !== null && (
              <p className="sv-note" role="alert">
                {refusalText(failed, "That could not be changed.")}
              </p>
            )}
          </Popover>
        </>
      )}
    </li>
  );
}
