import type pg from "pg";

/*
 * A catalog with the shape of a larger real project: its node and edge counts
 * by kind, layer and edge type, its lineage depth (raw, staging, intermediate,
 * mart, semantic model, dataset), models per dataset and attrs bytes per node.
 * It carries counts only, never a project's names: every name is generated.
 * The graph is the same for the same prefix, so two runs compare.
 */

type Kind =
  | "source"
  | "resource"
  | "raw_table"
  | "raw_column"
  | "dbt_model"
  | "dbt_column"
  | "model"
  | "dimension"
  | "metric"
  | "relationship"
  | "dataset"
  | "term"
  | "policy_tag";

/** How many nodes of each kind and layer, and their average attrs bytes. */
export type CatalogShape = {
  datasets: number;
  /** Datasets that own metrics; the rest hold models only. */
  datasetsWithMetrics: number;
  sources: number;
  resources: number;
  rawTables: number;
  rawColumns: number;
  staging: { models: number; columns: number };
  intermediate: { models: number; columns: number };
  mart: { models: number; columns: number };
  semanticModels: number;
  dimensions: number;
  metrics: number;
  relationships: number;
  terms: number;
  policyTags: number;
  /** Semantic models a dataset holds beyond its own, shared from others. */
  sharedModels: number;
  /** Semantic models that read a mart table; the rest read only its columns. */
  modelsReadingMarts: number;
  dimensionsReadingColumns: number;
  usesPerMetric: number;
  builtFrom: number;
  mentions: number;
  related: number;
  /** Average attrs bytes per kind, as pg_column_size reports them. */
  attrsBytes: Partial<Record<Kind, number>>;
};

/** 7,430 nodes and about 14,100 edges, measured on 11 December 2026. */
export const LARGER_PROJECT_SHAPE: CatalogShape = {
  datasets: 15,
  datasetsWithMetrics: 14,
  sources: 6,
  resources: 67,
  rawTables: 95,
  rawColumns: 2_027,
  staging: { models: 133, columns: 1_301 },
  intermediate: { models: 69, columns: 1_000 },
  mart: { models: 79, columns: 1_063 },
  semanticModels: 82,
  dimensions: 974,
  metrics: 283,
  relationships: 217,
  terms: 16,
  policyTags: 3,
  sharedModels: 33,
  modelsReadingMarts: 55,
  dimensionsReadingColumns: 450,
  usesPerMetric: 4,
  builtFrom: 85,
  mentions: 760,
  related: 38,
  attrsBytes: {
    metric: 1_240,
    dimension: 296,
    dbt_model: 525,
    dbt_column: 45,
    raw_column: 27,
    relationship: 223,
    model: 385,
    dataset: 905,
    raw_table: 111,
    term: 576,
    policy_tag: 1_000,
    resource: 37,
    source: 53,
  },
};

export type LargeNode = {
  id: string;
  kind: Kind;
  layer: string;
  name: string;
  label: string | null;
  description: string | null;
  attrs: Record<string, unknown>;
  dataset: string | null;
  datasets: string[];
};
export type LargeEdge = {
  child_id: string;
  parent_id: string;
  level: "table" | "column";
  edge_type: string;
};
export type LargeCatalog = {
  datasets: string[];
  nodes: LargeNode[];
  edges: LargeEdge[];
  /** The publication every node's freshness evidence names. */
  publication: string;
};

