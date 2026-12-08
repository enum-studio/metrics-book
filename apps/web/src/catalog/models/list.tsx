import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { getRouteApi, Link, useNavigate } from "@tanstack/react-router";
import { Check, Folder, Package, Search } from "lucide-react";
import { useEffect, useState } from "react";
import "./models.css";
import { ago } from "../../pages/freshness";
import { DataGroup, DataRow, DataTable } from "../../shell/data-table";
import { MarkdownContent } from "../markdown/markdown-content";
import { LINK_CARD_TARGET } from "../../shell/link-card";
import { EmptyState, ErrorState, Loading } from "../../shell/states";
import type { ModelFilter, ModelsState } from "../../url-state";
import {
  type ChildFolder,
  type FolderAnswer,
  type FolderModel,
  byFolder,
  childrenIn,
  folderIn,
  folderIndexQuery,
  folderModelsQuery,
  folderName,
  modelSearchQuery,
  ownCountIn,
} from "./folders";

const route = getRouteApi("/shell/tree/catalog/models");

const FILTERS = [
  { only: undefined, label: "All" },
  { only: "failing", label: "Failing tests", count: "failing_count" },
  {
    only: "not_built",
    label: "Not built in the last run",
    count: "not_built_count",
  },
  {
    only: "undocumented",
    label: "No description",
    count: "undocumented_count",
  },
] as const;

const LAYERS = [
  {
    layer: "staging",
    title: "Staging",
    note: "One folder per source: renamed and typed, nothing joined.",
  },
  {
    layer: "intermediate",
    title: "Intermediate",
    note: "Joins and business logic, by subject.",
  },
  {
    layer: "mart",
    title: "Marts",
    note: "What datasets and metrics read.",
  },
] as const;

const plural = (count: number, one: string, many = `${one}s`) =>
  `${count.toLocaleString("en")} ${count === 1 ? one : many}`;

/**
 * The dbt project as git has it: the folders of models/, each model with its
 * build, its tests and the metrics that read it. One answer holds every
 * folder's counts, so the overview, a folder's heading and the sidebar need
 * no request each; a folder's own models come a page at a time.
 */
export default function ModelDirectory() {
  const search = route.useSearch();
  const root = useQuery(folderIndexQuery);
  const path = search.path ?? "";
  const folderPage = path !== "" && search.q === undefined;
  return (
    <>
      {folderPage ? (
        <FolderHeading path={path} index={root.data} />
      ) : (
        <>
          <h1 className="page-title">dbt models</h1>
          <p className="page-note">
            The dbt project as it is in git: the folders of models/, each model
            with its build, its tests and the metrics that read it.
          </p>
        </>
      )}
      {root.isError ? (
        <div className="mt-4">
          <ErrorState error={root.error} />
        </div>
      ) : root.data === undefined ? (
        <div className="mt-4">
          <Loading what="dbt models" />
        </div>
      ) : root.data.project.model_count === 0 &&
        root.data.project.unplaced_count === 0 ? (
        <div className="mt-4">
          <EmptyState title="No dbt models yet">
            Models appear here once the catalog job has read the project.
          </EmptyState>
        </div>
      ) : (
        <>
          {!folderPage && <ProjectFacts root={root.data} />}
          <SearchField key={search.q ?? ""} search={search} />
          <div className="md-main">
            {search.q !== undefined ? (
              <SearchResults q={search.q} only={search.only} />
            ) : path === "" && search.only === undefined ? (
              <Overview root={root.data} />
            ) : (
              <FolderView path={path} only={search.only} root={root.data} />
            )}
          </div>
        </>
      )}
    </>
  );
}

/**
 * A folder's page is headed by its name alone; the sidebar shows where it
 * sits, so the path is not repeated here. The folder's README.md follows:
 * what the project wrote to describe it.
 */
