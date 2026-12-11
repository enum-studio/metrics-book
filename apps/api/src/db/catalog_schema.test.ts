import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { roleUrl } from "../../test/database.js";

const pool = new pg.Pool({ connectionString: roleUrl("jobs_rw") });
const api = new pg.Pool({ connectionString: roleUrl("api_rw") });
afterAll(() => Promise.all([pool.end(), api.end()]));

/** Runs as jobs_rw, the role that writes the catalog, in a transaction that is always rolled back. */
async function inRolledBackTransaction<T>(
  work: (client: pg.PoolClient) => Promise<T>,
  database = pool,
): Promise<T> {
  const client = await database.connect();
  try {
    await client.query("begin");
    return await work(client);
  } finally {
    await client.query("rollback");
    client.release();
  }
}

const CHECK_VIOLATION = "23514";

const vector = (dimensions: number) =>
  `[${Array.from({ length: dimensions }, () => "0.5").join(",")}]`;
const HASH = "a".repeat(64);

const INSERT_NODE = `insert into catalog_node (id, kind, layer, name, search_text, embedding_model, embedding_hash, embedding)
  values ($1, $2, $3, 'total_net_sales', $4, $5, $6, $7::vector)`;
const NODE = (overrides: Partial<Record<number, unknown>> = {}) => {
  const values: unknown[] = [
    "metric:ecommerce_sales.total_net_sales",
    "metric",
    "semantic",
    "net sales of the shop",
    "text-embedding-3-large",
    HASH,
    vector(1536),
  ];
  for (const [position, value] of Object.entries(overrides))
    values[Number(position)] = value;
  return values;
};

