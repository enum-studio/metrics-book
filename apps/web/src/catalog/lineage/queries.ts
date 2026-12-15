import { queryOptions } from "@tanstack/react-query";
import { api, read } from "../../api/client";
import type { LineageState } from "../../url-state";
import { depthLimited, selectGraph, type Graph } from "./graph";
import { nodeId } from "./node-id";

export { nodeId };

/**
 * The query state of a view that shows the node alone: a model's
 * documentation, columns, tests, SQL and preview. It asks for no neighbour,
 * so the API answers without walking the graph, and every such view shares
 * one cached answer.
 */
export const rootOnly = (state: LineageState): LineageState => ({
  ...state,
  up: 0,
  down: 0,
  metrics: false,
  level: "models",
  compare: undefined,
});

/** The query state of a model's neighbours: what it reads and what reads it. */
export const nextTo = (state: LineageState): LineageState => ({
  ...state,
  up: 1,
  down: 1,
  metrics: true,
  level: "models",
  compare: undefined,
});

export function lineageQuery(node: string, state: LineageState, client = api) {
  return queryOptions({
    queryKey: [
      "lineage",
      node,
      {
        up: state.up,
        down: state.down,
        metrics: state.metrics,
        level: state.level,
        compare: state.compare,
      },
    ],
    queryFn: async ({ signal }): Promise<Graph> => {
      const root = nodeId(node);
      const compare =
        state.compare === undefined ? undefined : nodeId(state.compare);
      const answer = await read(
        client.GET("/api/v1/lineage/{node}", {
          signal,
          params: {
            path: { node: root },
            query: {
              direction:
                compare !== undefined || (state.up > 0 && state.down > 0)
                  ? "both"
                  : state.up > 0
                    ? "up"
                    : "down",
              level: state.level === "models" ? "table" : "column",
              depth: Math.max(1, state.up, state.down),
              up_depth: state.up,
              down_depth: state.down,
              expanded: "true",
              include_metrics: state.metrics ? "true" : "false",
              compare,
            },
          },
        }),
      );
      return selectGraph(
        {
          nodes: answer.nodes.flatMap((node) =>
            node.kind === "node" ? [node] : node.members,
          ),
          edges: answer.edges,
          root: answer.root,
          truncated: answer.truncated,
          depth_limited: depthLimited(answer),
        },
        root,
        { ...state, compare },
      );
    },
  });
}