function FolderHeading({
  path,
  index,
}: {
  path: string;
  index: FolderAnswer | undefined;
}) {
  const folder = index && folderIn(index, path);
  const name = path === "dbt_packages" ? "Packages" : folderName(path);
  // The README comes with the folder's first page of models. The folder view
  // reads that page too, so it costs no request of its own there; a filtered
  // page lists matching models instead and makes this one request for it.
  const own = useInfiniteQuery({
    ...folderModelsQuery(path),
    enabled: folder !== undefined,
  });
  const readme = own.data?.pages[0]?.readme ?? null;
  return (
    <>
      <h1 className="page-title font-mono" title={path}>
        {name}
      </h1>
      <p className="page-note mb-4">
        {folder === undefined
          ? "\u00a0"
          : `${plural(folder.model_count, "model")}${
              folder.folder_count > 0
                ? ` in ${plural(folder.folder_count, "folder")}`
                : ""
            }${
              folder.failing_count > 0
                ? ` · ${plural(folder.failing_count, "model")} with failing tests`
                : ""
            }`}
      </p>
      {readme !== null && <Readme text={readme} />}
    </>
  );
}

/**
 * A folder's README.md as Markdown, through the catalog's renderer, which
 * drops raw HTML and images. The page is headed by the folder's name, so a
 * first heading of the README's own is left out. A relative link, such as
 * `marts/` or `../README.md`, points into the repository, not the app, so it
 * reads as its text; a link to another site stays a link.
 */
