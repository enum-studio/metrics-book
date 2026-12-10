import { useQuery } from "@tanstack/react-query";
import { Link, useLocation } from "@tanstack/react-router";
import { ChevronRight, Folder, FolderPlus, TriangleAlert } from "lucide-react";
import { useId } from "react";
import { useRailPreference } from "../pages/rail";
import { NewFolder } from "../saved/new-folder";
import { savedQuery, type SavedFolder, type SavedItem } from "../saved/queries";
import { meQuery } from "../shell/theme";
import { NAV_HEADING, NAV_ROW } from "../shell/tree";
import { useSectionOn } from "../shell/ui";
import { useViewing } from "../shell/viewing";
import { KINDS, foldersIn, itemsIn } from "./order";
import { SPACE_TITLE } from "./title";

/**
 * Whether the sidebar offers this reader their own space in place of All
 * teams: a signed-in person on their own account, with the space served.
 */
export function useOwnSpace() {
  const me = useQuery(meQuery);
  const on = useSectionOn("saved");
  const viewing = useViewing();
  return me.data?.kind === "person" && on && viewing.data === null;
}

const rowClass = (compact: boolean) =>
  `${NAV_ROW} flex-1 aria-[current=true]:font-medium aria-[current=true]:text-ink ${compact ? "justify-center aria-[current=true]:bg-sunken" : "nav-item"}`;

/**
 * One row of a section: a page or report opens itself; a block, which draws
 * only in the space, opens its section there; a sub-section opens itself.
 */
function Row({
  label,
  icon: Icon,
  compact,
  current,
  to,
  folder,
}: {
  label: string;
  icon: (typeof KINDS)[SavedItem["kind"]][1];
  compact: boolean;
  current: boolean;
  to: string;
  folder?: string;
}) {
  return (
    <li className="flex items-center">
      <Link
        to={to}
        search={folder === undefined ? undefined : { folder }}
        title={compact ? label : undefined}
        className={rowClass(compact)}
        aria-current={current ? "page" : undefined}
        activeProps={{}}
      >
        <Icon
          size={16}
          strokeWidth={1.75}
          aria-hidden="true"
          className="shrink-0"
        />
        <span className={compact ? "sr-only" : "min-w-0 flex-1 truncate"}>
          {label}
        </span>
      </Link>
    </li>
  );
}

/** A section of the space drawn like a group of pages: a heading that folds. */
function SectionGroup({
  folder,
  name,
  folders,
  items,
  compact,
  first,
  viewer,
}: {
  folder: SavedFolder | null;
  name: string;
  folders: readonly SavedFolder[];
  items: readonly SavedItem[];
  compact: boolean;
  first: boolean;
  viewer: string;
}) {
  const lists = useId();
  const { path, open } = useLocation({
    select: (location) => ({
      path: location.pathname.replace(/\/$/u, ""),
      open: (location.search as { folder?: unknown }).folder,
    }),
  });
  const [collapsed, setCollapsed] = useRailPreference(
    `space:${viewer}:${folder?.id ?? "loose"}`,
  );
  const expanded = compact || collapsed !== "closed";
  const id = folder?.id ?? null;
  const inSpace = path === "/saved";
  return (
    <section
      aria-label={name}
      className={
        compact && !first ? "mt-1.5 border-t border-border pt-3" : undefined
      }
    >
      {!compact && (
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={lists}
          className={`${NAV_HEADING} flex w-full cursor-pointer items-center justify-between gap-2 rounded-nav-item text-left hover:text-ink pointer-coarse:min-h-(--tap) ${first ? "pt-0" : ""}`}
          onClick={() => {
            setCollapsed(expanded ? "closed" : "");
          }}
        >
          <span className="min-w-0 truncate">{name}</span>
          <ChevronRight
            size={14}
            strokeWidth={1.75}
            aria-hidden="true"
            className={expanded ? "shrink-0 rotate-90" : "shrink-0"}
          />
        </button>
      )}
      <ul
        id={lists}
        hidden={!expanded}
        className={expanded ? "flex flex-col" : undefined}
      >
        {expanded && (
          <>
            {itemsIn(items, id).map((item) => {
              // One the person may no longer open opens its section, where
              // its card says so and offers Remove.
              const icon =
                item.state === "ok" ? KINDS[item.kind][1] : TriangleAlert;
              // A block draws only in the space, so it opens its section.
              if (item.kind === "block" || item.href === null)
                return (
                  <Row
                    key={`${item.kind}:${item.target}`}
                    label={item.label}
                    icon={icon}
                    compact={compact}
                    current={false}
                    to="/saved"
                    folder={id ?? undefined}
                  />
                );
              return (
                <Row
                  key={`${item.kind}:${item.target}`}
                  label={item.label}
                  icon={icon}
                  compact={compact}
                  current={path === item.href.split("?")[0]}
                  to={item.href}
                />
              );
            })}
            {id !== null &&
              foldersIn(folders, id).map((sub) => (
                <Row
                  key={sub.id}
                  label={sub.name}
                  icon={Folder}
                  compact={compact}
                  current={inSpace && open === sub.id}
                  to="/saved"
                  folder={sub.id}
                />
              ))}
            {id !== null &&
              itemsIn(items, id).length === 0 &&
              foldersIn(folders, id).length === 0 && (
                <li className="flex items-center">
                  <Link
                    to="/saved"
                    search={{ folder: id }}
                    title={compact ? `${name}: empty` : undefined}
                    className={`${rowClass(compact)} text-ink-muted`}
                    aria-current={inSpace && open === id ? "page" : undefined}
                    activeProps={{}}
                  >
                    <Folder
                      size={16}
                      strokeWidth={1.75}
                      aria-hidden="true"
                      className="shrink-0"
                    />
                    <span
                      className={
                        compact ? "sr-only" : "min-w-0 flex-1 truncate"
                      }
                    >
                      Empty
                    </span>
                  </Link>
                </li>
              )}
          </>
        )}
      </ul>
    </section>
  );
}

/**
 * Your space in the sidebar, in place of the groups for all teams: each of
 * the person's sections drawn like a group of pages, in their order, with
 * what sits in no section after them and a New section row last.
 */
export function SpaceGroups({
  compact,
  viewer,
}: {
  compact: boolean;
  viewer: string;
}) {
  const saved = useQuery(savedQuery);
  const folders = saved.data?.folders ?? [];
  const items = saved.data?.items ?? [];
  const top = foldersIn(folders, null);
  const loose = itemsIn(items, null);
  return (
    <nav
      aria-label={SPACE_TITLE}
      className={
        compact ? "mb-1.5 space-y-1 border-b border-border pb-3" : "mb-2"
      }
    >
      {top.map((folder, index) => (
        <SectionGroup
          key={folder.id}
          folder={folder}
          name={folder.name}
          folders={folders}
          items={items}
          compact={compact}
          first={index === 0}
          viewer={viewer}
        />
      ))}
      {loose.length > 0 && (
        <SectionGroup
          folder={null}
          name="Not in a section"
          folders={folders}
          items={items}
          compact={compact}
          first={top.length === 0}
          viewer={viewer}
        />
      )}
      {!compact && saved.isSuccess && (
        <NewFolder
          parent={null}
          folders={folders}
          label="New section"
          className={`${NAV_ROW} nav-item w-full text-ink-muted hover:text-ink`}
          icon={FolderPlus}
        />
      )}
    </nav>
  );
}
