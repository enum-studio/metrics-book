import { Link, type LinkOptions, useNavigate } from "@tanstack/react-router";
import { ChevronRight, Folder, type LucideIcon } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import { useOpenFolders } from "./open-folders";
import { NAV_HEADING, NAV_ROW } from "./tree";

/**
 * A sidebar section holding a nested tree of places, each with its own
 * address (navigation spec N10): dbt models' folders, Saved's folders. It
 * shows below Resources while its section is open; the page shows the open
 * node alone.
 */

/** One folder in the tree. */
export type SidebarFolder = {
  /** Unique and `/`-separated: `models/staging/shop`. */
  path: string;
  name: string;
  /** Shown at the row's end, never clipped. */
  count?: number;
  /** How many folders it holds; more than none makes it expandable. */
  folders: number;
  /** A dot for something below that needs attention. */
  flagged?: boolean;
  /** What a screen reader hears; defaults to the name and the count. */
  label?: string;
  icon?: LucideIcon;
  /** False keeps it its own row even when it holds one folder and nothing else. */
  foldable?: boolean;
};

/** One folder's children: its folders, and how many items sit in it directly. */
export type FolderLevel = {
  folders: readonly SidebarFolder[];
  items: number;
};

/** Loads one folder's children; `""` is the root. Called as a hook for every folder shown. */
export type UseFolderLevel = (
  path: string,
  enabled: boolean,
) => { data: FolderLevel | undefined; isError: boolean };

const ROW = `${NAV_ROW} min-w-0 flex-1 aria-[current=location]:bg-nav-highlight aria-[current=location]:font-medium aria-[current=location]:text-ink`;

/** Every folder from the root down to `path`: `a`, `a/b`, `a/b/c`. */
export function ancestors(path: string) {
  const parts = path.split("/").filter(Boolean);
  return parts.map((_, index) => parts.slice(0, index + 1).join("/"));
}

/** An entry above the tree, such as Overview or All saved, styled as a row. */
export function SidebarLink({
  icon: Icon,
  label,
  link,
  current,
}: {
  icon: LucideIcon;
  label: string;
  link: LinkOptions;
  current: boolean;
}) {
  return (
    <Link
      {...link}
      className={ROW}
      aria-current={current ? "page" : undefined}
      // Link sets aria-current itself when it matches, and a link without
      // a folder matches every folder's address; only an exact match may.
      activeOptions={{ exact: true }}
      activeProps={{}}
    >
      <Icon size={15} aria-hidden="true" className="shrink-0" />
      <span className="min-w-0 flex-1 truncate">{label}</span>
    </Link>
  );
}

type Shared = {
  useLevel: UseFolderLevel;
  link: (path: string) => LinkOptions;
  current: string;
  mark: "page" | "location";
  foldChains: boolean;
  open: ReadonlySet<string>;
  toggle: (path: string, open: boolean) => void;
  tabbable: string | undefined;
};

/**
 * The tree, loaded one folder at a time as the reader opens it. A chain of
 * folders that each hold one folder and nothing else is one row,
 * `models/templates/ecommerce`. The current folder's ancestors are open, the
 * row is marked (`page` on the folder's own page, `location` on a page inside
 * it) and scrolls into view. Arrow keys move, open and close; Enter opens.
 */
