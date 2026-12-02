import { expect, it } from "vitest";
import {
  compactGraph,
  layout,
  depthLimited,
  selectGraph,
  TAG_ROW_HEIGHT,
  pathTo,
  trace,
  type Graph,
  type LineageNode,
  type Answer,
} from "./graph";

const node = (
  id: string,
  node_kind: LineageNode["node_kind"] = "dbt_model",
): LineageNode => ({
  kind: "node",
  id,
  name: id,
  label: null,
  node_kind,
  layer: "mart",
  depth: 0,
  from_template: false,
  table: null,
});
const edge = (
  parent_id: string,
  child_id: string,
  edge_type = "depends_on",
) => ({ parent_id, child_id, edge_type, level: "table" as const });
const graph: Graph = {
  nodes: [
    node("raw"),
    node("stage"),
    node("mart"),
    node("other"),
    node("metric", "metric"),
  ],
  edges: [
    edge("raw", "stage"),
    edge("stage", "mart"),
    edge("stage", "other"),
    edge("mart", "metric", "uses"),
  ],
  truncated: false,
};
const state = { up: 1, down: 1, metrics: false, level: "models" as const };

it("starts a model's column view at its listed fields and accents those roots", () => {
  const column = {
    ...node("column", "dbt_column"),
    table: { id: "model", name: "model" },
  };
  const data: Graph = {
    nodes: [
      {
        ...node("model"),
        columns: [{ id: "column", name: "column", kind: "dbt_column" }],
      },
      column,
      node("source", "raw_column"),
    ],
    edges: [edge("source", "column")],
    truncated: false,
  };
  const selected = selectGraph(data, "model", {
    ...state,
    level: "columns",
    down: 0,
  });
  expect(selected.nodes.map((node) => node.id)).toEqual(["column", "source"]);
  expect(
    layout(selected, "model", "columns").nodes.find(
      (node) => node.id === "column",
    )?.data.root,
  ).toBe(true);
});

it("gives each tagged column node of the requested model its policy tags", () => {
  const pii = {
    name: "pii",
    description: "Identifies a person.",
    masked: true as const,
    mask: "sha256" as const,
  };
  const data: Graph = {
    nodes: [
      {
        ...node("model"),
        columns: [
          {
            id: "email",
            name: "email",
            kind: "dbt_column",
            policy_tags: [pii],
            policy_tags_fallback: true,
          },
          { id: "id", name: "id", kind: "dbt_column" },
        ],
      },
      { ...node("email", "dbt_column"), table: { id: "model", name: "model" } },
      { ...node("id", "dbt_column"), table: { id: "model", name: "model" } },
    ],
    edges: [],
    truncated: false,
  };
  // The model itself is not drawn at column level; its tags still reach the chips.
  const selected = selectGraph(data, "model", { ...state, level: "columns" });
  expect(selected.nodes.map((each) => each.id)).toEqual(["email", "id"]);
  const drawn = new Map(
    layout(selected, "model", "columns").nodes.map((each) => [
      each.id,
      each.data.column,
    ]),
  );
  expect(drawn.get("email")).toMatchObject({
    policy_tags: [pii],
    policy_tags_fallback: true,
  });
  expect(drawn.get("id")).toBeUndefined();
  // A card with chips is one tag row taller, so they sit inside its border.
  const alone = (id: string) =>
    layout(
      { ...selected, nodes: selected.nodes.filter((each) => each.id === id) },
      "model",
      "columns",
    ).height;
  expect(alone("email") - alone("id")).toBe(TAG_ROW_HEIGHT);
});

it("gives an upstream column node its own policy tags", () => {
  const pii = {
    name: "pii",
    description: "Identifies a person.",
    masked: true as const,
    mask: "sha256" as const,
  };
  const data: Graph = {
    nodes: [
      node("model"),
      { ...node("email", "dbt_column"), table: { id: "model", name: "model" } },
      {
        ...node("raw_email", "raw_column"),
        policy_tags: [pii],
        masked: true,
      },
    ],
    edges: [
      {
        parent_id: "raw_email",
        child_id: "email",
        edge_type: "pass_through",
        level: "column",
      },
    ],
    truncated: false,
  };
  const selected = selectGraph(data, "email", { ...state, level: "columns" });
  const drawn = new Map(
    layout(selected, "email", "columns").nodes.map((each) => [
      each.id,
      each.data.column,
    ]),
  );
  expect(drawn.get("raw_email")).toMatchObject({ policy_tags: [pii] });
  expect(drawn.get("email")).toBeUndefined();
});

