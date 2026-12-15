import { eachRun } from "./engine-runs.js";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";
import { parse } from "yaml";

import type { SemanticEngine } from "../src/semantic/engine.js";

/** A lineage flag as the runner's policy_tag_lineage step writes it. */
export type FlagDetail = Record<
  string,
  {
    code: string;
    origin: string;
    suggestion: string;
    relations?: string[];
  }
>;

/**
 * A column's declared tags as the policy_tag_lineage step writes them, and
 * for a mart's column the relation publish serves the mart as.
 */
export type ColumnTags = {
  tags: string[];
  unfit?: string[];
  relation?: string;
};

type Queryable = Pick<pg.Pool, "query">;

/**
 * Every mart the anfra fixture's semantic models read (anfra-fixture.ts
 * SEMANTIC), from their `table_name`. A run built from the template has
 * columns in each, whether the test's catalog holds nodes for them or not.
 */
const SEMANTIC = fileURLToPath(
  new URL("../../../templates/ecommerce/semantic/models", import.meta.url),
);
export const FIXTURE_MARTS = [
  ...new Set(
    readdirSync(SEMANTIC, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".model.aml"))
      .flatMap((file) =>
        [
          ...readFileSync(join(SEMANTIC, file), "utf8").matchAll(
            /table_name:\s*'[a-z_]+\.([a-z0-9_]+)'/g,
          ),
        ].map((match) => match[1] ?? ""),
      ),
  ),
].sort();

/**
 * Every column of each dbt model the template declares, from its schema
 * files: the lineage step records every column of the build, and a data exit
 * refuses a column the runs in force did not record.
 */
const TRANSFORM = fileURLToPath(
  new URL("../../../templates/ecommerce/transform/models", import.meta.url),
);
export const FIXTURE_COLUMNS: string[] = readdirSync(TRANSFORM, {
  recursive: true,
  encoding: "utf8",
})
  .filter((file) => file.endsWith(".yml"))
  .flatMap((file) => {
    const schema = parse(readFileSync(join(TRANSFORM, file), "utf8")) as {
      models?: { name: string; columns?: { name: string }[] }[];
    } | null;
    return (schema?.models ?? []).flatMap((model) =>
      (model.columns ?? []).map(
        (column) => `dbt_column:${model.name}.${column.name}`,
      ),
    );
  })
  .sort();

/**
 * Records, for a run whose lineage record exists, every raw and dbt column
 * the catalog holds with the tags the catalog shows, as the lineage step
 * would have for the build the catalog describes, every other column the
 * template's models declare untagged, and an untagged column of each fixture
 * mart the catalog has none of. `skipped` columns are left out.
 */
export async function recordCatalogColumns(
  db: Queryable,
  run: string,
  skipped: string[] = [],
): Promise<void> {
  await db.query(
    `insert into policy_tag_lineage_column (run_id, node_id, tags, unfit)
     select $1, id,
            coalesce(attrs->'policy_tags', '[]'::jsonb) || coalesce(attrs->'policy_tags_unfit', '[]'::jsonb),
            coalesce(attrs->'policy_tags_unfit', '[]'::jsonb)
       from catalog_node
      where kind in ('dbt_column', 'raw_column') and not (id = any($2::text[]))`,
    [run, skipped],
  );
  await db.query(
    `insert into policy_tag_lineage_column (run_id, node_id, tags, unfit)
     select $1, id, '[]'::jsonb, '[]'::jsonb
       from unnest($2::text[]) as id
      where not (id = any($3::text[]))
     on conflict do nothing`,
    [run, FIXTURE_COLUMNS, skipped],
  );
  await db.query(
    `insert into policy_tag_lineage_column (run_id, node_id, tags, unfit)
     select $1, 'dbt_column:' || mart || '.fixture_untagged', '[]'::jsonb, '[]'::jsonb
       from unnest($2::text[]) as mart
     on conflict do nothing`,
    [run, FIXTURE_MARTS],
  );
}

/**
 * Serves a new generation whose policy_tag_lineage step wrote `flags`, keyed
 * by catalog node id, as the chain does: the run, its lineage record, its
 * columns' tags and flags, then its passed publish step. With `recorded`
 * false the run is published with no lineage record. The run records every
 * raw and dbt column the catalog holds, with the tags the catalog shows, as
 * the step would have for the build the catalog describes; `columns` adds or
 * replaces columns by node id, `omit` leaves catalog columns out, and
 * `catalogColumns` false records only `columns`. With `pending` true the run
 * records its publish intent and no passed publish step, as a switch that
 * landed before its record, or whose record failed, leaves it.
 * Returns the run id; `drop` removes it.
 */
