import {
  keepPreviousData,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { ResourceChips, ResourceMeta } from "../../shell/resource-meta";
import { useRecordVisit } from "../../home/record-visit";
import { Link, getRouteApi } from "@tanstack/react-router";
import { Copy, TriangleAlert } from "lucide-react";
import { api, read } from "../../api/client";
import { utcDateTime } from "../../shell/dates";
import { announce, copyText } from "../../shell/command-menu";
import {
  Breadcrumbs,
  catalogCrumb,
  ReadableName,
  TechnicalName,
} from "../../shell/page";
import { MODEL_VIEWS, type LineageState } from "../../url-state";
import { lineageQuery, nodeId, rootOnly } from "./queries";
import { Explorer } from "./explorer";
import { ModelOverview } from "./overview";
import { RawTablePreview } from "../models/material";
import { DataFreshnessDetails } from "../data-freshness";
import { ModelColumns } from "../models/columns";
import { pipelineAnchor } from "../pipelines/anchors";
import { sourcesQuery } from "../pipelines/queries";
import { readable, sentence } from "../../shell/text";
import { EmptyState, ErrorState, Loading } from "../../shell/states";
import { QualityTab } from "../quality";

/** A model's tabs; its columns stand on the overview and their values under Data. */
const MODEL_TABS = MODEL_VIEWS.filter((view) => view !== "columns");

const route = getRouteApi("/shell/tree/catalog/lineage/$node");
export default function Lineage() {
  const { node } = route.useParams(),
    state = route.useSearch(),
    navigate = route.useNavigate();
  const catalogId = nodeId(node);
  const model = catalogId.startsWith("dbt_model:");
  const rawTable = catalogId.startsWith("raw_table:");
  const qualifiedName = catalogId.slice(catalogId.indexOf(":") + 1);
  const tableName = rawTable
    ? (qualifiedName.split(".").at(-1) ?? qualifiedName)
    : qualifiedName;
  const views = model
    ? MODEL_TABS
    : rawTable
      ? (["columns", "preview", "lineage"] as const)
      : [];
  const quality = (model || rawTable) && state.tab === "quality";
  // The columns stand on the overview, so an older link to them opens it.
  const currentView = model
    ? state.view === undefined || state.view === "columns"
      ? "documentation"
      : state.view
    : state.view === "preview" || state.view === "columns"
      ? state.view
      : "lineage";
  // Only the Lineage view draws neighbours; the others read the node alone.
  const shown = currentView === "lineage" && !quality ? state : rootOnly(state);
  const client = useQueryClient();
  // Pointing at Lineage starts its graph, so the switch rarely waits.
  const prefetchGraph = () => {
    // A failed graph stays in the cache for the Lineage view to show.
    // query(...).catch, since the pinned TanStack Query deprecates prefetchQuery.
    void client.query(lineageQuery(node, state)).catch(() => undefined);
  };
  return (
    <>
      {rawTable ? (
        <RawTableHeader
          state={shown}
          id={catalogId}
          qualifiedName={qualifiedName}
          tableName={tableName}
          node={node}
        />
      ) : (
        <>
          <Breadcrumbs
            trail={
              model
                ? [
                    catalogCrumb,
                    { label: "dbt models", link: { to: "/catalog/models" } },
                  ]
                : [catalogCrumb]
            }
          />
          <h1 className="page-title">
            {model ? <ReadableName value={tableName} /> : "Lineage"}
          </h1>
          {model ? (
            <>
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
                <ModelLayer node={node} state={shown} />
                <CopyName value={qualifiedName} />
                <ResourceChips
                  kind="model"
                  target={qualifiedName}
                  label={tableName}
                />
                <div className="ml-auto">
                  <ResourceMeta
                    kind="model"
                    target={qualifiedName}
                    label={tableName}
                    chips={false}
                  />
                </div>
              </div>
              <RecordModelVisit
                node={node}
                state={shown}
                qualifiedName={qualifiedName}
              />
            </>
          ) : (
            <p className="page-note" title={node}>
              <ReadableName
                value={
                  node
                    .replace(/^[a-z_]+:/u, "")
                    .split(".")
                    .at(-1) ?? node
                }
              />
            </p>
          )}
        </>
      )}
      {(model || rawTable) && (
        <nav
          aria-label={rawTable ? "Raw table views" : "Model views"}
          className={model ? "tabs mt-6 gap-x-2.5 sm:gap-x-5" : "tabs mt-3"}
        >
          {views.map((view) => {
            const current =
              !quality && currentView === view ? "page" : undefined;
            return (
              <Link
                key={view}
                className="tab"
                to="/catalog/lineage/$node"
                params={{ node }}
                search={{ ...state, view, tab: undefined }}
                activeOptions={{ explicitUndefined: true }}
                {...(view === "lineage" && {
                  onMouseEnter: prefetchGraph,
                  onFocus: prefetchGraph,
                })}
                aria-current={current}
                activeProps={{ "aria-current": current }}
              >
                {
                  {
                    documentation: "Overview",
                    columns: "Columns",
                    tests: "Tests",
                    sql: "SQL",
                    preview: model ? "Data" : "Preview",
                    lineage: "Lineage",
                  }[view]
                }
              </Link>
            );
          })}
          <Link
            className="tab"
            to="/catalog/lineage/$node"
            params={{ node }}
            search={{ ...state, tab: "quality" }}
            aria-current={quality ? "page" : undefined}
            activeProps={{ "aria-current": quality ? "page" : undefined }}
          >
            Quality
          </Link>
        </nav>
      )}
      {quality ? (
        <QualityTab
          kind={model ? "model" : "source"}
          resourceKey={qualifiedName}
        />
      ) : rawTable && currentView !== "lineage" ? (
        <RawTableContent
          node={node}
          state={shown}
          qualifiedName={qualifiedName}
          preview={currentView === "preview"}
        />
      ) : model && currentView === "documentation" ? (
        <ModelOverview node={node} state={state} />
      ) : (
        <Explorer
          node={node}
          state={shown}
          onModel={(model) => {
            void navigate({
              params: { node: model },
              search: (previous) => ({
                ...previous,
                level: "models",
                compare: undefined,
              }),
            });
          }}
          change={(patch) => {
            void navigate({
              search: (previous) => ({ ...previous, ...patch }),
            });
          }}
        />
      )}
    </>
  );
}

/** The layer a model belongs to, from the read the open view makes anyway. */
function ModelLayer({ node, state }: { node: string; state: LineageState }) {
  const { data, isError } = useQuery({
    ...lineageQuery(node, state),
    placeholderData: keepPreviousData,
  });
  const layer = data?.root?.layer;
  if (isError) return null;
  // It keeps its place while the read is on its way, so the name stays put.
  return (
    <span
      className={`rounded-full border border-border px-2 text-meta leading-5 text-ink-secondary ${layer === undefined ? "invisible" : ""}`}
    >
      {sentence(layer ?? "staging")}
    </span>
  );
}

/** The name in code, with one small button that copies it. */
function CopyName({ value }: { value: string }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1">
      <TechnicalName value={value} className="min-w-0 text-ink-secondary" />
      <button
        type="button"
        className="icon-button"
        aria-label="Copy name"
        title="Copy name"
        onClick={() => {
          copyText(value).then(
            () => {
              announce("Copied the name");
            },
            () => {
              announce("Select the name to copy it");
            },
          );
        }}
      >
        <Copy aria-hidden="true" size={14} strokeWidth={1.5} />
      </button>
    </span>
  );
}

