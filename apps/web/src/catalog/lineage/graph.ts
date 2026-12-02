import dagre from "@dagrejs/dagre";
import type { Edge, Node } from "@xyflow/react";
import type { paths } from "../../api/schema";
import { sentence } from "../../shell/text";
import type { LineageState } from "../../url-state";

export type Answer =
  paths["/api/v1/lineage/{node}"]["get"]["responses"][200]["content"]["application/json"];
export type LineageNode = Extract<Answer["nodes"][number], { kind: "node" }>;
export type Graph = {
  nodes: LineageNode[];
  edges: Answer["edges"];
  truncated: boolean;
  depth_limited?: boolean;
  root?: LineageNode;
  /** The requested model's columns with their policy tags, kept for the chips
   * on their column nodes when the model itself is not drawn. */
  tagged?: LineageNode["columns"];
};

export function depthLimited(answer: Answer) {
  return (
    answer.depth_limited === true ||
    (answer.depth === 10 &&
      answer.nodes.some((node) =>
        node.kind === "group"
          ? node.members.some((member) => member.depth >= 10)
          : node.depth >= 10,
      ))
  );
}

function reach(
  edges: Graph["edges"],
  start: string,
  up: boolean,
  depth = Infinity,
) {
  const found = new Set([start]);
  let frontier = [start];
  for (let step = 0; step < depth && frontier.length; step++) {
    const next = edges
      .filter((e) => frontier.includes(up ? e.child_id : e.parent_id))
      .map((e) => (up ? e.parent_id : e.child_id))
      .filter((id) => !found.has(id));
    next.forEach((id) => found.add(id));
    frontier = next;
  }
  return found;
}
export function trace(edges: Graph["edges"], start: string) {
  return new Set([...reach(edges, start, true), ...reach(edges, start, false)]);
}
/**
 * The nodes on the way between a picked node and the roots, whichever side of
 * them it sits on. A node on no path to a root, or a root itself, gets its
 * whole reach instead, so a trace always shows something.
 */
export function pathTo(
  edges: Graph["edges"],
  roots: readonly string[],
  picked: string,
) {
  if (roots.includes(picked)) return trace(edges, picked);
  const below = reach(edges, picked, false),
    above = reach(edges, picked, true);
  const path = new Set<string>();
  for (const root of roots) {
    if (below.has(root)) {
      const into = reach(edges, root, true);
      for (const id of below) if (into.has(id)) path.add(id);
    } else if (above.has(root)) {
      const out = reach(edges, root, false);
      for (const id of above) if (out.has(id)) path.add(id);
    }
  }
  return path.size > 1 ? path : trace(edges, picked);
}
export function selectGraph(
  graph: Graph,
  root: string,
  state: LineageState,
): Graph {
  const model = graph.root ?? graph.nodes.find((node) => node.id === root);
  const roots =
    state.level === "columns" && model?.columns !== undefined
      ? model.columns.map((column) => column.id)
      : [root];
  const edges = graph.edges.filter(
    (e) =>
      state.metrics ||
      !graph.nodes.some(
        (n) =>
          n.node_kind === "metric" &&
          n.id !== root &&
          (n.id === e.parent_id || n.id === e.child_id),
      ),
  );
  let ids = new Set(
    roots.flatMap((root) => [
      ...reach(edges, root, true, state.up),
      ...reach(edges, root, false, state.down),
    ]),
  );
  if (state.compare !== undefined) {
    const between = (start: string, end: string) => {
      const forward = reach(edges, start, false),
        backward = reach(edges, end, true);
      return [...forward].filter((id) => backward.has(id));
    };
    const targets =
      state.level === "columns"
        ? graph.nodes
            .filter(
              (node) =>
                node.id === state.compare || node.table?.id === state.compare,
            )
            .map((node) => node.id)
        : [state.compare];
    ids = new Set(
      roots.flatMap((root) =>
        targets.flatMap((target) => [
          ...between(root, target),
          ...between(target, root),
        ]),
      ),
    );
  }
  // Breadth first order keeps the root and its nearest neighbours when capped.
  const ordered: LineageNode[] = [];
  const remaining = new Map(
    graph.nodes.filter((n) => ids.has(n.id)).map((n) => [n.id, n]),
  );
  let frontier = roots;
  while (frontier.length) {
    for (const id of frontier) {
      const node = remaining.get(id);
      if (node !== undefined) {
        ordered.push(node);
        remaining.delete(id);
      }
    }
    frontier = [...remaining.keys()].filter((id) =>
      edges.some(
        (e) =>
          (e.parent_id === id && frontier.includes(e.child_id)) ||
          (e.child_id === id && frontier.includes(e.parent_id)),
      ),
    );
  }
  const nodes = ordered.slice(0, 80),
    kept = new Set(nodes.map((n) => n.id));
  const tagged = model?.columns?.filter(marked);
  return {
    ...(graph.root ? { root: graph.root } : {}),
    ...(tagged?.length ? { tagged } : {}),
    nodes,
    edges: edges.filter((e) => kept.has(e.parent_id) && kept.has(e.child_id)),
    truncated:
      graph.truncated ||
      ordered.length > 80 ||
      (state.level === "columns" &&
        (model?.columns_truncated === true ||
          (model?.columns?.length ?? 0) > 80)),
    depth_limited: graph.depth_limited,
  };
}
/** A lineage column's policy tags, as the chips read them. */
export type ColumnTags = Pick<
  NonNullable<LineageNode["columns"]>[number],
  | "policy_tags"
  | "policy_tags_fallback"
  | "policy_tags_unfit"
  | "policy_tags_lineage_untagged"
