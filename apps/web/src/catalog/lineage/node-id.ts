/**
 * A lineage node's id as the api names it: a bare name is a dbt model.
 * Kept apart from the lineage queries so the shell, which loads on every
 * screen, can name a node without loading the graph layout library.
 */
export const nodeId = (node: string) =>
  node.includes(":") ? node : `dbt_model:${node}`;