function Readme({ text }: { text: string }) {
  const body = text.replace(/^\s*#[ \t][^\n]*(?:\n|$)/u, "").trim();
  if (body === "") return null;
  return (
    <section className="md-readme" aria-label="About this folder">
      <MarkdownContent
        text={body}
        lookup={() => undefined}
        internalLink={(_reference, _href, children) => <>{children}</>}
      />
    </section>
  );
}

function ProjectFacts({ root }: { root: FolderAnswer }) {
  const { project } = root;
  const facts = [
    `${plural(project.model_count, "model")} in ${plural(project.folder_count, "folder")}`,
    ...(project.package_count > 0
      ? [plural(project.package_count, "package")]
      : []),
    project.last_run_at === null
      ? "no run yet"
      : `last run ${ago(project.last_run_at)}`,
  ];
  return (
    <div className="md-facts">
      <span className="text-meta text-ink-secondary">{facts.join(" · ")}</span>
      {project.failing_count > 0 && (
        <Link
          to="/catalog/models"
          search={{ only: "failing" }}
          className="md-pill md-pill-worse"
        >
          {plural(project.failing_count, "model")} with failing tests
        </Link>
      )}
      {project.not_built_count > 0 && (
        <Link
          to="/catalog/models"
          search={{ only: "not_built" }}
          className="md-pill md-pill-worse"
        >
          {plural(project.not_built_count, "model")} not built
        </Link>
      )}
      {project.unplaced_count > 0 && (
        <span className="w-full text-meta text-ink-muted">
          {plural(project.unplaced_count, "model")} you may see{" "}
          {project.unplaced_count === 1 ? "is" : "are"} in no folder here: the
          project's files are not yours to see.
        </span>
      )}
    </div>
  );
}

/** Search across the whole project, packages included; the URL holds it. */
function SearchField({ search }: { search: ModelsState }) {
  const navigate = useNavigate();
  const [value, setValue] = useState(search.q ?? "");
  useEffect(() => {
    const q = value.trim();
    if (q === (search.q ?? "")) return;
    const timer = setTimeout(() => {
      void navigate({
        to: "/catalog/models",
        search: (previous) => ({
          ...previous,
          q: q === "" ? undefined : q,
        }),
        replace: true,
      });
    }, 250);
    return () => {
      clearTimeout(timer);
    };
  }, [value, search.q, navigate]);
  return (
    <label className="md-search">
      <Search size={15} strokeWidth={1.75} aria-hidden="true" />
      <span className="sr-only">Find a model in the whole project</span>
      <input
        className="field w-full"
        type="search"
        placeholder="Find a model in the whole project"
        autoComplete="off"
        value={value}
        onChange={(event) => {
          setValue(event.target.value);
        }}
      />
    </label>
  );
}

/**
 * Where the overview starts: models/, or the first folder below it that
 * holds more than one folder, so a project wrapped in single folders still
 * opens on its layers.
 */
function startOf(root: FolderAnswer) {
  let path = root.folders.find((folder) => !folder.package)?.path ?? "";
  for (;;) {
    const inside = childrenIn(root, path);
    const [only] = inside;
    if (path === "" || inside.length !== 1 || only === undefined) break;
    if (ownCountIn(root, path) > 0) break;
    path = only.path;
  }
  return {
    path,
    folders: childrenIn(root, path),
    own: ownCountIn(root, path),
  };
}

/** No folder open: the top folders by layer, then everything else. */
function Overview({ root }: { root: FolderAnswer }) {
  const start = startOf(root);
  const folders = start.folders;
  const packages = root.folders.filter((folder) => folder.package);
  const layered = LAYERS.map((layer) => ({
    ...layer,
    folders: folders.filter((folder) => folder.layer === layer.layer),
  })).filter((layer) => layer.folders.length > 0);
  const other = [
    ...folders.filter(
      (folder) => !LAYERS.some((layer) => layer.layer === folder.layer),
    ),
    ...packages,
  ];
  return (
    <>
      {layered.map((layer) => (
        <LayerSection key={layer.layer} root={root} {...layer} />
      ))}
      {other.length > 0 && (
        <section
          className="md-layer"
          aria-label={layered.length > 0 ? "Other" : start.path || "Folders"}
        >
          <div className="md-layer-head">
            <h2 className="section-title">
              {layered.length > 0 ? (
                "Other"
              ) : (
                <code className="font-mono">{start.path || "Folders"}</code>
              )}
            </h2>
            {layered.length === 0 && (
              <span className="text-meta text-ink-muted">
                Folders mix layers here, so they are shown as git has them.
              </span>
            )}
          </div>
          <FolderCards folders={other} />
        </section>
      )}
      {start.own > 0 && (
        <p className="text-meta text-ink-secondary">
          <Link
            to="/catalog/models"
            search={{ path: start.path }}
            className="link"
          >
            {plural(start.own, "model")} sit directly in{" "}
            <code>{start.path}/</code>
          </Link>
        </p>
      )}
    </>
  );
}

/**
 * One layer of the overview. A layer that is one folder, such as
 * models/staging, shows the folders inside it (one per source), with the
 * heading linking to the layer's own folder.
 */
function LayerSection({
  root,
  title,
  note,
  folders,
}: {
  root: FolderAnswer;
  title: string;
  note: string;
  folders: readonly ChildFolder[];
}) {
  const [single] = folders;
  const one =
    folders.length === 1 && single !== undefined && single.folder_count > 0
      ? single
      : undefined;
  const cards = one !== undefined ? childrenIn(root, one.path) : folders;
  return (
    <section className="md-layer" aria-label={title}>
      <div className="md-layer-head">
        <h2 className="section-title">
          {one === undefined ? (
            title
          ) : (
            <Link
              to="/catalog/models"
              search={{ path: one.path }}
              className="hover:underline"
            >
              {title}
            </Link>
          )}
        </h2>
        {one !== undefined && (
          <span className="text-meta text-ink-muted tabular-nums">
            {one.model_count}
          </span>
        )}
        <span className="text-meta text-ink-muted">
          {one?.description ?? note}
        </span>
      </div>
      <FolderCards folders={cards} />
    </section>
  );
}

function FolderCards({ folders }: { folders: readonly ChildFolder[] }) {
  return (
    <ul className="md-cards">
      {folders.map((folder) => (
        <li key={folder.path}>
          <FolderCard folder={folder} />
        </li>
      ))}
    </ul>
  );
}

function FolderCard({ folder }: { folder: ChildFolder }) {
  const Icon = folder.package ? Package : Folder;
  return (
    <Link
      to="/catalog/models"
      search={{ path: folder.path }}
      className="md-card"
      title={folder.path}
    >
      <span className="md-card-head font-mono">
        <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
        <strong className="truncate">
          {folder.package ? "Packages" : folder.name}
        </strong>
      </span>
      <span className="text-meta text-ink-secondary">
        {plural(folder.model_count, "model")}
        {folder.folder_count > 0 &&
          ` in ${plural(folder.folder_count, "folder")}`}
      </span>
      {folder.description !== null && (
        <span className="md-card-description line-clamp-2 text-meta text-ink-secondary">
          {folder.description}
        </span>
      )}
      <Health counts={folder} />
    </Link>
  );
}

function Health({
  counts,
}: {
  counts: Pick<
    ChildFolder,
    "failing_count" | "not_built_count" | "undocumented_count"
  >;
}) {
  return (
    <span className="md-health">
      {counts.failing_count > 0 ? (
        <span className="md-pill md-pill-worse">
          {counts.failing_count} failing
        </span>
      ) : (
        <span className="md-pill md-pill-better">
          <Check size={12} aria-hidden="true" />
          Tests pass
        </span>
      )}
      {counts.not_built_count > 0 && (
        <span className="md-pill md-pill-worse">
          {counts.not_built_count} not built
        </span>
      )}
      {counts.undocumented_count > 0 && (
        <span className="md-pill">
          {counts.undocumented_count} undocumented
        </span>
      )}
    </span>
  );
}

/** One folder: its counts, the filter chips, its sub-folders and its own models. */
function FolderView({
  path,
  only,
  root,
}: {
  path: string;
  only: ModelFilter | undefined;
  root: FolderAnswer;
}) {
  // Counts and sub-folders come from the index the page already holds; only
  // the folder's own models need a request of their own.
  const counts = path === "" ? root.project : folderIn(root, path);
  const own = useInfiniteQuery({
    ...folderModelsQuery(path),
    enabled: path !== "" && only === undefined && counts !== undefined,
  });
  const folders = childrenIn(root, path);
  const first = own.data?.pages[0];
  if (own.isError) return <ErrorState error={own.error} />;
  // The index holds every folder the reader may see, so one it lacks is not
  // in the project for them, whatever filter the address carries.
  if (counts === undefined)
    return (
      <EmptyState title="This folder is not in the project">
        No model you may see sits in <code>{path}/</code>.{" "}
        <Link to="/catalog/models" search={{}} className="link">
          Show all models
        </Link>
      </EmptyState>
    );
  return (
    <>
      <div className="md-chips" role="group" aria-label="Show only">
        {FILTERS.map((filter) => (
          <Link
            key={filter.label}
            to="/catalog/models"
            search={{
              ...(path !== "" && { path }),
              ...(filter.only !== undefined && { only: filter.only }),
            }}
            className={`chip ${filter.only === only ? "on" : ""}`}
            aria-pressed={filter.only === only}
            activeProps={{}}
          >
            {filter.label}
            {"count" in filter && (
              <span className="md-chip-n">{counts[filter.count]}</span>
            )}
          </Link>
        ))}
      </div>
      {only === undefined ? (
        <>
          {folders.length > 0 && <FolderCards folders={folders} />}
          {path !== "" && own.data === undefined && (
            <Loading what="the folder's models" />
          )}
          {first !== undefined &&
            (first.models.length > 0 ? (
              <>
                <ModelTable
                  label={`Models in ${path}`}
                  models={own.data?.pages.flatMap((page) => page.models) ?? []}
                />
                <More
                  more={own.hasNextPage}
                  loading={own.isFetchingNextPage}
                  next={() => void own.fetchNextPage()}
                />
              </>
            ) : (
              folders.length === 0 && (
                <EmptyState title="No models directly in this folder">
                  Open a folder in the tree to see its models.
                </EmptyState>
              )
            ))}
        </>
      ) : (
        <Filtered path={path} only={only} />
      )}
    </>
  );
}

/** With a filter on, every folder below, its rows grouped by folder. */
function Filtered({ path, only }: { path: string; only: ModelFilter }) {
  const list = useInfiniteQuery(
    modelSearchQuery({ only, ...(path !== "" && { path }) }),
  );
  if (list.isError) return <ErrorState error={list.error} />;
  if (list.data === undefined) return <Loading what="the models" />;
  const models = list.data.pages.flatMap((page) => page.models);
  if (models.length === 0)
    return (
      <EmptyState title="Nothing here matches">
        Every model in this folder passes this check.
      </EmptyState>
    );
  return (
    <>
      <ModelTable label="Models that match" models={models} grouped />
      <More
        more={list.hasNextPage}
        loading={list.isFetchingNextPage}
        next={() => void list.fetchNextPage()}
      />
    </>
  );
}

function SearchResults({
  q,
  only,
}: {
  q: string;
  only: ModelFilter | undefined;
}) {
  const list = useInfiniteQuery(
    modelSearchQuery({ q, ...(only !== undefined && { only }) }),
  );
  if (list.isError) return <ErrorState error={list.error} />;
  if (list.data === undefined) return <Loading what="matching models" />;
  const models = list.data.pages.flatMap((page) => page.models);
  const total = list.data.pages[0]?.total ?? 0;
  if (models.length === 0)
    return (
      <EmptyState title={`No model matches ${q}`}>
        Search covers every folder. Try part of the name.{" "}
        <Link to="/catalog/models" search={{}} className="link">
          Clear search
        </Link>
      </EmptyState>
    );
  return (
    <>
      <p role="status" className="text-meta text-ink-secondary">
        {plural(total, "model")} in {plural(byFolder(models).length, "folder")}
        {list.hasNextPage ? " so far" : ""}
      </p>
      <ModelTable label="Models that match" models={models} grouped />
      <More
        more={list.hasNextPage}
        loading={list.isFetchingNextPage}
        next={() => void list.fetchNextPage()}
      />
    </>
  );
}

function More({
  more,
  loading,
  next,
}: {
  more: boolean;
  loading: boolean;
  next: () => void;
}) {
  if (!more) return null;
  return (
    <button
      type="button"
      className="mb-button self-start"
      disabled={loading}
      onClick={next}
    >
      {loading ? "Loading…" : "Show more models"}
    </button>
  );
}

const HEAD = [
  "Model",
  "Materialized",
  "Built",
  "Tests",
  { label: "Metrics", className: "text-right" },
] as const;

function ModelTable({
  label,
  models,
  grouped = false,
}: {
  label: string;
  models: readonly FolderModel[];
  grouped?: boolean;
}) {
  if (!grouped)
    return (
      <DataTable label={label} head={HEAD}>
        {models.map((model) => (
          <ModelRow key={model.id} model={model} />
        ))}
      </DataTable>
    );
  return (
    <DataTable label={label} head={HEAD} grouped>
      {byFolder(models).map(([folder, rows]) => (
        <DataGroup
          key={folder}
          label={folder}
          heading={
            <Link
              to="/catalog/models"
              search={{ path: folder }}
              className="md-group-link"
            >
              <Folder size={14} strokeWidth={1.75} aria-hidden="true" />
              <code>{folder}/</code>
              <span className="text-ink-muted tabular-nums">{rows.length}</span>
            </Link>
          }
        >
          {rows.map((model) => (
            <ModelRow key={model.id} model={model} />
          ))}
        </DataGroup>
      ))}
    </DataTable>
  );
}

function built(model: FolderModel) {
  if (model.materialization === "ephemeral")
    return <span className="text-ink-muted">Not built (ephemeral)</span>;
  if (model.built_in_last_run === true) return "In the last run";
  if (model.built_in_last_run === false)
    return (
      <span className="text-worse">
        Not built in the last run
        {model.last_built_at !== null && ` · ${ago(model.last_built_at)}`}
      </span>
    );
  return model.last_built_at === null ? (
    <span className="text-ink-muted">Never</span>
  ) : (
    ago(model.last_built_at)
  );
}

function ModelRow({ model }: { model: FolderModel }) {
  return (
    <DataRow
      linked
      cells={[
        <span key="name" className="md-model">
          <Link
            to="/catalog/lineage/$node"
            params={{ node: model.id }}
            title={model.file}
            className={`md-name font-mono ${LINK_CARD_TARGET}`}
          >
            {model.name}
          </Link>
          <span className="md-desc">
            {model.description ?? (
              <span className="text-ink-muted italic">No description</span>
            )}
          </span>
        </span>,
        model.materialization ?? "",
        built(model),
        model.tests === null ? (
          <span className="text-ink-muted">None</span>
        ) : model.tests.failed > 0 ? (
          <span className="md-pill md-pill-worse">
            {model.tests.failed} failing
          </span>
        ) : (
          `${String(model.tests.passed)} pass`
        ),
        <span key="metrics" className="tabular-nums">
          {model.metric_count}
        </span>,
      ]}
    />
  );
}