function random(seed: string) {
  let state = 2166136261;
  for (const char of seed)
    state = Math.imul(state ^ char.charCodeAt(0), 16777619);
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS =
  "order net gross margin channel region store customer visit partner cost revenue refund return unit price stock week month day cohort active new churn agreement usage capacity floor rate share target".split(
    " ",
  );

/** The graph for `prefix`, with every name generated from it. */
export function buildLargeCatalog(
  prefix: string,
  shape: CatalogShape = LARGER_PROJECT_SHAPE,
  publication = "00000000-0000-4000-8000-000000000001",
): LargeCatalog {
  const next = random(prefix);
  const pick = <T>(list: readonly T[]): T =>
    list[Math.floor(next() * list.length)] as T;
  const text = (bytes: number) => {
    const words: string[] = [];
    let length = 0;
    while (length < bytes) {
      const word = pick(WORDS);
      words.push(word);
      length += word.length + 1;
    }
    return words.join(" ");
  };
  const nodes: LargeNode[] = [];
  const edges: LargeEdge[] = [];
  const edge = (
    child_id: string,
    parent_id: string,
    edge_type: string,
    level: "table" | "column" = "column",
  ) => edges.push({ child_id, parent_id, level, edge_type });
  const node = (
    kind: Kind,
    layer: string,
    name: string,
    id = `${kind}:${name}`,
    extra: Partial<LargeNode> = {},
  ) => {
    // About two thirds of a node's attrs bytes are its prose; the rest are keys.
    const bytes = shape.attrsBytes[kind] ?? 0;
    const made: LargeNode = {
      id,
      kind,
      layer,
      name: name.replace(/^.*[.]/, ""),
      label: null,
      description: null,
      attrs: bytes > 40 ? { summary: text(bytes * 0.65) } : {},
      dataset: null,
      datasets: [],
      ...extra,
    };
    nodes.push(made);
    return made;
  };
  const fresh = (at: string, key: "ingested_at" | "transformed_at") => ({
    freshness_run_id: publication,
    [key]: at,
  });
  const at = "2026-12-11T06:00:00.000Z";

  const datasets = Array.from(
    { length: shape.datasets },
    (_, index) => `${prefix}_d${String(index)}`,
  );
  const datasetNodes = datasets.map((name) =>
    node("dataset", "semantic", name, `dataset:${name}`, {
      name,
      dataset: name,
      datasets: [name],
    }),
  );
  for (const dataset of datasetNodes)
    Object.assign(dataset.attrs, {
      row_scoped: false,
      ...fresh(at, "transformed_at"),
    });

  // Sources load raw tables through resources; each raw table has its columns.
  const sources = Array.from({ length: shape.sources }, (_, index) =>
    node("source", "source", `${prefix}_src${String(index)}`),
  );
  const resources = Array.from({ length: shape.resources }, (_, index) =>
    node(
      "resource",
      "source",
      `${sources[index % sources.length]?.name ?? ""}.res${String(index)}`,
    ),
  );
  const rawTables = Array.from({ length: shape.rawTables }, (_, index) => {
    const source = sources[index % sources.length] as LargeNode;
    const table = node("raw_table", "raw", `${source.name}.t${String(index)}`);
    Object.assign(table.attrs, fresh(at, "ingested_at"));
    edge(table.id, source.id, "contains", "table");
    edge(
      table.id,
      (resources[index % resources.length] as LargeNode).id,
      "loads",
      "table",
    );
    return table;
  });
  const columnsOf = new Map<string, LargeNode[]>();
  const columns = (
    kind: "raw_column" | "dbt_column",
    layer: string,
    tables: LargeNode[],
    count: number,
  ) => {
    const made: LargeNode[] = [];
    for (let index = 0; index < count; index++) {
      // A table's columns are neighbours, so column lineage stays local too.
      const table = tables[
        Math.floor((index * tables.length) / count)
      ] as LargeNode;
      const column = node(
        kind,
        layer,
        `${table.id.slice(table.id.indexOf(":") + 1)}.c${String(index)}`,
      );
      edge(column.id, table.id, "contains");
      const list = columnsOf.get(table.id) ?? [];
      list.push(column);
      columnsOf.set(table.id, list);
      made.push(column);
    }
    return made;
  };
  const rawColumns = columns("raw_column", "raw", rawTables, shape.rawColumns);

  // dbt: staging reads one raw table, intermediate three staging models,
  // a mart about three intermediate or staging models. Columns follow.
  const models = (
    layer: string,
    count: number,
    upstream: LargeNode[],
    perModel: number,
    edgeType: string,
  ) =>
    Array.from({ length: count }, (_, index) => {
      const model = node(
        "dbt_model",
        layer,
        `${prefix}_${layer.slice(0, 3)}${String(index)}`,
      );
      Object.assign(model.attrs, fresh(at, "transformed_at"));
      // Lineage stays local, as a real project's does: a model reads its
      // neighbours upstream, so few tables feed every dataset.
      const parents = new Set<string>();
      const from = Math.floor((index * upstream.length) / count);
      for (
        let step = 0;
        parents.size < Math.min(perModel, upstream.length);
        step++
      )
        parents.add(
          (upstream[(from + step) % upstream.length] as LargeNode).id,
        );
      for (const parent of parents) edge(model.id, parent, edgeType, "table");
      return model;
    });
  const columnLineage = (made: LargeNode[], upstream: LargeNode[]) => {
    for (const [position, column] of made.entries()) {
      const inputs = next() < 0.3 ? 2 : 1;
      const from = Math.floor((position * upstream.length) / made.length);
      for (let index = 0; index < inputs; index++) {
        const roll = next();
        edge(
          column.id,
          (upstream[(from + index) % upstream.length] as LargeNode).id,
          roll < 0.52
            ? "pass_through"
            : roll < 0.95
              ? "transformation"
              : "rename",
        );
      }
    }
  };
  const staging = models(
    "staging",
    shape.staging.models,
    rawTables,
    1,
    "depends_on",
  );
  const stagingColumns = columns(
    "dbt_column",
    "staging",
    staging,
    shape.staging.columns,
  );
  columnLineage(stagingColumns, rawColumns);
  const intermediate = models(
    "intermediate",
    shape.intermediate.models,
    staging,
    3,
    "depends_on",
  );
  const intermediateColumns = columns(
    "dbt_column",
    "intermediate",
    intermediate,
    shape.intermediate.columns,
  );
  columnLineage(intermediateColumns, stagingColumns);
  const mart = models(
    "mart",
    shape.mart.models,
    [...intermediate, ...staging.slice(0, 20)],
    3,
    "depends_on",
  );
  const martColumns = columns("dbt_column", "mart", mart, shape.mart.columns);
  columnLineage(martColumns, intermediateColumns);

  // Semantic models: each in its own dataset, some shared by a second one.
  let readers = 0;
  const semantic = Array.from({ length: shape.semanticModels }, (_, index) => {
    // A dataset's models sit together, over neighbouring marts.
    const owner = datasets[
      Math.floor((index * datasets.length) / shape.semanticModels)
    ] as string;
    const model = node("model", "semantic", `${owner}_m${String(index)}`);
    Object.assign(model.attrs, fresh(at, "transformed_at"));
    edge(`dataset:${owner}`, model.id, "contains", "table");
    const read = mart[
      Math.floor((index * mart.length) / shape.semanticModels)
    ] as LargeNode;
    // Two models in three read a mart table; the rest read its columns only.
    if (index % 3 !== 2 && readers++ < shape.modelsReadingMarts)
      edge(model.id, read.id, "reads", "table");
    return { model, owner, mart: read };
  });
  for (let index = 0; index < shape.sharedModels; index++) {
    const shared = semantic[
      (index * 7) % semantic.length
    ] as (typeof semantic)[number];
    const other = datasets[(index * 3 + 1) % datasets.length] as string;
    if (other !== shared.owner)
      edge(`dataset:${other}`, shared.model.id, "contains", "table");
  }
  const dimensions: { dimension: LargeNode; owner: string; model: string }[] =
    [];
  for (let index = 0; index < shape.dimensions; index++) {
    const {
      model,
      owner,
      mart: read,
    } = semantic[index % semantic.length] as (typeof semantic)[number];
    const dimension = node(
      "dimension",
      "semantic",
      `${model.id.slice("model:".length)}.f${String(index)}`,
      undefined,
      { dataset: owner },
    );
    edge(dimension.id, model.id, "contains");
    if (index < shape.dimensionsReadingColumns) {
      const readable = columnsOf.get(read.id) ?? martColumns;
      edge(dimension.id, pick(readable).id, "reads");
    }
    dimensions.push({
      dimension,
      owner,
      model: model.id.slice("model:".length),
    });
  }
  const metricNodes: LargeNode[] = [];
  for (let index = 0; index < shape.metrics; index++) {
    const owner = datasets[index % shape.datasetsWithMetrics] as string;
    const metric = node(
      "metric",
      "semantic",
      `${owner}.m${String(index)}`,
      `metric:${owner}.m${String(index)}`,
      {
        name: `m${String(index)}`,
        label: `${pick(WORDS)} ${pick(WORDS)}`,
        dataset: owner,
        datasets: [owner],
      },
    );
    const own = dimensions.filter((each) => each.owner === owner);
    for (let use = 0; use < shape.usesPerMetric && own.length; use++)
      edge(metric.id, pick(own).dimension.id, "uses");
    metricNodes.push(metric);
  }
  for (let index = 0; index < shape.builtFrom; index++) {
    const metric = metricNodes[index % metricNodes.length] as LargeNode;
    const base = pick(
      metricNodes.filter((each) => each.dataset === metric.dataset),
    );
    if (base.id !== metric.id) edge(metric.id, base.id, "built_from");
  }
  for (let index = 0; index < shape.relationships; index++) {
    const owner = datasets[index % datasets.length] as string;
    const own = dimensions.filter((each) => each.owner === owner);
    const one = own[index % Math.max(1, own.length)];
    const other = own[(index + 1) % Math.max(1, own.length)];
    if (!one || !other) continue;
    const [from, to] = [one.dimension, other.dimension];
    const relationship = node(
      "relationship",
      "semantic",
      `${owner}/${from.id.slice(10)}>${to.id.slice(10)}#${String(index)}`,
      undefined,
      { dataset: owner, datasets: [owner] },
    );
    // The two ends as the catalog job writes them (relationshipAnswer).
    relationship.attrs = {
      ...relationship.attrs,
      from: { model: one.model, field: from.name },
      to: { model: other.model, field: to.name },
      cardinality: "many_to_one",
      active: true,
      direction: "one_way",
    };
    edge(relationship.id, from.id, "joins");
    edge(relationship.id, to.id, "joins");
  }
  const terms = Array.from({ length: shape.terms }, (_, index) =>
    node("term", "semantic", `${prefix}_term${String(index)}`),
  );
  for (let index = 0; index < shape.related; index++)
    edge(
      (terms[index % terms.length] as LargeNode).id,
      pick(metricNodes).id,
      "related",
    );
  for (let index = 0; index < shape.mentions; index++) {
    const metric = metricNodes[index % metricNodes.length] as LargeNode;
    const target = pick(
      dimensions.filter((each) => each.owner === metric.dataset),
    );
    edge(metric.id, target.dimension.id, "mentions");
  }
  for (let index = 0; index < shape.policyTags; index++) {
    const name = `${prefix}_tag${String(index)}`;
    const tag = node("policy_tag", "semantic", name);
    tag.attrs = {
      name,
      mask: "sha256",
      aggregates: "allowed",
      description: text(400),
      applies_when: text(300),
      examples: [],
    };
  }

  // Every node lists the datasets downstream of it: a model's and its
  // dimensions' are the datasets holding it, and lineage carries them up.
  const byId = new Map(nodes.map((each) => [each.id, each]));
  for (const { model } of semantic) model.datasets = [];
  for (const each of edges)
    if (each.edge_type === "contains" && each.child_id.startsWith("dataset:")) {
      const model = byId.get(each.parent_id);
      const owner = each.child_id.slice("dataset:".length);
      if (model && !model.datasets.includes(owner)) model.datasets.push(owner);
    }
  for (const { dimension } of dimensions) {
    const model = byId.get(
      `model:${dimension.id.slice("dimension:".length).replace(/\.[^.]*$/, "")}`,
    );
    dimension.datasets = [...(model?.datasets ?? [])];
  }
  const parentsOf = new Map<string, string[]>();
  for (const each of edges) {
    if (
      ![
        "reads",
        "depends_on",
        "pass_through",
        "transformation",
        "rename",
      ].includes(each.edge_type)
    )
      continue;
    const list = parentsOf.get(each.child_id) ?? [];
    list.push(each.parent_id);
    parentsOf.set(each.child_id, list);
  }
  const containerOf = new Map<string, string>();
  for (const each of edges)
    if (each.edge_type === "contains" && each.level === "column")
      containerOf.set(each.child_id, each.parent_id);
  // Downstream first: a semantic node, then marts, intermediate, staging, raw.
  const order = [
    ...semantic.map((each) => each.model),
    ...dimensions.map((each) => each.dimension),
    ...mart,
    ...martColumns,
    ...intermediate,
    ...intermediateColumns,
    ...staging,
    ...stagingColumns,
  ];
  for (const each of order)
    for (const parentId of parentsOf.get(each.id) ?? []) {
      const parent = byId.get(parentId);
      if (!parent) continue;
      for (const name of each.datasets)
        if (!parent.datasets.includes(name)) parent.datasets.push(name);
      const container = byId.get(containerOf.get(parentId) ?? "");
      if (container)
        for (const name of each.datasets)
          if (!container.datasets.includes(name)) container.datasets.push(name);
    }
  for (const table of rawTables) {
    for (const name of table.datasets) {
      const source = byId.get(
        `source:${table.id.slice(10).replace(/\..*$/, "")}`,
      );
      if (source && !source.datasets.includes(name)) source.datasets.push(name);
    }
  }
  return { datasets, nodes, edges, publication };
}

/**
 * Insert a built catalog in `db`'s own transaction, with an embedding on every
 * node when asked, as the real catalog has one, so its TOAST weighs the same.
 */
export async function seedLargeCatalog(
  db: pg.ClientBase,
  built: LargeCatalog,
  { embeddings = false }: { embeddings?: boolean } = {},
): Promise<void> {
  for (let start = 0; start < built.nodes.length; start += 2_000)
    await db.query(
      `insert into catalog_node (id, kind, layer, name, label, description, attrs, dataset, datasets, embedding, embedding_model, embedding_hash)
       select id, kind, layer, name, label, description, attrs, dataset, datasets,
              case when $2::boolean then
                (select array_agg(random()::real) from generate_series(1, 1536 + 0 * length(id)))::vector
              end,
              case when $2::boolean then 'synthetic' end,
              case when $2::boolean then encode(sha256(convert_to(id, 'UTF8')), 'hex') end
         from jsonb_to_recordset($1::jsonb) as seeded(
           id text, kind text, layer text, name text, label text, description text,
           attrs jsonb, dataset text, datasets text[])`,
      [JSON.stringify(built.nodes.slice(start, start + 2_000)), embeddings],
    );
  const unique = new Map(
    built.edges.map((each) => [
      `${each.child_id}\u0000${each.parent_id}\u0000${each.edge_type}`,
      each,
    ]),
  );
  const edges = [...unique.values()].filter(
    (each) => each.child_id !== each.parent_id,
  );
  for (let start = 0; start < edges.length; start += 5_000)
    await db.query(
      `insert into catalog_edge (child_id, parent_id, level, edge_type)
       select child_id, parent_id, level, edge_type
         from jsonb_to_recordset($1::jsonb) as seeded(
           child_id text, parent_id text, level text, edge_type text)`,
      [JSON.stringify(edges.slice(start, start + 5_000))],
    );
}
