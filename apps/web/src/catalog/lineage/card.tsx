import { Link } from "@tanstack/react-router";
import { Handle, Position, type NodeProps } from "@xyflow/react";
import type { MouseEvent } from "react";
import Markdown from "react-markdown";
import { ReadableName } from "../../shell/page";
import { PolicyTags } from "../../shell/policy-tags";
import { sentence } from "../../shell/text";
import { FreshnessCardFacts } from "../data-freshness";
import { useBoard } from "./board";
import type { layout, LineageNode } from "./graph";

/** A click that asks for a new tab or window, which the link keeps. */
const opensElsewhere = (event: MouseEvent) =>
  event.button !== 0 ||
  event.metaKey ||
  event.ctrlKey ||
  event.shiftKey ||
  event.altKey;

export function NodeCard({
  data,
}: NodeProps<ReturnType<typeof layout>["nodes"][number]>) {
  const { node, root } = data;
  const board = useBoard();
  if (node.id === "more-upstream")
    return (
      <article className="lineage-card lineage-more">
        <Handle
          type="source"
          position={data.vertical ? Position.Bottom : Position.Right}
        />
        <button
          className="nodrag nopan text-accent underline"
          type="button"
          onClick={data.expand}
        >
          {node.name}
        </button>
      </article>
    );
  const peeked = board?.peek === node.id;
  // The name stays a real link: a plain click previews and traces, and a
  // click that asks for a new tab still opens the full page there.
  const link = board
    ? {
        title: "Preview and trace the path",
        "aria-expanded": peeked,
        "aria-controls": peeked ? board.previewId : undefined,
        onClick: (event: MouseEvent) => {
          if (opensElsewhere(event)) return;
          event.preventDefault();
          board.pick(node.id);
        },
        onFocus: () => {
          board.reveal(node.id);
        },
      }
    : {};
  return (
    <article
      className={`lineage-card ${root ? "lineage-root" : ""} ${data.column ? "lineage-tagged" : ""}`}
      data-layer={node.node_kind === "metric" ? "metric" : node.layer}
      data-node-id={node.id}
      {...(board
        ? {
            "data-context-target": "",
            ...board.trigger(() => board.cardMenu(node.id)),
          }
        : {})}
    >
      <Handle
        type="target"
        position={data.vertical ? Position.Top : Position.Left}
      />
      <span className="lineage-layer">
        {node.node_kind === "metric" ? "Metric" : node.layer}
      </span>
      <div
        onClick={(event) => {
          event.stopPropagation();
        }}
        className="nodrag nopan"
      >
        {node.node_kind === "metric" && node.dataset ? (
          <Link
            to="/catalog/metrics/$dataset/$metric"
            params={{ dataset: node.dataset, metric: node.name }}
            {...link}
          >
            <span title={node.name}>{node.label ?? sentence(node.name)}</span>
          </Link>
        ) : (
          <Link
            to="/catalog/lineage/$node"
            params={{ node: node.id }}
            search={(previous) => ({
              ...previous,
              level: node.table ? "columns" : previous.level,
              compare: undefined,
            })}
            {...link}
          >
            {node.node_kind === "dataset" ? (
              (node.label ?? sentence(node.name))
            ) : (
              <ReadableName value={node.name} />
            )}
          </Link>
        )}
      </div>
      <NodeFacts node={node} />
      {data.column && (
        <div
          className="nodrag nopan lineage-tags"
          onClick={(event) => {
            event.stopPropagation();
          }}
        >
          <PolicyTags
            tags={data.column.policy_tags}
            fallback={data.column.policy_tags_fallback}
            unfit={data.column.policy_tags_unfit}
            lineage={data.column.policy_tags_lineage_untagged}
            compact
          />
        </div>
      )}
      <Handle
        type="source"
        position={data.vertical ? Position.Bottom : Position.Right}
      />
    </article>
  );
}

/** What a node is: its dataset, or how dbt builds it, or its kind. */
export function nodeCaption(node: LineageNode) {
  return (
    (node.dataset && `Dataset · ${sentence(node.dataset)}`) ??
    (node.node_kind === "dbt_model"
      ? `dbt · ${node.materialization ?? "model"}`
      : node.node_kind.replaceAll("_", " "))
  );
}

export function NodeFacts({ node }: { node: LineageNode }) {
  const description = node.description;
  return (
    <>
      <p className="lineage-caption">{nodeCaption(node)}</p>
      {node.table && (
        <p className="lineage-owner">
          <ReadableName value={node.table.name} />
        </p>
      )}
      <FreshnessCardFacts freshness={node.data_freshness} />
      {description && !node.data_freshness && (
        // Words only, and HTML shown as the text it is: skipping it would drop
        // the <n> of customer_<n>@example.com.
        <div className="lineage-description">
          <Markdown allowedElements={[]} unwrapDisallowed>
            {description}
          </Markdown>
        </div>
      )}
    </>
  );
}