describe("catalog_node", () => {
  it("keeps a 1536-dimension embedding and fills search_tsv from search_text", async () => {
    const { rows } = await inRolledBackTransaction(async (session) => {
      await session.query(INSERT_NODE, NODE());
      return session.query<{ tsv: string; dimensions: number }>(
        "select search_tsv::text as tsv, vector_dims(embedding) as dimensions from catalog_node",
      );
    });
    expect(rows).toEqual([
      { tsv: "'net':1 'of':3 'sales':2 'shop':5 'the':4", dimensions: 1536 },
    ]);
  });

  it("projects only masking inputs and follows direct catalog edits and rollbacks", async () => {
    await inRolledBackTransaction(async (session) => {
      const read = async () =>
        (
          await session.query<{ id: string; masking: unknown }>(
            "select id, masking from catalog_node order by id",
          )
        ).rows;
      await session.query(`insert into catalog_node (id,kind,layer,name)
        values ('model:orders','model','semantic','orders'),
               ('dbt_column:orders.id','dbt_column','mart','id'),
               ('raw_column:orders.id','raw_column','raw','id')`);
      const original = [
        { id: "dbt_column:orders.id", masking: null },
        { id: "model:orders", masking: {} },
        { id: "raw_column:orders.id", masking: null },
      ];
      expect(await read()).toEqual(original);
      await session.query("savepoint before_tags");
      const attrs = {
        policy_tags: ["pii"],
        policy_tags_unfit: ["bad_fit"],
        measure_policy_tags: { count: [] },
        measure_policy_tags_unfit: { sum: ["bad_fit"] },
        measure_policy_tags_own: { total: ["pii"] },
        policy_tags_own: [],
        policy_tags_fallback: false,
        description: "Not a masking input",
      };
      await session.query("update catalog_node set attrs = $1::jsonb", [attrs]);
      const projected = {
        tags: ["pii"],
        unfit: ["bad_fit"],
        measures: { count: [] },
        measures_unfit: { sum: ["bad_fit"] },
        measures_own: { total: ["pii"] },
        own: [],
        fallback: false,
      };
      expect(await read()).toEqual([
        { id: "dbt_column:orders.id", masking: projected },
        { id: "model:orders", masking: projected },
        { id: "raw_column:orders.id", masking: null },
      ]);
      await session.query("rollback to before_tags");
      expect(await read()).toEqual(original);
    });
  });

  it("finds a node by the words of search_text through the tsvector", async () => {
    const { rows } = await inRolledBackTransaction(async (session) => {
      await session.query(INSERT_NODE, NODE());
      return session.query(
        "select id from catalog_node where search_tsv @@ plainto_tsquery('simple', 'shop')",
      );
    });
    expect(rows).toHaveLength(1);
  });

  it("builds search_tsv from nothing when search_text is null", async () => {
    const { rows } = await inRolledBackTransaction(async (session) => {
      await session.query(
        "insert into catalog_node (id, kind, layer, name) values ('term:x', 'term', 'semantic', 'x')",
      );
      return session.query("select search_tsv::text as tsv from catalog_node");
    });
    expect(rows).toEqual([{ tsv: "" }]);
  });

  it("refuses an embedding of 1535 dimensions", async () => {
    await expect(
      inRolledBackTransaction((session) =>
        session.query(INSERT_NODE, NODE({ 6: vector(1535) })),
      ),
    ).rejects.toThrow(/expected 1536 dimensions, not 1535/);
  });

  it.each([
    ["catalog_node_kind_check", NODE({ 0: "column:x", 1: "column" })],
    ["catalog_node_layer_check", NODE({ 2: "gold" })],
    ["catalog_node_embedding_hash_check", NODE({ 5: "A".repeat(64) })],
    ["catalog_node_embedding_hash_check", NODE({ 5: "a".repeat(63) })],
    // Each of the three embedding columns alone, and the two others without it.
    ["catalog_node_embedding_all_or_none_check", NODE({ 5: null })],
    ["catalog_node_embedding_all_or_none_check", NODE({ 4: null })],
    ["catalog_node_embedding_all_or_none_check", NODE({ 6: null })],
  ])("refuses a node through %s", async (constraint, values) => {
    await expect(
      inRolledBackTransaction((session) => session.query(INSERT_NODE, values)),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION, constraint });
  });

  const KINDS = [
    "source",
    "resource",
    "raw_table",
    "raw_column",
    "dbt_model",
    "dbt_column",
    "model",
    "dimension",
    "metric",
    "dataset",
    "term",
    "report",
  ];
  const INSERT_PLAIN = `insert into catalog_node (id, kind, layer, name) values ($1, $2, 'semantic', 'n')`;

  it.each(KINDS)(
    "takes the id form of its kind, %s, plain and as a template library item",
    async (kind) => {
      // A report's id is a path, slashes and .html included.
      const rest = kind === "report" ? "dashboards/sales.html" : "a.b.c";
      await inRolledBackTransaction(async (session) => {
        await session.query(INSERT_PLAIN, [`${kind}:${rest}`, kind]);
        await session.query(INSERT_PLAIN, [
          `template:ecommerce@0.1.0/${kind}:${rest}`,
          kind,
        ]);
      });
    },
  );

  it.each([
    ["an id of another kind", "metric:a.b", "term"],
    [
      "a template id of another kind",
      "template:ecommerce@0.1.0/metric:a",
      "term",
    ],
    ["an id with no kind in it", "total_net_sales", "metric"],
    ["a template id with no template name", "template:/metric:a", "metric"],
    [
      "a template id that nests a path before the kind",
      "template:a/b/metric:a",
      "metric",
    ],
    ["a kind that is only part of the id's", "metric_x:a", "metric"],
  ])("refuses %s through catalog_node_id_kind_check", async (_, id, kind) => {
    await expect(
      inRolledBackTransaction((session) =>
        session.query(INSERT_PLAIN, [id, kind]),
      ),
    ).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "catalog_node_id_kind_check",
    });
  });

  // The id check compares text and builds no pattern from kind, so a kind that
  // is no valid regular expression is refused by a check, not by the regex engine.
  it.each([
    ["(", "(:x", "catalog_node_kind_check"],
    ["(", "metric:a", "catalog_node_id_kind_check"],
    ["[a-", "[a-:x", "catalog_node_kind_check"],
    [".*", "metric:a", "catalog_node_id_kind_check"],
  ])(
    "refuses the kind %s of the id %s as a check violation",
    async (kind, id, constraint) => {
      await expect(
        inRolledBackTransaction((session) =>
          session.query(INSERT_PLAIN, [id, kind]),
        ),
      ).rejects.toMatchObject({ code: CHECK_VIOLATION, constraint });
    },
  );

  const INSERT_PLACEMENT = `insert into catalog_node (id, kind, layer, name, dataset, datasets)
    values ('metric:a', 'metric', 'semantic', 'n', $1, $2::text[])`;

  it.each([
    ["a null element", '{"sales",NULL}'],
    ["an empty string", '{"sales",""}'],
    ["two dimensions", "{{sales},{orders}}"],
    ["two dimensions of two", "{{sales,orders},{web,shop}}"],
  ])("refuses datasets with %s", async (_, datasets) => {
    await expect(
      inRolledBackTransaction((session) =>
        session.query(INSERT_PLACEMENT, [null, datasets]),
      ),
    ).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "catalog_node_datasets_check",
    });
  });

  it("takes no datasets, and a list of names", async () => {
    await inRolledBackTransaction(async (session) => {
      await session.query(INSERT_PLACEMENT, [null, "{}"]);
      await session.query(
        "update catalog_node set datasets = '{sales,orders}', dataset = 'orders'",
      );
    });
  });

  // A node's own dataset is among the datasets downstream of it: in the graph
  // a metric reaches its own dataset, so the owner can always see its node.
  it("refuses a node whose own dataset is not among its datasets", async () => {
    await expect(
      inRolledBackTransaction((session) =>
        session.query(INSERT_PLACEMENT, ["sales", "{orders}"]),
      ),
    ).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "catalog_node_dataset_in_datasets_check",
    });
  });

  // A relationship belongs to the dataset that declares it, and is visible only
  // to callers of that dataset, so one with no dataset would be visible to none
  // by accident or to all by a later change.
  it("takes a relationship with a dataset, in either id form, and refuses one with none", async () => {
    const INSERT_RELATIONSHIP = `insert into catalog_node (id, kind, layer, name, dataset, datasets)
      values ($1, 'relationship', 'semantic', 'r', $2, $3::text[])`;
    const id = "relationship:sales/orders.customer_id>customers.id";
    await inRolledBackTransaction(async (session) => {
      await session.query(INSERT_RELATIONSHIP, [id, "sales", "{sales}"]);
      await session.query(INSERT_RELATIONSHIP, [
        `template:ecommerce@0.1.0/${id}`,
        "sales",
        "{sales}",
      ]);
    });
    await expect(
      inRolledBackTransaction((session) =>
        session.query(INSERT_RELATIONSHIP, [id, null, "{sales}"]),
      ),
    ).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "catalog_node_relationship_dataset_check",
    });
  });

  it("accepts a node with no embedding at all", async () => {
    await inRolledBackTransaction((session) =>
      session.query(INSERT_NODE, NODE({ 4: null, 5: null, 6: null })),
    );
  });

  it("has the indexes search, permission filters and query masking read", async () => {
    const { rows } = await inRolledBackTransaction((session) =>
      session.query<{ indexname: string; method: string }>(
        `select indexname, (regexp_match(indexdef, 'USING (\\w+)'))[1] as method
         from pg_indexes where schemaname = 'public' and tablename = 'catalog_node' and indexname <> 'catalog_node_pkey'`,
      ),
    );
    expect(rows.sort((a, b) => (a.indexname < b.indexname ? -1 : 1))).toEqual([
      { indexname: "catalog_node_dataset_idx", method: "btree" },
      { indexname: "catalog_node_datasets_idx", method: "gin" },
      { indexname: "catalog_node_kind_idx", method: "btree" },
      { indexname: "catalog_node_masking_idx", method: "btree" },
      { indexname: "catalog_node_metric_name_uidx", method: "btree" },
      { indexname: "catalog_node_search_tsv_idx", method: "gin" },
    ]);
  });
});

