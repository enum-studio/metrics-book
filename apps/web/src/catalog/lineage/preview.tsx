import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Table2, X } from "lucide-react";
import { forwardRef } from "react";
import Markdown from "react-markdown";
import { modelTestsQuery } from "../../api/catalog";
import { ReadableName } from "../../shell/page";
import { SideSheet } from "../../shell/side-sheet";
import { sentence } from "../../shell/text";
import { FreshnessCardFacts } from "../data-freshness";
import { ModelPreview, RawTablePreview } from "../models/material";
import { nodeCaption } from "./card";
import {
  columnNames,
  nodeColumnsQuery,
  rowsRefused,
  rowsTarget,
  type RowsTarget,
} from "./detail";
import type { Graph, LineageNode } from "./graph";
import { FullPageLink, hasFullPage } from "./inspect";

/** How many columns the preview names before "and N more". */
const FIRST_COLUMNS = 8;

/** A node's layer as a heading reads it. */
export const layerOf = (node: LineageNode) =>
  node.node_kind === "metric" ? "Metric" : sentence(node.layer);

/** The row count a profile already holds; the preview never asks for one. */
function useCachedRows(target: RowsTarget | undefined) {
  const client = useQueryClient();
  if (!target) return undefined;
  const data: unknown = client.getQueryData([
    "catalog",
    target.kind === "model" ? "model-profile" : "raw-table-profile",
    target.name,
  ]);
  const profile =
    typeof data === "object" && data !== null && "profile" in data
      ? data.profile
      : undefined;
  return typeof profile === "object" &&
    profile !== null &&
    "row_count" in profile &&
    typeof profile.row_count === "number"
    ? profile.row_count
    : undefined;
}

/** The short test line of a dbt model's latest build. */
function TestsFact({ name }: { name: string }) {
  const tests = useQuery(modelTestsQuery(name));
  const counts = tests.data?.latest_build?.counts;
  if (!tests.data || tests.data.tests.length === 0) return null;
  const text = !counts
    ? "No results yet"
    : counts.fail + counts.error > 0
      ? `${String(counts.fail + counts.error)} failing`
      : counts.warn > 0
        ? `${String(counts.warn)} warn`
        : `${String(counts.pass)} passing`;
  const tone =
    counts && counts.fail + counts.error > 0
      ? "text-worse"
      : counts && counts.warn > 0
        ? "text-warning"
        : "";
  return (
    <div>
      <dt>Tests</dt>
      <dd className={tone}>{text}</dd>
    </div>
  );
}

/**
 * The preview docked inside the canvas when a card is picked: what the node is,
 * its facts and first columns, what it reads from and what uses it, and the way
 * to its full page and its rows. On a narrow canvas it is a sheet from the
 * bottom. Neighbours are the drawn graph's, which the API already limited to
 * what this reader may see.
 */
export const DockedPreview = forwardRef<
  HTMLElement,
  {
    id: string;
    node: LineageNode;
    graph: Pick<Graph, "nodes" | "edges">;
    current?: string;
    onMove: (id: string) => void;
    onClose: () => void;
    onRows: (target: RowsTarget, node: LineageNode) => void;
  }