/** What a reader asks first of a raw table: how big it is and when it was loaded. Each fact shows only when the page already holds it: it reads the page's own lineage query and any profile already cached, and sends no request. */
function RawTableFacts({
  node,
  state,
  id,
  qualifiedName,
}: {
  node: string;
  state: LineageState;
  id: string;
  qualifiedName: string;
}) {
  const inventory = useQuery({
    ...lineageQuery(node, state),
    placeholderData: keepPreviousData,
  });
  const profile = useQuery({
    queryKey: ["catalog", "raw-table-profile", qualifiedName],
    queryFn: ({ signal }) =>
      read(
        api.GET("/api/v1/catalog/raw-tables/{name}/profile", {
          params: { path: { name: qualifiedName } },
          signal,
        }),
      ),
    retry: false,
    enabled: false,
  });
  const root = inventory.data?.root;
  const inputs = root?.data_freshness?.inputs ?? [];
  const loaded =
    inputs.find((input) => input.node_id === id)?.loaded_at ??
    inputs.reduce<string | null>(
      (oldest, input) =>
        input.loaded_at &&
        (!oldest || Date.parse(input.loaded_at) < Date.parse(oldest))
          ? input.loaded_at
          : oldest,
      null,
    );
  const rows = profile.data?.profile?.row_count;
  return (
    <div className="resource-facts">
      {root?.layer && (
        <span className="resource-fact resource-layer">{root.layer}</span>
      )}
      {rows !== undefined && (
        <span className="resource-fact">
          {rows.toLocaleString("en-GB")}{" "}
          {profile.data?.profile?.sampled ? "sampled rows" : "rows"}
        </span>
      )}
      {loaded && (
        <span className="resource-fact">
          Loaded{" "}
          <time dateTime={loaded} title={utcDateTime(new Date(loaded))}>
            {utcDateTime(new Date(loaded))}
          </time>
        </span>
      )}
      <CopyName value={qualifiedName} />
    </div>
  );
}

