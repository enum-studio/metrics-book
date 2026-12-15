import { useQuery } from "@tanstack/react-query";
import {
  Link,
  type LinkOptions,
  linkOptions,
  useLocation,
  useParams,
} from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { byTier } from "@metrics-book/charts";
import { treeQuery, type Tree } from "../api/catalog";
import {
  directoryQuery,
  folderTree,
  filename,
  type Folder,
  type Model,
} from "../catalog/models/directory";
import { reportsQuery, type Report } from "../reports/data";
import { ErrorState, Loading } from "./states";
import { sentence } from "./text";

export { byTier };

type Leaf = { key: string; label: string; link: LinkOptions };
type Group = {
  key: string;
  label: string;
  groups: Group[];
  leaves: Leaf[];
  status?: string;
};
type Metric = Tree["domains"][number]["metrics"][number];
/** A folder of the catalog, with the metrics or the terms directly in it. */
export type Domain<Item = Metric> = {
  key: string;
  label: string;
  domains: Domain<Item>[];
  items: Item[];
};

// `nav-row` lets the look's nav_item style fill the current row (navigation.css).
export const NAV_ROW =
  "nav-row flex min-h-8 items-center gap-2.5 rounded-nav-item px-2 py-1 leading-snug text-ink-secondary hover:bg-state-hover hover:text-ink aria-[current=page]:bg-nav-highlight aria-[current=page]:font-medium aria-[current=page]:text-ink pointer-coarse:min-h-(--tap)";
export const NAV_HEADING =
  "navigation-heading look-label px-2 pt-4 pb-1 text-meta font-medium text-ink-muted";
const INDEX_OF_TERMS = "term-index";
const INDEX_OF_MODELS = "dbt-model-directory";
const DBT_MODELS = "dbt-models";

/**
 * Domains nest by a dot, to any depth: the tag domain:sales.orders is Orders
 * inside Sales. The api lists names in order and the null domain last, which
 * stays last here as Other.
 */
export function nested<Item>(
  folders: readonly { name: string | null; items: readonly Item[] }[],
): Domain<Item>[] {
  const top: Domain<Item>[] = [];
  for (const { name, items } of folders) {
    const parts = name?.split(".").filter(Boolean) ?? [];
    let level = top;
    let domain: Domain<Item> | undefined;
    for (const [depth, part] of (parts.length > 0
      ? parts
      : ["Other"]
    ).entries()) {
      const key = `domain:${parts.slice(0, depth + 1).join(".")}`;
      domain = level.find((each) => each.key === key);
      if (domain === undefined) {
        domain = { key, label: sentence(part), domains: [], items: [] };
        level.push(domain);
      }
      level = domain.domains;
    }
    domain?.items.push(...items);
  }
  return top;
}

/** The metrics' folders. */
export const nestedDomains = (domains: Tree["domains"]) =>
  nested(domains.map(({ name, metrics }) => ({ name, items: metrics })));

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

const modelLeaf = (model: Model): Leaf => ({
  key: model.id,
  label: filename(model),
  link: linkOptions({
    to: "/catalog/lineage/$node",
    params: { node: model.id },
  }),
});

const modelFolder = (folder: Folder): Group => ({
  key: `dbt-folder:${folder.path}`,
  label: folder.name,
  groups: folder.folders.map(modelFolder),
  leaves: folder.models.map(modelLeaf),
});

function modelDirectory(models: Model[] | undefined, status?: string): Group {
  const tree = models === undefined ? undefined : folderTree(models);
  return {
    key: DBT_MODELS,
    label: "dbt models",
    groups: tree?.folders.map(modelFolder) ?? [],
    leaves: [
      {
        key: INDEX_OF_MODELS,
        label: "All dbt models",
        link: linkOptions({ to: "/catalog/models" }),
      },
      ...(tree?.models.map(modelLeaf) ?? []),
    ],
    status,
  };
}