describe("catalog_edge", () => {
  const NODES = `insert into catalog_node (id, kind, layer, name) values
    ('dbt_model:a', 'dbt_model', 'mart', 'a'), ('dbt_model:b', 'dbt_model', 'mart', 'b')`;
  const EDGE = `insert into catalog_edge (child_id, parent_id, level, edge_type) values ($1, $2, $3, $4)`;

  it.each([
    [
      "catalog_edge_level_check",
      ["dbt_model:a", "dbt_model:b", "row", "depends_on"],
    ],
    [
      "catalog_edge_edge_type_check",
      ["dbt_model:a", "dbt_model:b", "table", "likes"],
    ],
    [
      "catalog_edge_not_self_check",
      ["dbt_model:a", "dbt_model:a", "table", "depends_on"],
    ],
  ])("refuses an edge through %s", async (constraint, values) => {
    await expect(
      inRolledBackTransaction(async (session) => {
        await session.query(NODES);
        return session.query(EDGE, values);
      }),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION, constraint });
  });

  it("accepts a joins edge from a relationship to each of its two fields", async () => {
    await inRolledBackTransaction(async (session) => {
      await session.query(
        `insert into catalog_node (id, kind, layer, name, dataset, datasets) values
          ('relationship:sales/o.c>c.id', 'relationship', 'semantic', 'r', 'sales', '{sales}'),
          ('dimension:o.c', 'dimension', 'semantic', 'c', null, '{sales}'),
          ('dimension:c.id', 'dimension', 'semantic', 'id', null, '{sales}')`,
      );
      for (const field of ["dimension:o.c", "dimension:c.id"])
        await session.query(EDGE, [
          "relationship:sales/o.c>c.id",
          field,
          "column",
          "joins",
        ]);
      const { rows } = await session.query(
        "select count(*)::int as n from catalog_edge where edge_type = 'joins'",
      );
      expect(rows).toEqual([{ n: 2 }]);
    });
  });

  it("refuses an edge to a node that is not there, and a second edge of the same kind between the same two", async () => {
    await expect(
      inRolledBackTransaction((session) =>
        session.query(EDGE, [
          "dbt_model:a",
          "dbt_model:b",
          "table",
          "depends_on",
        ]),
      ),
    ).rejects.toMatchObject({ code: "23503" });
    await expect(
      inRolledBackTransaction(async (session) => {
        await session.query(NODES);
        await session.query(EDGE, [
          "dbt_model:a",
          "dbt_model:b",
          "table",
          "depends_on",
        ]);
        return session.query(EDGE, [
          "dbt_model:a",
          "dbt_model:b",
          "table",
          "depends_on",
        ]);
      }),
    ).rejects.toMatchObject({ code: "23505" });
  });
});

