import { useQuery } from "@tanstack/react-query";
import {
  Link,
  type LinkOptions,
  linkOptions,
  useLocation,
  useParams,
} from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import {
  type Dispatch,
  type KeyboardEvent,
  type SetStateAction,
  useEffect,
  useRef,
  useState,
} from "react";
import { byTier } from "@metrics-book/charts";
import { treeQuery, type Tree } from "../api/catalog";
import { type Domain, nestedDomains, REST } from "../catalog/folders";
import { termFolders, title } from "../catalog/terms/data";
import { reportsQuery, type Report } from "../reports/data";
import { Loading } from "./states";
import { sentence } from "./text";

export { byTier };

type Leaf = { key: string; label: string; link: LinkOptions };
type Group = {
  key: string;
  label: string;
  groups: Group[];
  leaves: Leaf[];
};
type Opened = [
  Record<string, boolean>,
  Dispatch<SetStateAction<Record<string, boolean>>>,
];
/** What a tree starts with: folders, rows outside any folder, or both. */
type Level = Pick<Group, "groups" | "leaves">;
type Term = Tree["terms"][number];

// `nav-row` lets the look's nav_item style fill the current row (navigation.css).
export const NAV_ROW =
  "nav-row flex min-h-8 items-center gap-2.5 rounded-nav-item px-2 py-1 leading-snug text-ink-secondary hover:bg-state-hover hover:text-ink aria-[current=page]:bg-nav-highlight aria-[current=page]:font-medium aria-[current=page]:text-ink pointer-coarse:min-h-(--tap)";
export const NAV_HEADING =
  "navigation-heading look-label px-2 pt-4 pb-1 text-meta font-medium text-ink-muted";

const domainGroup = ({ key, label, domains, items }: Domain): Group => ({
  key,
  label,
  groups: domains.map(domainGroup),
  leaves: items.map(({ dataset, name, label: metricLabel }) => ({
    key: `metric:${dataset}/${name}`,
    label: metricLabel ?? sentence(name),
    link: linkOptions({
      to: "/catalog/metrics/$dataset/$metric",
      params: { dataset, metric: name },
    }),
  })),
});

/** A term's folders, named and ordered as the Terms page lists them. */
const termGroup = ({ key, label, domains, items }: Domain<Term>): Group => ({
  // Apart from the metrics' folder of the same domain, which opens on its own.
  key: `terms:${key}`,
  label,
  groups: domains.map(termGroup),
  // By id: a name may belong to more than one term, an id to one.
  leaves: items.map((term) => ({
    key: `term:${term.id}`,
    label: title(term),
    link: linkOptions({
      to: "/catalog/terms/$name",
      params: { name: term.id },
    }),
  })),
});

/** When nothing names a folder, the rows stand alone, as on the section's page. */
const inFolders = <Item,>(
  domains: Domain<Item>[],
  group: (domain: Domain<Item>) => Group,
): Level => {
  const [only] = domains;
  return domains.length === 1 && only?.key === REST
    ? group(only)
    : { groups: domains.map(group), leaves: [] };
};

/** The sections of the catalog whose side panel reads the catalog's tree. */
const PANELS = {
  metrics: {
    label: "Metrics",
    level: (tree: Tree) => inFolders(nestedDomains(tree.domains), domainGroup),
  },
  datasets: {
    label: "Datasets",
    level: (tree: Tree): Level => ({
      groups: [],
      leaves: tree.datasets.map(({ name, label }) => ({
        key: `dataset:${name}`,
        label: label ?? sentence(name),
        link: linkOptions({ to: "/catalog/datasets/$name", params: { name } }),
      })),
    }),
  },
  terms: {
    label: "Terms",
    level: (tree: Tree) => inFolders(termFolders(tree.terms), termGroup),
  },
} satisfies Record<string, { label: string; level: (tree: Tree) => Level }>;

/** The reports the caller may open, by folder, in the overview's order. */
function reportGroups(reports: readonly Report[]): Group[] {
  const folders = [
    ...new Map(
      reports.map((report) => [report.folder.path, report.folder]),
    ).values(),
  ].sort((a, b) => a.order - b.order || a.label.localeCompare(b.label));
  return folders.map((folder) => ({
    key: `folder:${folder.path}`,
    label: folder.label,
    groups: [],
    leaves: reports
      .filter((report) => report.folder.path === folder.path)
      .sort(
        (a, b) =>
          (a.order ?? Infinity) - (b.order ?? Infinity) ||
          a.label.localeCompare(b.label),
      )
      .map((report) => ({
        key: `report:${report.path}`,
        label: report.label,
        link: linkOptions({
          to: "/reports/$",
          params: { _splat: report.path },
        }),
      })),
  }));
}

