import {
  keepPreviousData,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { ResourceMeta } from "../../shell/resource-meta";
import { useRecordVisit } from "../../home/record-visit";
import { Link, getRouteApi } from "@tanstack/react-router";
import { Copy, TriangleAlert } from "lucide-react";
import { api, read } from "../../api/client";
import { utcDateTime } from "../../shell/dates";
import { announce, copyText } from "../../shell/command-menu";
import { Breadcrumbs, catalogCrumb, ReadableName } from "../../shell/page";
import { MODEL_VIEWS, type LineageState } from "../../url-state";
import { lineageQuery, nodeId, rootOnly } from "./queries";
import { Explorer } from "./explorer";
import { RawTablePreview } from "../models/material";
import { DataFreshnessDetails } from "../data-freshness";
import { ModelColumns } from "../models/columns";
import { ModelTestsBadge } from "../models/tests";
import { pipelineAnchor } from "../pipelines/anchors";
import { sourcesQuery } from "../pipelines/queries";
import { readable } from "../../shell/text";
import { EmptyState, ErrorState, Loading } from "../../shell/states";
import { QualityTab } from "../quality";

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
    ? MODEL_VIEWS
    : rawTable
      ? (["columns", "preview", "lineage"] as const)
      : [];
  const quality = (model || rawTable) && state.tab === "quality";
  const currentView = model
    ? (state.view ?? "documentation")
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
              <code className="text-meta text-ink-muted break-all">
                {qualifiedName}
              </code>
              <ResourceMeta
                kind="model"
                target={qualifiedName}
                label={tableName}
              />
              <ResourceFacts
                node={node}
                state={shown}
                id={catalogId}
                qualifiedName={qualifiedName}
                tableName={tableName}
              />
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
          className="tabs mt-3"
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
                    documentation: "Documentation",
                    columns: "Columns",
                    tests: "Tests",
                    sql: "SQL",
                    preview: "Preview",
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

const profileQuery = (raw: boolean, name: string) => ({
  queryKey: ["catalog", raw ? "raw-table-profile" : "model-profile", name],
  queryFn: ({ signal }: { signal?: AbortSignal }) => {
    const options = { params: { path: { name } }, signal };
    return raw
      ? read(api.GET("/api/v1/catalog/raw-tables/{name}/profile", options))
      : read(api.GET("/api/v1/catalog/models/{name}/profile", options));
  },
  retry: false,
});

/** What a reader asks first: the layer, how it is built, how big, how fresh, and whether its tests pass. Each fact shows only when the page already holds it: it reads the explorer's own lineage query and any profile already cached, and sends no request. */
function ResourceFacts({
  node,
  state,
  id,
  qualifiedName,
  tableName,
}: {
  node: string;
  state: LineageState;
  id: string;
  qualifiedName: string;
  tableName: string;
}) {
  const raw = id.startsWith("raw_table:");
  const inventory = useQuery({
    ...lineageQuery(node, state),
    placeholderData: keepPreviousData,
  });
  const profile = useQuery({
    ...profileQuery(raw, raw ? id.slice("raw_table:".length) : tableName),
    enabled: false,
  });
  const root = inventory.data?.root;
  const freshness = root?.data_freshness;
  const loaded =
    freshness?.inputs.find((input) => input.node_id === id)?.loaded_at ??
    freshness?.inputs.reduce<string | null>(
      (oldest, input) =>
        input.loaded_at &&
        (!oldest || Date.parse(input.loaded_at) < Date.parse(oldest))
          ? input.loaded_at
          : oldest,
      null,
    ) ??
    null;
  const stamp = raw ? loaded : freshness?.transformed_at;
  const rows = profile.data?.profile?.row_count;
  return (
    <div className="resource-facts">
      {root?.layer && (
        <span className="resource-fact resource-layer">{root.layer}</span>
      )}
      {root?.materialization && (
        <span className="resource-fact">{root.materialization}</span>
      )}
      {rows !== undefined && (
        <span className="resource-fact">
          {rows.toLocaleString("en-GB")}{" "}
          {profile.data?.profile?.sampled ? "sampled rows" : "rows"}
        </span>
      )}
      {stamp && (
        <span className="resource-fact">
          {raw ? "Loaded" : "Rebuilt"}{" "}
          <time dateTime={stamp} title={utcDateTime(new Date(stamp))}>
            {utcDateTime(new Date(stamp))}
          </time>
        </span>
      )}
      {!raw && <ModelTestsBadge name={tableName} />}
      <button
        type="button"
        className="mb-button resource-copy"
        title={qualifiedName}
        onClick={() => {
          copyText(qualifiedName).then(
            () => {
              announce("Copied the name");
            },
            () => {
              announce("Select the name to copy it");
            },
          );
        }}
      >
        <Copy aria-hidden="true" size={14} strokeWidth={2} />
        Copy name
      </button>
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
      <code className="text-meta text-ink-muted break-all">
        {qualifiedName}
      </code>
      {table?.description && (
        <p className="page-note mt-1">
          <strong>Grain</strong>
          {" · "}
          {table.description}
        </p>
      )}
      <ResourceFacts
        node={node}
        state={state}
        id={id}
        qualifiedName={qualifiedName}
        tableName={tableName}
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