/** The caller's catalog as groups: the domains with their metrics, then datasets and terms. */
function catalogGroups(tree: Tree, models: Group): Group[] {
  return [
    ...nestedDomains(tree.domains).map(domainGroup),
    {
      key: "datasets",
      label: "Datasets",
      groups: [],
      leaves: tree.datasets.map(({ name, label }) => ({
        key: `dataset:${name}`,
        label: label ?? sentence(name),
        link: linkOptions({ to: "/catalog/datasets/$name", params: { name } }),
      })),
    },
    {
      key: "terms",
      label: "Terms",
      groups: [],
      // By id: a name may belong to more than one term, an id to one.
      leaves: [
        {
          key: INDEX_OF_TERMS,
          label: "All terms",
          link: linkOptions({ to: "/catalog/terms" }),
        },
        ...tree.terms.map(({ id, name, label }) => ({
          key: `term:${id}`,
          label: label ?? name,
          link: linkOptions({
            to: "/catalog/terms/$name",
            params: { name: id },
          }),
        })),
      ],
    },
    models,
  ];
}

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
  const { dataset, metric, name, node } = useParams({ strict: false });
  const path = useLocation({ select: (location) => location.pathname });
  if (dataset !== undefined && metric !== undefined)
    return `metric:${dataset}/${metric}`;
  if (path === "/catalog/models") return INDEX_OF_MODELS;
  if (
    node !== undefined &&
    (!node.includes(":") || node.startsWith("dbt_model:"))
  )
    return node.includes(":") ? node : `dbt_model:${node}`;
  if (path === "/catalog/terms") return INDEX_OF_TERMS;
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
  group.leaves.filter(
    ({ key }) => key !== INDEX_OF_TERMS && key !== INDEX_OF_MODELS,
  ).length + group.groups.reduce((total, each) => total + leafCount(each), 0);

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
  openingGroup,
  onToggle,
  headings = {},
}: {
  label: string;
  shown: Group[];
  current: string | undefined;
  openingGroup?: string;
  onToggle?: (key: string, open: boolean) => void;
  /** A small label above a group, by the group's key, as the sections of a side column. */
  headings?: Readonly<Record<string, string>>;
}) {
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const [focused, setFocused] = useState<string>();
  const root = useRef<HTMLUListElement>(null);
  const ancestors = holdersOf(shown, current);
  const holders =
    ancestors.length === 0 && openingGroup ? [openingGroup] : ancestors;
  const holderPath = holders.join("\0");
  // A deep link may get its containing folders after the directory finishes.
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
    onToggle?.(group.key, open);
  };
  const visibleKeys = (groups: Group[]): string[] =>
    groups.flatMap((group) => [
      group.key,
      ...(isOpen(group)
        ? [
            ...visibleKeys(group.groups),
            ...group.leaves.map((leaf) => leaf.key),
          ]
        : []),
    ]);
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
    const group = allGroups(shown).find(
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
        {headings[group.key] !== undefined && (
          <p className={NAV_HEADING}>{headings[group.key]}</p>
        )}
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
            {group.status && (
              <li role="none">
                <span
                  role="status"
                  className="block px-2 py-1 text-meta text-ink-muted"
                >
                  {group.status}
                </span>
              </li>
            )}
            {group.leaves.map((leaf) => (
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
            ))}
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
      {shown.map(branch)}
    </ul>
  );
}

/** The catalog's own navigation: it shows only inside the catalog. */
export function CatalogTree() {
  const tree = useQuery(treeQuery);
  const current = useCurrentNode();
  const modelLocation =
    current === INDEX_OF_MODELS || current?.startsWith("dbt_model:") === true;
  const [modelsRequested, requestModels] = useState(false);
  const models = useQuery({
    ...directoryQuery,
    enabled: modelsRequested || modelLocation,
  });
  // A failed background refetch keeps the tree already drawn.
  if (tree.data === undefined)
    return tree.error === null ? (
      <Loading what="the catalog" />
    ) : (
      <ErrorState error={tree.error} />
    );
  const status =
    models.data === undefined
      ? models.isError
        ? "Model folders could not load."
        : "Loading model folders…"
      : undefined;
  const shown = catalogGroups(tree.data, modelDirectory(models.data, status));
  const firstDomain = shown[0]?.key === "datasets" ? undefined : shown[0]?.key;
  return (
    <nav aria-label="Catalog">
      <SectionTree
        label="Catalog"
        shown={shown}
        current={current}
        openingGroup={modelLocation ? DBT_MODELS : undefined}
        onToggle={(key, open) => {
          if (key === DBT_MODELS && open) requestModels(true);
        }}
        headings={{
          ...(firstDomain === undefined ? {} : { [firstDomain]: "Metrics" }),
          datasets: "Reference",
        }}
      />
      {tree.data.truncated && (
        <p className="px-2 pt-2 text-meta text-ink-muted">
          Not everything is listed here. Use search to find the rest.
        </p>
      )}
    </nav>
  );
}

/** The reports' own navigation: every folder and report, inside Reports only. */
export function ReportsTree() {
  const reports = useQuery(reportsQuery);
  const { _splat: path = "" } = useParams({ strict: false });
  if (reports.data === undefined)
    return reports.error === null ? (
      <Loading what="reports" />
    ) : (
      <ErrorState error={reports.error} />
    );
  return (
    <nav aria-label="Reports">
      <SectionTree
        label="Reports"
        shown={reportGroups(reports.data)}
        current={`report:${path}`}
      />
    </nav>
  );
}