/** The catalog node the current route shows, as a leaf key, or undefined off a node's page. */
function useCurrentNode() {
  const { dataset, metric, name } = useParams({ strict: false });
  const path = useLocation({ select: (location) => location.pathname });
  if (dataset !== undefined && metric !== undefined)
    return `metric:${dataset}/${metric}`;
  if (name === undefined) return undefined;
  return `${path.startsWith("/catalog/terms/") ? "term" : "dataset"}:${name}`;
}

/** The groups from the outermost to the one holding a leaf, or nothing when no group does. */
function holdersOf(groups: Group[], leaf: string | undefined): string[] {
  for (const group of groups) {
    if (group.leaves.some(({ key }) => key === leaf)) return [group.key];
    const below = holdersOf(group.groups, leaf);
    if (below.length > 0) return [group.key, ...below];
  }
  return [];
}

const allGroups = (groups: Group[]): Group[] =>
  groups.flatMap((group) => [group, ...allGroups(group.groups)]);

const leafCount = (group: Group): number =>
  group.groups.reduce(
    (total, each) => total + leafCount(each),
    group.leaves.length,
  );

/**
 * The tree in a section's left column, after Power BI Metrics Book's catalog
 * sidebar: a WAI-ARIA tree, so arrow keys move, open and close, and Enter opens
 * a group or follows a link. The groups holding the current node open, and the
 * node is marked.
 */
function SectionTree({
  label,
  shown,
  current,
  opened: [toggled, setToggled],
}: {
  label: string;
  shown: Level;
  current: string | undefined;
  /** The groups the reader opened or closed, by key. */
  opened: Opened;
}) {
  const [focused, setFocused] = useState<string>();
  const root = useRef<HTMLUListElement>(null);
  const holders = holdersOf(shown.groups, current);
  const holderPath = holders.join("\0");
  useEffect(() => {
    if (holderPath)
      setToggled((now) => ({
        ...now,
        ...Object.fromEntries(holderPath.split("\0").map((key) => [key, true])),
      }));
    root.current
      ?.querySelector("[aria-current=page]")
      ?.scrollIntoView({ block: "nearest" });
  }, [current, holderPath]);
  const isOpen = (group: Group) =>
    toggled[group.key] ?? holders.includes(group.key);
  const toggle = (group: Group, open = !isOpen(group)) => {
    setToggled((now) => ({ ...now, [group.key]: open }));
  };
  const visibleKeys = ({ groups, leaves }: Level): string[] => [
    ...groups.flatMap((group) => [
      group.key,
      ...(isOpen(group) ? visibleKeys(group) : []),
    ]),
    ...leaves.map((leaf) => leaf.key),
  ];
  const visible = visibleKeys(shown);
  // The one item Tab reaches: the last focused, else the current node, else the first.
  const active = [focused, current].find((key) => visible.includes(key ?? ""));
  const reachable = (key: string) => (key === (active ?? visible[0]) ? 0 : -1);

  const onKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    const items = [
      ...event.currentTarget.querySelectorAll<HTMLElement>("[role=treeitem]"),
    ];
    // The innermost item: a group's item holds what is inside it.
    const at = items.findLastIndex((item) =>
      item.contains(document.activeElement),
    );
    const item = items[at];
    const group = allGroups(shown.groups).find(
      (each) => each.key === item?.dataset.key,
    );
    const keys: Record<string, () => void> = {
      ArrowDown: () => items[at + 1]?.focus(),
      ArrowUp: () => items[at - 1]?.focus(),
      ArrowRight: () => {
        if (group === undefined) return;
        if (isOpen(group))
          item?.querySelector<HTMLElement>("[role=treeitem]")?.focus();
        else toggle(group, true);
      },
      ArrowLeft: () => {
        if (group !== undefined && isOpen(group)) toggle(group, false);
        else
          item?.parentElement?.closest<HTMLElement>("[role=treeitem]")?.focus();
      },
      Enter: () => {
        if (group === undefined) item?.click();
        else toggle(group);
      },
    };
    const action = keys[event.key];
    if (action === undefined) return;
    event.preventDefault();
    action();
  };

  const row = (leaf: Leaf) => (
    <li key={leaf.key} role="none">
      <Link
        {...leaf.link}
        activeOptions={{ exact: true }}
        activeProps={{}}
        role="treeitem"
        title={leaf.label}
        data-key={leaf.key}
        tabIndex={reachable(leaf.key)}
        aria-current={leaf.key === current ? "page" : undefined}
        className={`${NAV_ROW} outline-none focus-visible:ring-2 focus-visible:ring-accent`}
      >
        <span className="truncate">{leaf.label}</span>
      </Link>
    </li>
  );

  const branch = (group: Group) => {
    return (
      <li
        key={group.key}
        role="treeitem"
        aria-expanded={isOpen(group)}
        aria-label={group.label}
        data-key={group.key}
        tabIndex={reachable(group.key)}
        className="outline-none [&:focus-visible>[data-row]]:ring-2 [&:focus-visible>[data-row]]:ring-accent"
      >
        <span
          data-row
          className={`${NAV_ROW} cursor-pointer select-none`}
          onClick={() => {
            toggle(group);
          }}
        >
          <ChevronRight
            size={14}
            aria-hidden="true"
            className={`shrink-0 text-ink-muted motion-safe:transition-transform ${isOpen(group) ? "rotate-90" : ""}`}
          />
          <span className="min-w-0 flex-1 truncate">{group.label}</span>
          <span
            aria-hidden="true"
            className="text-meta text-ink-muted look-numbers tabular-nums"
          >
            {leafCount(group)}
          </span>
        </span>
        {isOpen(group) && (
          <ul
            role="group"
            className="mt-px mb-1 ml-3.75 flex flex-col gap-px border-l border-border pl-1.5"
          >
            {group.groups.map(branch)}
            {group.leaves.map(row)}
          </ul>
        )}
      </li>
    );
  };

  return (
    <ul
      ref={root}
      role="tree"
      aria-label={label}
      className="flex flex-col gap-px"
      onKeyDown={onKeyDown}
      onFocus={(event) => {
        setFocused(event.target.dataset.key);
      }}
    >
      {shown.groups.map(branch)}
      {shown.leaves.map(row)}
    </ul>
  );
}