>;
/** Whether a column carries a tag or a lineage lock its card shows. */
function marked(column: ColumnTags): boolean {
  return Boolean(
    column.policy_tags?.length || column.policy_tags_lineage_untagged?.length,
  );
}
/**
 * The height a card's row of policy tag chips adds, so the chips sit inside
 * its border (`.lineage-tagged` in lineage.css).
 */
export const TAG_ROW_HEIGHT = 24;
export function layout(
  graph: Graph,
  root: string,
  level: LineageState["level"],
  compact = false,
  vertical = false,
) {
  const nodeWidth = vertical ? 144 : compact ? 200 : 280,
    nodeHeight = compact ? 128 : 148;
  const ranks = new dagre.graphlib.Graph()
    .setGraph({
      rankdir: vertical ? "TB" : "LR",
      ranksep: compact ? 32 : 80,
      nodesep: compact ? 16 : 32,
      marginx: vertical ? 4 : 24,
      marginy: 24,
    })
    .setDefaultEdgeLabel(() => ({}));
  const wideRoot =
    vertical &&
    graph.nodes.some((node) => node.id === root && node.node_kind === "metric");
  const rootWidth = wideRoot ? 248 : nodeWidth;
  // The policy tags the API returns for the requested model's columns, by
  // column id, for the chips on those column nodes.
  const model = graph.root ?? graph.nodes.find((node) => node.id === root);
  const tags = new Map(
    (graph.tagged ?? model?.columns ?? []).flatMap((column) =>
      marked(column) ? [[column.id, column] as const] : [],
    ),
  );
  const size = (node: LineageNode) =>
    compact && node.id === "more-upstream"
      ? { width: 160, height: 40 }
      : {
          width: node.id === root ? rootWidth : nodeWidth,
          height:
            tags.has(node.id) || marked(node)
              ? nodeHeight + TAG_ROW_HEIGHT
              : nodeHeight,
        };
  graph.nodes.forEach((n) => ranks.setNode(n.id, size(n)));
  graph.edges.forEach((e) => ranks.setEdge(e.parent_id, e.child_id));
  dagre.layout(ranks);
  const nodes: Node<{
    node: LineageNode;
    root: boolean;
    vertical: boolean;
    expand?: () => void;
    column?: ColumnTags;
  }>[] = graph.nodes.map((node) => ({
    id: node.id,
    type: "lineage",
    position: {
      x: ranks.node(node.id).x - size(node).width / 2,
      y: ranks.node(node.id).y - size(node).height / 2,
    },
    data: {
      node,
      vertical,
      root:
        node.id === root || (level === "columns" && node.table?.id === root),
      // The requested model's columns come with the root; any other column
      // node carries its own tags.
      ...(tags.has(node.id)
        ? { column: tags.get(node.id) }
        : marked(node)
          ? { column: node }
          : {}),
    },
  }));
  const edges = graph.edges.map(
    (e, i) =>
      ({
        id: `${e.parent_id}:${e.child_id}:${String(i)}`,
        source: e.parent_id,
        target: e.child_id,
        className: `lineage-${level === "columns" ? e.edge_type : "model"}`,
        ariaLabel: sentence(e.edge_type),
        data: { edgeType: e.edge_type },
      }) satisfies Edge<{ edgeType: string }>,
  );
  return {
    nodes,
    edges,
    rootWidth,
    nodeHeight,
    width: ranks.graph().width ?? 0,
    height: ranks.graph().height ?? 0,
  };
}

export function compactGraph(
  graph: Graph,
  root: string,
  state: LineageState,
): Graph {
  const upstream = selectGraph(graph, root, { ...state, up: 10, down: 0 });
  const shown = selectGraph(upstream, root, state);
  // At the default depth, give the root and its two closest inputs readable cards.
  // Explicitly expanding the preview still exposes the whole authorized graph.
  const first = shown.nodes[0];
  let visible = shown.nodes;
  if (
    state.up === 1 &&
    state.down === 0 &&
    !state.compare &&
    first?.id === root &&
    visible.length > 3
  ) {
    const parents = visible
      .slice(1)
      .sort(
        (a, b) =>
          Number(b.node_kind === "metric") - Number(a.node_kind === "metric"),
      );
    visible = [first, ...parents.slice(0, 2)];
  }
  const ids = new Set(visible.map((node) => node.id));
  const omitted = new Set(
    upstream.nodes.filter((node) => !ids.has(node.id)).map((node) => node.id),
  );
  const origin = shown.nodes.find((node) => node.id === root);
  if (omitted.size === 0 || !origin) return shown;
  const frontier = upstream.edges.filter(
    (edge) => ids.has(edge.child_id) && omitted.has(edge.parent_id),
  );
  return {
    ...shown,
    nodes: [
      ...visible,
      {
        ...origin,
        id: "more-upstream",
        name: `${String(omitted.size)}${graph.truncated ? "+" : ""} more upstream`,
        label: null,
        node_kind: "source",
        layer: "source",
        table: null,
        depth: state.up + 1,
        description: null,
      },
    ],
    edges: [
      ...shown.edges.filter(
        (edge) => ids.has(edge.parent_id) && ids.has(edge.child_id),
      ),
      ...frontier.map((edge) => ({
        ...edge,
        parent_id: "more-upstream",
        edge_type: "more_upstream",
      })),
    ],
  };
}