it("keeps a reached 10-hop comparison limit even when the target was not reached", () => {
  const answer: Answer = {
    node: "root",
    nodes: [{ ...node("end"), depth: 10 }],
    edges: [],
    depth: 10,
    direction: "both",
    level: "table",
    truncated: false,
    hidden_count: 0,
    catalog: { git_sha: "sample", synced_at: "2026-11-01T00:00:00Z" },
  };
  expect(depthLimited(answer)).toBe(true);
  expect(depthLimited({ ...answer, depth: 5 })).toBe(false);
  expect(
    depthLimited({ ...answer, nodes: [{ ...node("end"), depth: 9 }] }),
  ).toBe(false);
  expect(
    depthLimited({
      ...answer,
      nodes: [
        {
          kind: "group",
          id: "group:far",
          first: "near",
          last: "far",
          members: [{ ...node("far"), depth: 10 }],
        },
      ],
    }),
  ).toBe(true);
  const selected = selectGraph({ ...graph, depth_limited: true }, "mart", {
    ...state,
    compare: "beyond_limit",
  });
  expect(selected.nodes).toEqual([]);
  expect(selected.depth_limited).toBe(true);
});

it("warns for either a server column cut or more columns than the canvas holds", () => {
  const data: Graph = {
    nodes: [node("field", "dbt_column")],
    edges: [],
    truncated: false,
    root: {
      ...node("model"),
      columns: [{ id: "field", name: "field", kind: "dbt_column" }],
      columns_truncated: true,
    },
  };
  expect(
    selectGraph(data, "model", { ...state, level: "columns" }).truncated,
  ).toBe(true);
  expect(
    selectGraph(
      {
        ...data,
        root: {
          ...data.root,
          ...node("model"),
          columns_truncated: false,
          columns: Array.from({ length: 81 }, (_, index) => ({
            id: String(index),
            name: String(index),
            kind: "dbt_column" as const,
          })),
        },
      },
      "model",
      { ...state, level: "columns" },
    ).truncated,
  ).toBe(true);
});

it("keeps each depth independent, including zero, and metrics opt-in", () => {
  expect(
    selectGraph(graph, "mart", { ...state, up: 0 }).nodes.map((n) => n.id),
  ).toEqual(["mart"]);
  expect(
    selectGraph(graph, "mart", { ...state, up: 2, metrics: true })
      .nodes.map((n) => n.id)
      .sort(),
  ).toEqual(["mart", "metric", "raw", "stage"]);
});
it("lights ancestors and descendants without walking sideways through a sibling", () => {
  expect([...trace(graph.edges, "mart")].sort()).toEqual([
    "mart",
    "metric",
    "raw",
    "stage",
  ]);
});
it("compares only paths between the two nodes, in either direction", () => {
  for (const compare of ["raw", "metric"])
    expect(
      selectGraph(graph, "mart", {
        ...state,
        up: 5,
        down: 5,
        metrics: true,
        compare,
      })
        .nodes.map((n) => n.id)
        .sort(),
    ).toEqual(
      compare === "raw" ? ["mart", "raw", "stage"] : ["mart", "metric"],
    );
  expect(
    selectGraph(graph, "mart", { ...state, compare: "other" }).nodes,
  ).toEqual([]);
});
it("caps the nearest 80 nodes, retains the root, and warns about local or server cuts", () => {
  const large = {
    nodes: Array.from({ length: 90 }, (_, i) => node(String(i))),
    edges: Array.from({ length: 89 }, (_, i) => edge("89", String(i))),
    truncated: false,
  };
  const selected = selectGraph(large, "89", state);
  expect(selected.nodes).toHaveLength(80);
  expect(selected.nodes[0]?.id).toBe("89");
  expect(selected.edges).toHaveLength(79);
  expect(selected.truncated).toBe(true);
  expect(
    selectGraph({ ...graph, truncated: true }, "mart", state).truncated,
  ).toBe(true);
});
it("lays out parents to the left and keeps column edge types as distinct classes", () => {
  const result = layout(
    {
      ...graph,
      edges: [
        edge("raw", "stage", "rename"),
        edge("stage", "mart", "transformation"),
        edge("mart", "metric", "pass_through"),
      ],
    },
    "mart",
    "columns",
  );
  expect(result.nodes.find((n) => n.id === "raw")?.position.x).toBeLessThan(
    result.nodes.find((n) => n.id === "stage")?.position.x ?? 0,
  );
  expect(result.edges.map((e) => e.className)).toEqual([
    "lineage-rename",
    "lineage-transformation",
    "lineage-pass_through",
  ]);
});