>(function DockedPreview(
  { id, node, graph, current, onMove, onClose, onRows },
  ref,
) {
  const client = useQueryClient();
  const detail = useQuery(nodeColumnsQuery(node.id));
  const target = rowsTarget(node);
  // Rows the API already refused this reader are not offered again, as in the
  // card's menu. Read when the dock draws, which it does when the sheet closes.
  const readable = target !== undefined && !rowsRefused(client, target);
  const rows = useCachedRows(
    node.node_kind === "dbt_model" || node.node_kind === "raw_table"
      ? target
      : undefined,
  );
  const columns = columnNames(detail.data, node.id);
  const byId = new Map(graph.nodes.map((entry) => [entry.id, entry]));
  const neighbours = (ids: string[]) =>
    [...new Set(ids)].flatMap((other) => {
      const found = byId.get(other);
      return found && found.id !== "more-upstream" ? [found] : [];
    });
  const reads = neighbours(
    graph.edges
      .filter((edge) => edge.child_id === node.id)
      .map((edge) => edge.parent_id),
  );
  const used = neighbours(
    graph.edges
      .filter((edge) => edge.parent_id === node.id)
      .map((edge) => edge.child_id),
  );
  const titleId = `${id}-title`;
  const list = (title: string, entries: LineageNode[]) =>
    entries.length > 0 && (
      <section className="lineage-pv-sec">
        <h3>
          {title} <span className="lineage-pv-count">{entries.length}</span>
        </h3>
        <ul className="lineage-pv-list">
          {entries.map((entry) => (
            <li key={entry.id}>
              <button
                type="button"
                className="lineage-pv-node"
                onClick={() => {
                  onMove(entry.id);
                }}
              >
                <span className="lineage-pv-layer">{layerOf(entry)}</span>
                <span className="lineage-pv-name">
                  {entry.label ?? <ReadableName value={entry.name} />}
                </span>
                <ChevronRight aria-hidden="true" size={14} />
              </button>
            </li>
          ))}
        </ul>
      </section>
    );
  return (
    <aside
      ref={ref}
      id={id}
      className="lineage-preview nodrag nopan nowheel"
      aria-labelledby={titleId}
    >
      <div className="lineage-pv-head">
        <div className="min-w-0">
          <p className="lineage-pv-kind">
            {layerOf(node)} · {nodeCaption(node)}
          </p>
          <h2 className="lineage-pv-title" id={titleId} tabIndex={-1}>
            {node.label ?? <ReadableName value={node.name} />}
          </h2>
        </div>
        <button
          type="button"
          className="icon-button"
          aria-label="Close the preview"
          title="Close (Esc)"
          onClick={onClose}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      <div className="lineage-pv-doc">
        {node.description ? (
          <Markdown allowedElements={[]} unwrapDisallowed>
            {node.description}
          </Markdown>
        ) : (
          "No description has been published."
        )}
      </div>
      <dl className="lineage-pv-facts">
        {rows !== undefined && (
          <div>
            <dt>Rows</dt>
            <dd>{rows.toLocaleString("en-GB")}</dd>
          </div>
        )}
        {columns.length > 0 && (
          <div>
            <dt>{node.node_kind === "metric" ? "Fields" : "Columns"}</dt>
            <dd>
              {columns.length}
              {detail.data?.root?.columns_truncated ? "+" : ""}
            </dd>
          </div>
        )}
        {node.node_kind === "dbt_model" && <TestsFact name={node.name} />}
      </dl>
      {node.data_freshness && (
        <FreshnessCardFacts freshness={node.data_freshness} />
      )}
      {(detail.isPending || columns.length > 0) && (
        <section className="lineage-pv-sec">
          <h3>{node.node_kind === "metric" ? "Fields it uses" : "Columns"}</h3>
          {detail.isPending ? (
            <p className="lineage-pv-note" data-loading="">
              Loading columns…
            </p>
          ) : (
            <div className="lineage-pv-cols">
              {columns.slice(0, FIRST_COLUMNS).map((name) => (
                <code key={name}>{name}</code>
              ))}
              {columns.length > FIRST_COLUMNS && (
                <span className="lineage-pv-note">
                  and {columns.length - FIRST_COLUMNS} more
                </span>
              )}
            </div>
          )}
        </section>
      )}
      {list("Reads from", reads)}
      {list("Used by", used)}
      {(readable || hasFullPage(node, current)) && (
        <div className="lineage-pv-actions">
          <FullPageLink
            node={node}
            current={current}
            label="View full page"
            primary
          />
          {readable && (
            <button
              type="button"
              className="mb-button"
              onClick={() => {
                onRows(target, node);
              }}
            >
              <Table2 aria-hidden="true" size={15} strokeWidth={2} />
              Preview rows
            </button>
          )}
        </div>
      )}
    </aside>
  );
});

/**
 * A node's rows in a sheet that opens at once and fills in: the model or raw
 * table preview route, which Cerbos decides and the audit log records.
 */
export function RowsSheet({
  target,
  node,
  onClose,
}: {
  target: RowsTarget;
  node: LineageNode;
  onClose: () => void;
}) {
  return (
    <SideSheet
      label={`Rows of ${node.label ?? node.name}`}
      heading={
        <>
          <span>
            {target.kind === "model" ? "dbt model" : "Raw table"} · sample rows
          </span>
          <p className="text-ui font-semibold text-ink wrap-anywhere">
            <ReadableName value={target.name} />
          </p>
        </>
      }
      opener={null}
      onClose={onClose}
      width="sm:max-w-6xl"
    >
      {target.kind === "model" ? (
        <ModelPreview
          name={target.name}
          columns={node.columns}
          materialization={node.materialization}
        />
      ) : (
        <RawTablePreview name={target.name} />
      )}
      <p className="page-note mt-3">
        Read through the same access rules as every query, and recorded in the
        audit log.
      </p>
    </SideSheet>
  );
}