export function SidebarFolders({
  label,
  heading,
  treeLabel,
  top,
  footer,
  useLevel,
  link,
  current,
  mark = "page",
  foldChains = true,
  openKey,
  firstOpen = [],
}: {
  label: string;
  heading: string;
  treeLabel: string;
  top?: ReactNode;
  footer?: ReactNode;
  useLevel: UseFolderLevel;
  link: (path: string) => LinkOptions;
  current: string;
  mark?: "page" | "location";
  /** False keeps every folder its own row, as Saved's are the reader's own. */
  foldChains?: boolean;
  /** The localStorage key remembering which folders the reader opened. */
  openKey: string;
  firstOpen?: readonly string[];
}) {
  const root = useLevel("", true);
  const [stored, setStored] = useOpenFolders(openKey, firstOpen);
  const open = new Set([...stored, ...ancestors(current).slice(0, -1)]);
  if (mark === "location" && current !== "") open.add(current);
  const [focused, setFocused] = useState<string>();
  const navigate = useNavigate();

  const onKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    const items = [
      ...event.currentTarget.querySelectorAll<HTMLElement>("[role=treeitem]"),
    ];
    const at = items.findLastIndex((item) =>
      item.contains(document.activeElement),
    );
    const item = items[at];
    const path = item?.dataset.path;
    const expandable = item?.getAttribute("aria-expanded") !== null;
    const isOpen = item?.getAttribute("aria-expanded") === "true";
    const keys: Record<string, () => void> = {
      ArrowDown: () => items[at + 1]?.focus(),
      ArrowUp: () => items[at - 1]?.focus(),
      Home: () => items[0]?.focus(),
      End: () => items.at(-1)?.focus(),
      ArrowRight: () => {
        if (item === undefined || path === undefined || !expandable) return;
        if (isOpen)
          item
            .querySelector<HTMLElement>("[role=group] [role=treeitem]")
            ?.focus();
        else setStored(path, true);
      },
      ArrowLeft: () => {
        if (path !== undefined && isOpen) setStored(path, false);
        else
          item?.parentElement?.closest<HTMLElement>("[role=treeitem]")?.focus();
      },
      Enter: () => {
        if (path !== undefined) void navigate(link(path));
      },
    };
    const action = keys[event.key];
    if (action === undefined) return;
    event.preventDefault();
    action();
  };

  const tabbable = focused ?? current;
  return (
    <nav aria-label={label}>
      <p className={NAV_HEADING}>{heading}</p>
      {top}
      {root.isError ? (
        <p role="status" className="px-2 py-1 text-meta text-worse">
          The {treeLabel.toLowerCase()} could not load.
        </p>
      ) : root.data === undefined ? (
        <p role="status" className="px-2 py-1 text-meta text-ink-muted">
          Loading {treeLabel.toLowerCase()}…
        </p>
      ) : (
        <ul
          role="tree"
          aria-label={treeLabel}
          className="flex flex-col gap-px"
          onKeyDown={onKeyDown}
          onFocus={(event) => {
            setFocused(event.target.dataset.path);
          }}
        >
          {root.data.folders.map((folder) => (
            <Branch
              key={folder.path}
              folder={folder}
              prefix=""
              depth={1}
              useLevel={useLevel}
              link={link}
              current={current}
              mark={mark}
              foldChains={foldChains}
              open={open}
              toggle={setStored}
              tabbable={
                tabbable === "" ? root.data?.folders[0]?.path : tabbable
              }
            />
          ))}
        </ul>
      )}
      {footer}
    </nav>
  );
}

type BranchProps = Shared & {
  folder: SidebarFolder;
  /** The folded folders above this one, shown in its row: `models/templates/`. */
  prefix: string;
  depth: number;
};

/** A folder holding one folder and nothing else folds into its child's row. */
function Branch(props: BranchProps) {
  const { folder, prefix, useLevel } = props;
  const chain =
    props.foldChains && folder.folders === 1 && folder.foldable !== false;
  const inside = useLevel(folder.path, chain);
  const only = inside.data?.folders[0];
  if (
    chain &&
    only !== undefined &&
    inside.data?.folders.length === 1 &&
    inside.data.items === 0
  )
    return (
      <Branch {...props} folder={only} prefix={`${prefix}${folder.name}/`} />
    );
  return <FolderRow {...props} />;
}