it("counts omitted visible ancestors in an expandable compact node", () => {
  const state = { up: 1, down: 0, metrics: true, level: "models" as const };
  const compact = compactGraph(graph, "metric", state);
  expect(compact.nodes.find((node) => node.id === "more-upstream")?.name).toBe(
    "2 more upstream",
  );
  expect(compact.edges).toContainEqual({
    parent_id: "more-upstream",
    child_id: "mart",
    level: "table",
    edge_type: "more_upstream",
  });
  expect(
    compactGraph(graph, "metric", { ...state, up: 10 }).nodes.some(
      (node) => node.id === "more-upstream",
    ),
  ).toBe(false);
});

it("keeps the inspected model and its column list when the diagram contains only columns", () => {
  const root: LineageNode = {
    ...node("dbt_model:campaign"),
    columns: [
      {
        id: "dbt_column:campaign.impressions",
        name: "impressions",
        kind: "dbt_column",
      },
    ],
  };
  const result = selectGraph(
    {
      root,
      nodes: [node("dbt_column:campaign.impressions", "dbt_column")],
      edges: [],
      truncated: false,
    },
    root.id,
    { ...state, level: "columns" },
  );
  expect(result.root).toEqual(root);
  expect(result.nodes.map((entry) => entry.id)).toEqual([
    "dbt_column:campaign.impressions",
  ]);
});

it("keeps direct metrics first in a compact preview and expands every authorized input", () => {
  const state = { up: 1, down: 0, metrics: true, level: "columns" as const };
  const inputs = [
    node("first", "dimension"),
    node("second", "dimension"),
    node("base", "metric"),
    node("fourth", "dimension"),
  ];
  const wide = {
    ...graph,
    truncated: true,
    nodes: [node("ratio", "metric"), ...inputs],
    edges: inputs.map((input) => edge(input.id, "ratio")),
  };
  const preview = compactGraph(wide, "ratio", state);
  expect(preview.nodes.map((item) => item.id)).toEqual([
    "ratio",
    "base",
    "first",
    "more-upstream",
  ]);
  expect(preview.nodes.at(-1)?.name).toBe("2+ more upstream");
  expect(compactGraph(wide, "ratio", { ...state, up: 10 }).edges).toEqual(
    wide.edges,
  );
});

it("traces the nodes between a picked node and the root, on either side of it", () => {
  const edges = [
    edge("raw", "stage"),
    edge("side", "stage"),
    edge("stage", "mart"),
    edge("other", "mart"),
    edge("mart", "metric"),
    edge("metric", "report"),
    edge("metric", "page"),
  ];
  expect([...pathTo(edges, ["mart"], "raw")].sort()).toEqual([
    "mart",
    "raw",
    "stage",
  ]);
  expect([...pathTo(edges, ["mart"], "report")].sort()).toEqual([
    "mart",
    "metric",
    "report",
  ]);
  // The root itself, or a node on no path to it, gets its whole reach.
  expect(pathTo(edges, ["mart"], "mart")).toEqual(trace(edges, "mart"));
  expect(pathTo([edge("a", "b")], ["mart"], "a")).toEqual(
    trace([edge("a", "b")], "a"),
  );
  // Several roots, as column lineage has: the union of the paths.
  expect([...pathTo(edges, ["stage", "metric"], "raw")].sort()).toEqual([
    "mart",
    "metric",
    "raw",
    "stage",
  ]);
});
