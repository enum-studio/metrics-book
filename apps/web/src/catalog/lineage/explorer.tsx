import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Fragment, useMemo, type ReactNode } from "react";
import { ReadableName, Select } from "../../shell/page";
import { sentence } from "../../shell/text";
import { EmptyState, ErrorState, Loading } from "../../shell/states";
import type { LineageState } from "../../url-state";
import { compactGraph, type Graph } from "./graph";
import { DataFreshnessDetails } from "../data-freshness";
import { isMetricId } from "../metric/identity";
import { Canvas } from "./canvas";
import { InspectNode } from "./inspect";
import { lineageQuery, nodeId } from "./queries";
import "@xyflow/react/dist/style.css";
import "./lineage.css";

export function UpstreamMetrics({
  graph,
  root,
}: {
  graph: Graph;
  root: string;
}) {
  const inputs = new Set(
    graph.edges
      .filter((edge) => edge.child_id === root && edge.edge_type === "uses")
      .map((edge) => edge.parent_id),
  );
  const parents = graph.nodes.flatMap((node) =>
    inputs.has(node.id) && node.node_kind === "metric" && node.dataset
      ? [{ ...node, dataset: node.dataset }]
      : [],
  );
  if (!parents.length) return null;
  return (
    <div className="metric-inputs">
      <h3 className="text-meta font-semibold text-ink-secondary">
        Direct metric inputs
      </h3>
      <ul>
        {parents.map((parent) => (
          <li key={parent.id}>
            <Link
              className="link"
              to="/catalog/metrics/$dataset/$metric"
              params={{ dataset: parent.dataset, metric: parent.name }}
            >
              {parent.label ?? sentence(parent.name)}
            </Link>
            <Link
              className="text-meta text-ink-secondary"
              to="/catalog/datasets/$name"
              params={{ name: parent.dataset }}
              title={parent.dataset}
            >
              Dataset · {sentence(parent.dataset)}
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ComparisonNotice({
  graph,
  compare,
}: {
  graph?: Graph;
  compare?: string;
}) {
  return compare !== undefined && graph?.depth_limited ? (
    <p role="status">
      This search stops after 10 steps, so a longer path may exist.
    </p>
  ) : null;
}

export function LineageControls({
  state,
  change,
  compact = false,
  upstreamOnly = false,
  metricRoot = false,
}: {
  state: LineageState;
  change: (patch: Partial<LineageState>) => void;
  compact?: boolean;
  upstreamOnly?: boolean;
  metricRoot?: boolean;
}) {
  const fields = (
    <div className="lineage-fields inline-fields">
      {(upstreamOnly ? (["up"] as const) : (["up", "down"] as const)).map(
        (key) => (
          <label key={key}>
            {key === "up" ? "Upstream steps" : "Downstream steps"}
            <Select
              className="lineage-step-select"
              aria-label={key === "up" ? "Upstream steps" : "Downstream steps"}
              value={state[key]}
              onChange={(event) => {
                change({ [key]: Number(event.target.value) });
              }}
            >
              {[0, 1, 2, 3, 4, 5, ...(state[key] > 5 ? [state[key]] : [])].map(
                (depth) => (
                  <option key={depth} value={depth}>
                    {depth}
                  </option>
                ),
              )}
            </Select>
          </label>
        ),
      )}
      <label>
        Show
        <Select
          className="lineage-level-select"
          aria-label="Show"
          value={state.level}
          onChange={(event) => {
            change({
              level: event.target.value === "columns" ? "columns" : "models",
            });
          }}
        >
          <option value="models">
            {metricRoot ? "Metrics and models" : "Tables"}
          </option>
          <option value="columns">
            {metricRoot ? "Metrics and fields" : "Columns"}
          </option>
        </Select>
      </label>
      {!metricRoot && (
        <label>
          <input
            type="checkbox"
            checked={state.metrics}
            onChange={(event) => {
              change({ metrics: event.target.checked });
            }}
          />{" "}
          Show metrics
        </label>
      )}
      {state.level === "columns" && (
        <p>Thin line: passed through. Dashed: renamed. Bold: transformed.</p>
      )}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const value = new FormData(event.currentTarget).get("compare");
          change({
            compare:
              typeof value === "string" && value.trim() !== ""
                ? value.trim()
                : undefined,
          });
        }}
      >
        <label>
          Show path to
          <input
            name="compare"
            className="field w-44"
            placeholder="Name or ID"
            defaultValue={state.compare}
            key={state.compare}
          />
        </label>
        <button className="mb-button primary" type="submit">
          Show path
        </button>
      </form>
    </div>
  );
  return compact ? (
    <details className="lineage-controls">
      <summary>Options</summary>
      {fields}
    </details>
  ) : (
    <div className="lineage-controls">{fields}</div>
  );
}

export function LineageResult({
  pending,
  error,
  graph,
  children,
}: {
  pending: boolean;
  error: unknown;
  graph?: Graph;
  children?: ReactNode;
}) {
  if (error !== null) return <ErrorState error={error} />;
  if (pending) return <Loading what="lineage" />;
  if (graph?.nodes.length === 0)
    return (
      <EmptyState title="No lineage to show">
        Nothing matches this view. Change the options.
      </EmptyState>
    );
  return <>{children}</>;
}

export function Explorer({
  node,
  state: suppliedState,
  change,
  onModel,
  compact = false,
  preview = false,
}: {
  node: string;
  state: LineageState;
  change: (patch: Partial<LineageState>) => void;
  onModel?: (node: string) => void;
  compact?: boolean;
  preview?: boolean;
}) {
  const column = /^(dbt_column|raw_column):/.test(node);
  const metricRoot = isMetricId(node);
  const state: LineageState = metricRoot
    ? { ...suppliedState, metrics: true }
    : column
      ? { ...suppliedState, level: "columns" }
      : suppliedState;
  const modelView =
    !compact && !preview && nodeId(node).startsWith("dbt_model:")
      ? (suppliedState.view ?? "documentation")
      : undefined;
  const result = useQuery(
    lineageQuery(node, preview ? { ...state, up: 10, down: 0 } : state),
  );
  const data = useMemo(
    () =>
      preview && result.data
        ? compactGraph(result.data, nodeId(node), state)
        : result.data,
    [preview, result.data, node, state],
  );
  const query = {
    ...result,
    data,
  };
  const controls = (
    <LineageControls
      state={state}
      change={(patch) => {
        if (
          patch.level === "models" &&
          column &&
          result.data?.root?.table &&
          onModel
        )
          onModel(result.data.root.table.id);
        else change(patch);
      }}
      compact={compact}
      upstreamOnly={preview}
      metricRoot={metricRoot}
    />
  );
  const plotted =
    query.error === null &&
    query.data !== undefined &&
    query.data.nodes.length > 0;
  if (modelView && modelView !== "lineage") {
    if (query.error) return <ErrorState error={query.error} />;
    if (query.isPending) return <Loading what="model details" />;
    if (!query.data?.root)
      return (
        <EmptyState title="Model unavailable">
          This model has no visible catalog entry.
        </EmptyState>
      );
    return (
      <InspectNode
        key={query.data.root.id}
        node={query.data.root}
        view={modelView}
      />
    );
  }
  return (
    <section
      className={`lineage ${compact ? "lineage-compact" : ""}`}
      aria-label="Lineage"
    >
      {/* A model's overview says how fresh it is, and each card here too. */}
      {!compact && query.data?.root?.node_kind !== "dbt_model" && (
        <DataFreshnessDetails
          freshness={query.data?.root?.data_freshness}
          currentNode={query.data?.root?.id}
          showRebuild={
            !/^(?:raw_|source$|resource$)/u.test(
              query.data?.root?.node_kind ?? "",
            )
          }
        />
      )}
      {!compact &&
        !modelView &&
        query.data?.root &&
        query.data.root.node_kind !== "raw_table" && (
          <InspectNode key={query.data.root.id} node={query.data.root} />
        )}
      {!compact && query.data?.root?.node_kind === "dbt_model" && (
        <h2 className="section-title mb-2">Lineage</h2>
      )}
      {metricRoot && state.up > 0 && result.data && (
        <UpstreamMetrics graph={result.data} root={node} />
      )}
      <ComparisonNotice graph={query.data} compare={state.compare} />
      {state.compare !== undefined && (
        <p>
          Path from <ReadableName value={node.replace(/^[a-z_]+:/u, "")} /> to{" "}
          <ReadableName value={state.compare.replace(/^[a-z_]+:/u, "")} />{" "}
          <button
            className="mb-button"
            type="button"
            onClick={() => {
              change({ compare: undefined });
            }}
          >
            Clear path
          </button>
        </p>
      )}
      {query.data?.truncated && (
        <p role="status">
          Only part of the lineage is shown. Lower the upstream or downstream
          steps to see a smaller view.
        </p>
      )}
      {!plotted && <div className="lineage-status-controls">{controls}</div>}
      <LineageResult
        pending={query.isPending}
        error={query.error}
        graph={query.data}
      >
        {query.data !== undefined && (
          <>
            <div className="lineage-workspace">
              {controls}
              <Canvas
                graph={query.data}
                root={nodeId(node)}
                state={state}
                compact={compact}
                expand={() => {
                  change({ up: 10 });
                }}
              />
            </div>
            {query.data.nodes
              .filter((node) => !compact && node.datasets?.length)
              .map((node) => (
                <p
                  key={node.id}
                  className="lineage-usage text-ui text-ink-secondary"
                >
                  <ReadableName value={node.name} /> is used in{" "}
                  {node.datasets?.map((dataset, index) => (
                    <Fragment key={dataset.id}>
                      {index > 0 && ", "}
                      <Link
                        className="link"
                        to="/catalog/datasets/$name"
                        params={{ name: dataset.name }}
                      >
                        {dataset.label ?? sentence(dataset.name)}
                      </Link>
                    </Fragment>
                  ))}
                </p>
              ))}
          </>
        )}
      </LineageResult>
    </section>
  );
}