describe("catalog_sync and embedding_usage", () => {
  it("reads the latest passed sync through its index", async () => {
    // The LATEST_SYNC read of services/query.ts, one per warning-checked query.
    const read =
      "select id from catalog_sync where status = 'passed' order by finished_at desc nulls last, started_at desc limit 1";
    const plan = await inRolledBackTransaction(async (session) => {
      await session.query(
        "insert into catalog_sync (git_sha, status, finished_at) select 'a' || g, case when g % 50 = 0 then 'passed' else 'failed' end, now() - g * interval '1 minute' from generate_series(1, 2000) g",
      );
      await session.query("analyze catalog_sync");
      // A small table is cheaper to scan; the question is whether the index
      // gives the read's exact order, so no sort is left.
      await session.query("set local enable_seqscan = off");
      const { rows } = await session.query<{ "QUERY PLAN": string }>(
        `explain ${read}`,
      );
      return rows.map((row) => row["QUERY PLAN"]).join("\n");
    });
    expect(plan).toContain("catalog_sync_latest_passed_idx");
    expect(plan).not.toContain("Sort");
  });

  it("refuses a sync status the job does not use", async () => {
    await expect(
      inRolledBackTransaction((session) =>
        session.query(
          "insert into catalog_sync (git_sha, status) values ('3b5aa24', 'done')",
        ),
      ),
    ).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: "catalog_sync_status_check",
    });
  });

  const USAGE = `insert into embedding_usage (provider, model, tokens, cost_micro_usd, purpose, tokens_estimated, duration_ms, request_id)
    values ($1, 'm', $2, $3, $4, $5, 7, '00000000-0000-4000-8000-000000000001')`;
  it.each([
    ["embedding_usage_provider_check", ["cohere", 1, 1, "query", false]],
    ["embedding_usage_tokens_check", ["openai", -1, 1, "query", false]],
    ["embedding_usage_cost_micro_usd_check", ["openai", 1, -1, "query", false]],
    ["embedding_usage_purpose_check", ["openai", 1, 1, "index", false]],
  ])("refuses a usage row through %s", async (constraint, values) => {
    await expect(
      inRolledBackTransaction((session) => session.query(USAGE, values), api),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION, constraint });
  });

  it("refuses a usage row that does not say whether its tokens were estimated", async () => {
    await expect(
      inRolledBackTransaction(
        (session) => session.query(USAGE, ["gemini", 1, 1, "query", null]),
        api,
      ),
    ).rejects.toMatchObject({ code: "23502" });
  });
});

