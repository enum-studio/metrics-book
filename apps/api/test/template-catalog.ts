import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { z } from "zod";

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

const TemplateRow = z.object({
  id: z.string(),
  kind: z.enum(["dataset", "dimension", "relationship"]),
  name: z.string(),
  dataset: z.string().nullable(),
  datasets: z.array(z.string()),
  attrs: z.record(z.string(), z.unknown()),
});

/**
 * The ecommerce template's dataset, dimension and relationship nodes, as the
 * catalog job writes them: hidden definitions anfra show omits, the
 * relationships warning decisions walk, and the dataset nodes that name the
 * joins they cannot.
 */
export function templateCatalogRows(): z.infer<typeof TemplateRow>[] {
  const source = execFileSync(
    "uv",
    [
      "run",
      "python",
      "-c",
      `
import json
from pathlib import Path
from metrics_book_runner.catalog.semantic import read_semantic
graph = read_semantic(Path("templates/ecommerce"))
rows = [dict(id=n.id, kind=n.kind, name=n.name, dataset=n.dataset,
             datasets=n.datasets if n.kind == "dimension" else [n.dataset],
             attrs=n.attrs)
        for n in graph.nodes.values() if n.kind in ("dataset", "dimension", "relationship")]
print(json.dumps(rows))
`,
    ],
    { cwd: ROOT, encoding: "utf8" },
  );
  return z.array(TemplateRow).parse(JSON.parse(source));
}

/**
 * Writes the template's catalog rows through the migrator, which owns
 * catalog_node, and returns the ids it wrote so the caller removes only
 * those. A row a test already holds is kept as it is.
 */
export async function seedTemplateCatalog(
  migrator: pg.Pool,
): Promise<string[]> {
  const { rows } = await migrator.query<{ id: string }>(
    "insert into catalog_node (id, kind, layer, name, dataset, datasets, attrs) select id, kind, 'semantic', name, dataset, datasets, attrs from jsonb_to_recordset($1::jsonb) as r(id text, kind text, name text, dataset text, datasets text[], attrs jsonb) on conflict (id) do nothing returning id",
    [JSON.stringify(templateCatalogRows())],
  );
  return rows.map((row) => row.id);
}

const TemplateGraph = z.object({
  nodes: z.array(
    z.object({
      id: z.string(),
      kind: z.string(),
      name: z.string(),
      label: z.string().nullable(),
      dataset: z.string().nullable(),
      datasets: z.array(z.string()),
      attrs: z.record(z.string(), z.unknown()),
    }),
  ),
  edges: z.array(z.array(z.string())),
});

/**
 * Writes the whole semantic graph of the template, its models, metrics and the
 * edges between them, as the catalog job does, and returns the ids it wrote.
 * Datasets carry `digest`, which says the served definitions are these files.
 * A node another fixture wrote gets its definition here too. `project` is the
 * template's folder, or a copy of it with other semantic files.
 */
export async function seedTemplateGraph(
  migrator: pg.Pool,
  digest: string,
  project = "templates/ecommerce",
): Promise<string[]> {
  const source = execFileSync(
    "uv",
    [
      "run",
      "python",
      "-c",
      `
import json
import sys
from pathlib import Path
from metrics_book_runner.catalog.graph import downstream_datasets
from metrics_book_runner.catalog.semantic import read_semantic
graph = downstream_datasets(read_semantic(Path(sys.argv[1])))
nodes = [dict(id=n.id, kind=n.kind, name=n.name, label=n.label, dataset=n.dataset,
              datasets=n.datasets, attrs=n.attrs)
         for n in graph.nodes.values()]
edges = [[e.child_id, e.parent_id, e.level, e.edge_type] for e in graph.edges]
print(json.dumps(dict(nodes=nodes, edges=edges)))
`,
      project,
    ],
    { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  const { nodes, edges } = TemplateGraph.parse(JSON.parse(source));
  const { rows } = await migrator.query<{ id: string }>(
    `insert into catalog_node (id, kind, layer, name, label, dataset, datasets, attrs)
     select id, kind, 'semantic', name, label, dataset, datasets,
            attrs || case when kind = 'dataset'
                          then jsonb_build_object('semantic_source_digest', $2::text, 'row_scoped', false)
                          else '{}'::jsonb end
       from jsonb_to_recordset($1::jsonb)
         as r(id text, kind text, name text, label text, dataset text, datasets text[], attrs jsonb)
     on conflict (id) do update
       set label = excluded.label, datasets = excluded.datasets,
           attrs = catalog_node.attrs || excluded.attrs
     returning id`,
    [JSON.stringify(nodes), digest],
  );
  await migrator.query(
    `insert into catalog_edge (child_id, parent_id, level, edge_type)
     select e->>0, e->>1, e->>2, e->>3 from jsonb_array_elements($1::jsonb) as e
      where exists (select 1 from catalog_node where id = e->>0)
        and exists (select 1 from catalog_node where id = e->>1)
     on conflict do nothing`,
    [JSON.stringify(edges)],
  );
  return rows.map((row) => row.id);
}