function RawTableHeader({
  state,
  id,
  qualifiedName,
  tableName,
  node,
}: {
  state: LineageState;
  id: string;
  qualifiedName: string;
  tableName: string;
  node: string;
}) {
  const { data } = useQuery(sourcesQuery);
  const source = data?.sources.find((source) =>
    source.resources.some((resource) =>
      resource.tables.some((table) => table.id === id),
    ),
  );
  const resource = source?.resources.find((resource) =>
    resource.tables.some((table) => table.id === id),
  );
  const table = resource?.tables.find((table) => table.id === id);
  return (
    <>
      <Breadcrumbs
        trail={[
          { label: "Data sources", link: { to: "/catalog/data-sources" } },
        ]}
      />
      {source && resource && (
        <Link
          to="/catalog/data-sources/$source"
          params={{ source: source.id }}
          search={{ view: "resources" }}
          hash={pipelineAnchor(resource.id)}
          className="link mb-1 inline-block text-meta"
        >
          {source.label ?? readable(source.name)} ·{" "}
          {resource.label ?? readable(resource.name)}
        </Link>
      )}
      <h1 className="page-title">
        {table?.label ?? <ReadableName value={tableName} />}
      </h1>
      {table?.description && (
        <p className="page-note mt-1">{table.description}</p>
      )}
      <RawTableFacts
        node={node}
        state={state}
        id={id}
        qualifiedName={qualifiedName}
      />
      {source?.execution?.latest_status === "failed" && (
        <div className="resource-behind" role="note">
          <TriangleAlert aria-hidden="true" size={16} strokeWidth={2} />
          <p>
            <strong>The latest load failed.</strong> The latest load of{" "}
            {source.label ?? readable(source.name)} failed
            {source.execution.last_success_at ? (
              <>
                ; the last good load was{" "}
                <time dateTime={source.execution.last_success_at}>
                  {utcDateTime(new Date(source.execution.last_success_at))}
                </time>
              </>
            ) : null}
            . Models and metrics built from this table keep showing the data
            from the last good load until the next load succeeds.
          </p>
          <Link
            className="mb-button"
            to="/catalog/lineage/$node"
            params={{ node }}
            search={(previous) => ({
              ...previous,
              view: "lineage",
              tab: undefined,
            })}
          >
            Show what it affects
          </Link>
        </div>
      )}
    </>
  );
}

function RawTableContent({
  node,
  state,
  qualifiedName,
  preview,
}: {
  node: string;
  state: LineageState;
  qualifiedName: string;
  preview: boolean;
}) {
  const inventory = useQuery(lineageQuery(node, state));
  if (preview)
    return (
      <div className="lineage-inspect">
        <DataFreshnessDetails
          freshness={inventory.data?.root?.data_freshness}
          showRebuild={false}
          currentNode={node}
        />
        <RawTablePreview name={qualifiedName} />
      </div>
    );
  if (inventory.isPending) return <Loading what="raw table columns" />;
  if (inventory.isError)
    return (
      <ErrorState
        error={inventory.error}
        retry={() => void inventory.refetch()}
      />
    );
  if (!inventory.data.root)
    return (
      <EmptyState title="Raw table unavailable">
        This table has no visible entry in the published catalog.
      </EmptyState>
    );
  return (
    <div className="lineage-inspect">
      <DataFreshnessDetails
        freshness={inventory.data.root.data_freshness}
        showRebuild={false}
        currentNode={node}
      />
      <ModelColumns
        node={inventory.data.root}
        profiling={qualifiedName.startsWith("raw_sample_ecommerce.")}
      />
    </div>
  );
}

/**
 * Records a model visit once its node answers, the read its facts share; the
 * previous model's answer, kept while the next loads, does not count. A child
 * of its own, so the read's updates re-render nothing else on the page.
 */
function RecordModelVisit({
  node,
  state,
  qualifiedName,
}: {
  node: Parameters<typeof lineageQuery>[0];
  state: Parameters<typeof lineageQuery>[1];
  qualifiedName: string;
}) {
  const nodeRead = useQuery({
    ...lineageQuery(node, state),
    placeholderData: keepPreviousData,
  });
  useRecordVisit(
    "model",
    qualifiedName,
    nodeRead.isSuccess && !nodeRead.isPlaceholderData,
  );
  return null;
}