describe("catalog_dbt_test and dbt_test_result", () => {
  const TEST = `insert into catalog_dbt_test (id, model_id, column_name, test_name, namespace, kind, severity)
    values ('test.shop.not_null_fct_orders_id.1', 'dbt_model:fct_orders', 'id', 'not_null', null, $1, $2)`;
  // jobs_rw writes both, as the catalog and transform jobs do.
  async function result(
    session: pg.PoolClient,
    status: string,
    failures: number | null,
    message: string | null,
    executionMs = 12,
  ) {
    const run = await session.query<{ id: string }>(
      "insert into run (job, trigger, git_sha, status) values ('transform', 'manual', '3b5aa24', 'running') returning id",
    );
    return session.query(
      `insert into dbt_test_result (run_id, test_id, model_id, status, failures, message, execution_ms)
       values ($1, 'test.shop.not_null_fct_orders_id.1', 'dbt_model:fct_orders', $2, $3, $4, $5)`,
      [run.rows[0]?.id, status, failures, message, executionMs],
    );
  }

  it("keeps a test and a result of each status dbt gives, with a 500-character message", async () => {
    const rows = await inRolledBackTransaction(async (session) => {
      await session.query(TEST, ["generic", "warn"]);
      for (const status of ["pass", "warn", "fail", "error", "skipped"])
        await result(session, status, status === "pass" ? 0 : null, "m");
      await result(session, "fail", 37, "x".repeat(500));
      return session.query<{ results: number; at: boolean }>(
        "select count(*)::int as results, bool_and(recorded_at = now()) as at from dbt_test_result",
      );
    });
    expect(rows.rows).toEqual([{ results: 6, at: true }]);
  });

  it.each([
    ["catalog_dbt_test_kind_check", ["unit", "error"]],
    ["catalog_dbt_test_severity_check", ["generic", "ERROR"]],
  ])("refuses a test through %s", async (constraint, values) => {
    await expect(
      inRolledBackTransaction((session) => session.query(TEST, values)),
    ).rejects.toMatchObject({ code: CHECK_VIOLATION, constraint });
  });

  it.each([
    ["dbt_test_result_status_check", "passed", null, null, 12],
    ["dbt_test_result_failures_check", "fail", -1, null, 12],
    ["dbt_test_result_message_check", "error", null, "x".repeat(501), 12],
    ["dbt_test_result_execution_ms_check", "pass", 0, null, -1],
  ] as const)(
    "refuses a result through %s",
    async (constraint, status, failures, message, executionMs) => {
      await expect(
        inRolledBackTransaction((session) =>
          result(session, status, failures, message, executionMs),
        ),
      ).rejects.toMatchObject({ code: CHECK_VIOLATION, constraint });
    },
  );

  it("refuses a second result of one test in one run, and goes with its run", async () => {
    await expect(
      inRolledBackTransaction(async (session) => {
        const run = await session.query<{ id: string }>(
          "insert into run (job, trigger, git_sha, status) values ('transform', 'manual', '3b5aa24', 'running') returning id",
        );
        const insert = `insert into dbt_test_result (run_id, test_id, model_id, status, execution_ms)
          values ($1, 'test.shop.a.1', 'dbt_model:fct_orders', 'pass', 1)`;
        await session.query(insert, [run.rows[0]?.id]);
        await session.query(insert, [run.rows[0]?.id]);
      }),
    ).rejects.toMatchObject({
      code: "23505",
      constraint: "dbt_test_result_pkey",
    });
    const owner = new pg.Pool({ connectionString: roleUrl("migrator") });
    try {
      const left = await inRolledBackTransaction(async (session) => {
        const run = await session.query<{ id: string }>(
          "insert into run (job, trigger, git_sha, status) values ('transform', 'manual', '3b5aa24', 'running') returning id",
        );
        await session.query(
          "insert into dbt_test_result (run_id, test_id, model_id, status, execution_ms) values ($1, 'test.shop.a.1', 'dbt_model:fct_orders', 'pass', 1)",
          [run.rows[0]?.id],
        );
        await session.query("delete from run where id = $1", [run.rows[0]?.id]);
        return session.query("select count(*)::int as n from dbt_test_result");
      }, owner);
      expect(left.rows).toEqual([{ n: 0 }]);
    } finally {
      await owner.end();
    }
  });

  it("has the indexes the latest result and a test's history read", async () => {
    const { rows } = await inRolledBackTransaction((session) =>
      session.query<{ indexname: string; indexdef: string }>(
        `select indexname, regexp_replace(indexdef, '^.* USING ', '') as indexdef
         from pg_indexes where schemaname = 'public'
           and tablename in ('catalog_dbt_test', 'dbt_test_result') order by indexname`,
      ),
    );
    expect(rows).toEqual([
      {
        indexname: "catalog_dbt_test_model_id_idx",
        indexdef: "btree (model_id)",
      },
      { indexname: "catalog_dbt_test_pkey", indexdef: "btree (id)" },
      {
        indexname: "dbt_test_result_model_id_recorded_at_idx",
        indexdef: "btree (model_id, recorded_at DESC NULLS LAST)",
      },
      {
        indexname: "dbt_test_result_pkey",
        indexdef: "btree (run_id, test_id)",
      },
      {
        indexname: "dbt_test_result_test_id_recorded_at_idx",
        indexdef: "btree (test_id, recorded_at DESC NULLS LAST)",
      },
    ]);
  });
});