export async function serveFlaggedRun(
  db: Queryable,
  flags: Record<string, FlagDetail> = {},
  {
    recorded = true,
    columns = {},
    catalogColumns = true,
    omit = [],
    pending = false,
  }: {
    recorded?: boolean;
    columns?: Record<string, ColumnTags>;
    catalogColumns?: boolean;
    omit?: string[];
    pending?: boolean;
  } = {},
): Promise<{ run: string; drop: () => Promise<void> }> {
  const run = randomUUID();
  await db.query(
    "insert into run (id, job, trigger, git_sha, status) values ($1, 'chain', 'manual', 'lineage-flags-test', 'passed')",
    [run],
  );
  if (recorded) {
    await db.query(
      "insert into policy_tag_lineage (run_id, declares_tags, flagged) values ($1, true, $2)",
      [run, Object.keys(flags).length],
    );
    for (const [node, detail] of Object.entries(flags))
      await db.query(
        "insert into policy_tag_lineage_flag (run_id, node_id, tags, detail) values ($1, $2, $3::jsonb, $4::jsonb)",
        [
          run,
          node,
          JSON.stringify(Object.keys(detail).sort()),
          JSON.stringify(detail),
        ],
      );
    if (catalogColumns)
      await recordCatalogColumns(db, run, [...Object.keys(columns), ...omit]);
    for (const [node, { tags, unfit = [], relation = null }] of Object.entries(
      columns,
    ))
      await db.query(
        "insert into policy_tag_lineage_column (run_id, node_id, tags, unfit, relation) values ($1, $2, $3::jsonb, $4::jsonb, $5)",
        [run, node, JSON.stringify(tags), JSON.stringify(unfit), relation],
      );
  }
  await db.query(
    pending
      ? "insert into publish_intent (run_id, requested_at) values ($1, clock_timestamp())"
      : "insert into run_step (run_id, name, kind, started_at, wall_ms, status) values ($1, 'publish', 'publish', clock_timestamp(), 1, 'passed')",
    [run],
  );
  return {
    run,
    drop: async () => {
      await db.query("delete from run where id = $1", [run]);
    },
  };
}

/**
 * Puts a column a flag names into the catalog, read by `datasets`: a refusal
 * names its upstream only to a reader who sees that column there. `raw` and
 * `dbt` say which kind of column; `show` moves it to other datasets.
 */
export async function catalogColumn(
  db: Queryable,
  kind: "raw" | "dbt",
  column: string,
  datasets: string[],
): Promise<{
  show: (to: string[]) => Promise<void>;
  drop: () => Promise<void>;
}> {
  const id =
    kind === "raw" ? `raw_column:raw_${column}` : `dbt_column:${column}`;
  await db.query(
    "insert into catalog_node (id, kind, layer, name, datasets) values ($1, $2, $3, $4, $5)",
    [
      id,
      `${kind}_column`,
      kind === "raw" ? "raw" : "mart",
      column.slice(column.lastIndexOf(".") + 1),
      datasets,
    ],
  );
  return {
    show: async (to) => {
      await db.query("update catalog_node set datasets = $2 where id = $1", [
        id,
        to,
      ]);
    },
    drop: async () => {
      await db.query("delete from catalog_node where id = $1", [id]);
    },
  };
}

/**
 * Puts a model into the catalog, read by `datasets`: a flag's suggestion is
 * shown only to a reader who sees every relation it lists.
 */
export async function catalogModel(
  db: Queryable,
  name: string,
  datasets: string[],
): Promise<{ drop: () => Promise<void> }> {
  const id = `dbt_model:${name}`;
  await db.query(
    "insert into catalog_node (id, kind, layer, name, datasets) values ($1, 'dbt_model', 'mart', $2, $3)",
    [id, name, datasets],
  );
  return {
    drop: async () => {
      await db.query("delete from catalog_node where id = $1", [id]);
    },
  };
}

/**
 * Wraps `engine` so the runner begins a switch while the first query is in
 * flight, after the api read its masking and before anfra's answer leaves: a
 * new recorded run with `columns` writes its publish intent and, with
 * `resolved`, its passed publish step too. Every data exit must then refuse
 * the answer rather than serve the new generation under the old masking.
 * `when` is `query` (before anfra runs it) or `batch` (with its first rows,
 * after the header). `runs` lists the runs written; `drop` removes them.
 */
export function switchDuringQuery(
  engine: SemanticEngine,
  db: Queryable,
  {
    columns = {},
    resolved = false,
    when = "query",
  }: {
    columns?: Record<string, ColumnTags>;
    resolved?: boolean;
    when?: "query" | "batch";
  } = {},
): { engine: SemanticEngine; runs: string[]; drop: () => Promise<void> } {
  const runs: string[] = [];
  // One switch, which every query that reaches anfra waits for until it
  // commits, so none runs ahead of it on the old runs.
  let switching: Promise<void> | undefined;
  const begin = () =>
    (switching ??= (async () => {
      const { run } = await serveFlaggedRun(
        db,
        {},
        { columns, pending: !resolved },
      );
      runs.push(run);
    })());
  return {
    engine: eachRun(engine, async (run, principal, input, onBatch) => {
      if (when === "query") await begin();
      return run(principal, input, async (rows, signal) => {
        if (when === "batch") await begin();
        await onBatch(rows, signal);
      });
    }),
    runs,
    drop: async () => {
      await db.query("delete from run where id = any($1::uuid[])", [runs]);
    },
  };
}