function FolderRow({
  folder,
  prefix,
  depth,
  useLevel,
  link,
  current,
  mark,
  foldChains,
  open,
  toggle,
  tabbable,
}: BranchProps) {
  const expandable = folder.folders > 0;
  const isOpen = expandable && open.has(folder.path);
  const isCurrent = folder.path === current;
  const Icon = folder.icon ?? Folder;
  const name = `${prefix}${folder.name}`;
  const row = useRef<HTMLLIElement>(null);
  // The sidebar's own pages may load after this row; keep the row in view
  // while the content above it settles, until the reader scrolls.
  useEffect(() => {
    const element = row.current;
    if (!isCurrent || element === null) return;
    const reveal = () => {
      element.scrollIntoView({ block: "nearest" });
    };
    reveal();
    const box = element.closest(".thin-scroll");
    if (box === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(reveal);
    for (const child of box.children) observer.observe(child);
    const stop = () => {
      observer.disconnect();
    };
    box.addEventListener("wheel", stop, { once: true });
    box.addEventListener("touchstart", stop, { once: true });
    const timer = setTimeout(stop, 3000);
    return () => {
      stop();
      clearTimeout(timer);
      box.removeEventListener("wheel", stop);
      box.removeEventListener("touchstart", stop);
    };
  }, [isCurrent]);
  return (
    <li
      ref={row}
      role="treeitem"
      aria-level={depth}
      aria-expanded={expandable ? isOpen : undefined}
      aria-selected={isCurrent}
      aria-label={
        folder.label ??
        (folder.count === undefined
          ? name
          : `${name}, ${String(folder.count)} items`)
      }
      data-path={folder.path}
      tabIndex={folder.path === tabbable ? 0 : -1}
      className="outline-none [&:focus-visible>div>a]:ring-2 [&:focus-visible>div>a]:ring-accent"
    >
      <div className="flex min-w-0 items-center">
        {expandable ? (
          <button
            type="button"
            tabIndex={-1}
            aria-hidden="true"
            className="grid w-5 shrink-0 cursor-pointer place-items-center self-stretch text-ink-muted"
            onClick={() => {
              toggle(folder.path, !isOpen);
            }}
          >
            <ChevronRight
              size={13}
              className={`motion-safe:transition-transform ${isOpen ? "rotate-90" : ""}`}
            />
          </button>
        ) : (
          <span className="w-5 shrink-0" aria-hidden="true" />
        )}
        <Link
          {...link(folder.path)}
          tabIndex={-1}
          aria-current={isCurrent ? mark : undefined}
          activeProps={{}}
          className={`${ROW} gap-2 pl-1`}
          title={folder.path}
          onClick={() => {
            if (expandable && !isOpen) toggle(folder.path, true);
          }}
        >
          <Icon size={15} aria-hidden="true" className="shrink-0" />
          <span
            className={`min-w-0 flex-1 truncate text-meta ${foldChains ? "font-mono" : ""}`}
          >
            {name}
          </span>
          {folder.flagged === true && (
            <span
              className="size-1.75 shrink-0 rounded-full bg-worse"
              data-flagged=""
              aria-hidden="true"
            />
          )}
          {folder.count !== undefined && (
            <span
              className="shrink-0 text-meta text-ink-muted look-numbers tabular-nums"
              aria-hidden="true"
            >
              {folder.count}
            </span>
          )}
        </Link>
      </div>
      {isOpen && (
        <Children
          path={folder.path}
          depth={depth + 1}
          useLevel={useLevel}
          link={link}
          current={current}
          mark={mark}
          foldChains={foldChains}
          open={open}
          toggle={toggle}
          tabbable={tabbable}
        />
      )}
    </li>
  );
}

function Children({
  path,
  depth,
  ...rest
}: Shared & { path: string; depth: number }) {
  const level = rest.useLevel(path, true);
  return (
    <ul
      role="group"
      className="mt-px ml-2.5 flex flex-col gap-px border-l border-border pl-1"
    >
      {level.data === undefined ? (
        <li role="none">
          <span
            role="status"
            className="block px-2 py-1 text-meta text-ink-muted"
          >
            {level.isError ? "Could not load." : "Loading…"}
          </span>
        </li>
      ) : (
        level.data.folders.map((child) => (
          <Branch
            key={child.path}
            folder={child}
            prefix=""
            depth={depth}
            {...rest}
          />
        ))
      )}
    </ul>
  );
}