describe("catalog_model_test_scope", () => {
  // jobs_rw writes it with the graph, as the catalog job does.
  async function scope(
    session: pg.PoolClient,
    datasets: (string | null)[],
    model = "dbt_model:fct_orders",
  ) {
    await session.query(
      "insert into catalog_node (id, kind, layer, name) values ($1, split_part($1, ':', 1), 'mart', 'fct_orders') on conflict do nothing",
      [model],
    );
    const run = await session.query<{ id: string }>(
      "insert into run (job, trigger, git_sha, status) values ('catalog', 'manual', '3b5aa24', 'running') returning id",
    );
    const sync = await session.query<{ id: string }>(
      "insert into catalog_sync (run_id, git_sha, status) values ($1, '3b5aa24', 'running') returning id",
      [run.rows[0]?.id],
    );
    await session.query(
      "insert into catalog_model_test_scope (model_id, sync_id, datasets) values ($1, $2, $3)",
      [model, sync.rows[0]?.id, datasets],
    );
  }

  it("keeps a model's scope and goes with its node", async () => {
    // jobs_rw cannot read the table, so the owner counts.
    const owner = new pg.Pool({ connectionString: roleUrl("migrator") });
    const count = (session: pg.PoolClient) =>
      session
        .query<{ n: number }>(
          "select count(*)::int as n from catalog_model_test_scope where model_id = 'dbt_model:fct_orders'",
        )
        .then(({ rows }) => rows[0]?.n);
    try {
      const left = await inRolledBackTransaction(async (session) => {
        await scope(session, ["eu", "sales"]);
        const kept = await count(session);
        await session.query(
          "delete from catalog_node where id = 'dbt_model:fct_orders'",
        );
        return [kept, await count(session)];
      }, owner);
      expect(left).toEqual([1, 0]);
    } finally {
      await owner.end();
    }
  });

  it.each([
    ["catalog_model_test_scope_datasets_check", [], undefined],
    ["catalog_model_test_scope_datasets_check", ["sales", null], undefined],
    [
      "catalog_model_test_scope_datasets_check",
      Array.from({ length: 129 }, (_, index) => `d${String(index)}`),
      undefined,
    ],
    [
      "catalog_model_test_scope_model_check",
      ["sales"],
      "dbt_column:fct_orders",
    ],
  ] as const)(
    "refuses a scope through %s",
    async (constraint, datasets, model) => {
      await expect(
        inRolledBackTransaction((session) =>
          scope(session, [...datasets], model),
        ),
      ).rejects.toMatchObject({ code: CHECK_VIOLATION, constraint });
    },
  );
});

describe("the vector extension", () => {
  // The server's superuser is the only role that may create it (pgvector is
  // not a trusted extension), so the init script does. A database made before
  // that, with the extension missing, fails the migration with an instruction.
  const SUPERUSER_PASSWORD = process.env.POSTGRES_PASSWORD ?? "postgres_test";

  it("is installed by the init script, and the migrator could not install it", async () => {
    const url = new URL(roleUrl("migrator"));
    url.username = "postgres";
    url.password = SUPERUSER_PASSWORD;
    const superuser = new pg.Client({ connectionString: url.href });
    await superuser.connect();
    try {
      const installed = await superuser.query<{ extowner: string }>(
        "select pg_get_userbyid(extowner) as extowner from pg_extension where extname = 'vector'",
      );
      expect(installed.rows).toEqual([{ extowner: "postgres" }]);

      const migration = readFileSync(
        fileURLToPath(
          new URL("../../drizzle/0014_catalog.sql", import.meta.url),
        ),
        "utf8",
      );
      const extensionStep = migration.split("--> statement-breakpoint")[0];
      expect(extensionStep).toBeDefined();

      await superuser.query("begin");
      await superuser.query("drop extension vector cascade");
      await superuser.query("set local role migrator");
      await expect(superuser.query(extensionStep ?? "")).rejects.toThrow(
        /recreate the database volume.*`mb dev reset`.*db:test:down/,
      );
    } finally {
      await superuser.query("rollback");
      await superuser.end();
    }
  });
});
