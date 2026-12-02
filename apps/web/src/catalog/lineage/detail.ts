import { queryOptions, type QueryClient } from "@tanstack/react-query";
import { api, ApiError, read } from "../../api/client";
import type { Answer, LineageNode } from "./graph";

/**
 * One node's columns and where each comes from: the lineage route at column
 * level, one step up. A table-level lineage carries columns only for its root,
 * so the docked preview and an edge's popover ask for this when they open.
 */
export function nodeColumnsQuery(id: string, client = api) {
  return queryOptions({
    queryKey: ["lineage-columns", id],
    queryFn: async ({ signal }) => {
      const answer: Answer = await read(
        client.GET("/api/v1/lineage/{node}", {
          signal,
          params: {
            path: { node: id },
            query: {
              direction: "up",
              level: "column",
              depth: 1,
              up_depth: 1,
              expanded: "true",
              include_metrics: "true",
            },
          },
        }),
      );
      return {
        root: answer.root,
        nodes: answer.nodes.flatMap((node) =>
          node.kind === "node" ? [node] : node.members,
        ),
        edges: answer.edges,
      };
    },
    staleTime: 5 * 60_000,
    retry: false,
  });
}
export type NodeColumns = Awaited<
  ReturnType<NonNullable<ReturnType<typeof nodeColumnsQuery>["queryFn"]>>
>;

/** The names a node holds: its own columns, or the fields a metric uses. */
export function columnNames(detail: NodeColumns | undefined, id: string) {
  const own = detail?.root?.columns;
  if (own?.length) return own.map((column) => column.name);
  if (!detail) return [];
  const parents = new Set(
    detail.edges.filter((edge) => edge.child_id === id).map((e) => e.parent_id),
  );
  return detail.nodes
    .filter((node) => parents.has(node.id))
    .map((node) => node.name);
}

/** Whether a column node belongs to a table node, by its table or its id. */
function belongs(column: LineageNode, table: LineageNode) {
  if (column.table?.id === table.id) return true;
  const qualified = column.id.slice(column.id.indexOf(":") + 1);
  return qualified.startsWith(`${table.name}.`);
}

/**
 * The columns one step reads from its parent: the child's column lineage, kept
 * to parent columns of that parent table, each with what it becomes.
 */
export function stepColumns(
  detail: NodeColumns | undefined,
  parent: LineageNode,
) {
  if (!detail) return [];
  const byId = new Map(detail.nodes.map((node) => [node.id, node]));
  const seen = new Map<string, { from: string; into: string[] }>();
  for (const edge of detail.edges) {
    const from = byId.get(edge.parent_id);
    if (!from || !belongs(from, parent)) continue;
    // A child the answer leaves out is one this reader may not see: its id
    // never reaches the screen.
    const child = byId.get(edge.child_id);
    if (!child) continue;
    const into = child.name;
    const entry = seen.get(from.id) ?? { from: from.name, into: [] };
    if (!entry.into.includes(into)) entry.into.push(into);
    seen.set(from.id, entry);
  }
  return [...seen.values()].sort((a, b) => a.from.localeCompare(b.from));
}

/** Where a node's rows can be previewed: the model or raw table preview route. */
export type RowsTarget = { kind: "model" | "raw table"; name: string };
export function rowsTarget(node: LineageNode): RowsTarget | undefined {
  const table =
    node.node_kind === "dbt_model" || node.node_kind === "raw_table"
      ? { id: node.id, name: node.name }
      : node.node_kind === "dbt_column" || node.node_kind === "raw_column"
        ? node.table
        : null;
  if (!table) return undefined;
  if (table.id.startsWith("dbt_model:"))
    return { kind: "model", name: table.id.slice("dbt_model:".length) };
  if (table.id.startsWith("raw_table:"))
    return { kind: "raw table", name: table.id.slice("raw_table:".length) };
  return undefined;
}
/** The query key the preview routes cache under (`ModelPreview`, `RawTablePreview`). */
export function rowsKey(target: RowsTarget) {
  return [
    "catalog",
    target.kind === "model" ? "model-preview" : "raw-table-preview",
    target.name,
  ];
}
/**
 * Whether the API has already refused this reader the node's rows. The SPA
 * decides no permission: it only stops offering what the API said no to.
 */
export function rowsRefused(client: QueryClient, target: RowsTarget) {
  const error = client.getQueryState(rowsKey(target))?.error;
  return error instanceof ApiError && error.status === 403;
}