/**
 * The open section's own list, and no other's: the main list above it already
 * links to every section. dbt models, Data sources and Reverse ETL have panels
 * of their own (nav.tsx).
 */
export function CatalogTree({ section }: { section: keyof typeof PANELS }) {
  const tree = useQuery(treeQuery);
  const current = useCurrentNode();
  // Kept here, so a folder is still open on the way back from another section.
  const opened = useState<Record<string, boolean>>({});
  // A failed background refetch keeps the tree already drawn.
  if (tree.data === undefined)
    return tree.error === null ? (
      <Loading what="the catalog" />
    ) : (
      <PanelUnavailable />
    );
  const { label, level } = PANELS[section];
  const shown = level(tree.data);
  const empty = shown.groups.length + shown.leaves.length === 0;
  // An empty list leaves the panel out; the page says there are none. A list
  // cut short may have lost them all, so it still says that.
  if (empty && !tree.data.truncated) return null;
  return (
    <nav aria-label={`${label} navigation`}>
      <p className={NAV_HEADING}>
        {shown.groups.length > 0 ? "Folders" : label}
      </p>
      {!empty && (
        <SectionTree
          key={section}
          label={label}
          shown={shown}
          current={current}
          opened={opened}
        />
      )}
      {tree.data.truncated && (
        <p className="px-2 pt-2 text-meta text-ink-muted">
          Not everything is listed here. Use search to find the rest.
        </p>
      )}
    </nav>
  );
}

/** A list the sidebar cannot read: the page beside it says what went wrong. */
function PanelUnavailable() {
  return (
    <p data-panel-unavailable className="px-2 text-meta text-ink-muted">
      Not available right now
    </p>
  );
}

/** The reports' own navigation: every folder and report, inside Reports only. */
export function ReportsTree() {
  const reports = useQuery(reportsQuery);
  const { _splat: path = "" } = useParams({ strict: false });
  const opened = useState<Record<string, boolean>>({});
  if (reports.data === undefined)
    return reports.error === null ? (
      <Loading what="reports" />
    ) : (
      <PanelUnavailable />
    );
  return (
    <nav aria-label="Reports">
      <SectionTree
        label="Reports"
        shown={{ groups: reportGroups(reports.data), leaves: [] }}
        current={`report:${path}`}
        opened={opened}
      />
    </nav>
  );
}
