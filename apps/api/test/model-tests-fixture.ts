import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { TEST_SCOPE_RULE } from "../src/services/model-tests.js";
import type { Fixture } from "./catalog-fixture.js";
import type { FlagDetail } from "./lineage-flags.js";

/*
 * dbt tests over the catalog fixture (catalog-fixture.ts), in its rolled-back
 * transaction:
 *
 *   <prefix>_orders     sales, eu     the model under test
 *     customer_id                     relationships to customers and to fin_dim
 *     email               pii         not_null
 *     id                              not_null, unique
 *     secret              hidden      not_null
 *     cost                finance     not_null (only finance sees the column)
 *     status                          accepted_values
 *   <prefix>_customers  sales, eu     a target every reader sees
 *   <prefix>_fin_dim    finance       a target a viewer does not see
 *
 * plus a singular test and two model-level dbt_utils tests, one comparing
 * with fin_dim. Test ids have dbt's shape, arguments included. Every dataset
 * is declared free of row rules, as the profile and preview require; full
 * details also need the scope publishScope writes.
 */
/** A model's dbt unique_id, which names its dbt_model step in a run. */
const uniqueId = (model: string) => `model.shop.${model}`;

export async function seedModelTests(fixture: Fixture) {
  const { prefix, sales, eu, finance } = fixture;
  const model = `${prefix}_orders`;
  const customers = `${prefix}_customers`;
  const finDim = `${prefix}_fin_dim`;
  const open = [sales, eu];
  const nodes: [string, string, string[], Record<string, unknown>][] = [
    [`dbt_model:${model}`, "dbt_model", open, { unique_id: uniqueId(model) }],
    [`dbt_column:${model}.customer_id`, "dbt_column", open, {}],
    [`dbt_column:${model}.email`, "dbt_column", open, { pii: true }],
    [`dbt_column:${model}.id`, "dbt_column", open, {}],
    [`dbt_column:${model}.secret`, "dbt_column", open, { hidden: true }],
    [`dbt_column:${model}.cost`, "dbt_column", [finance], {}],
    [`dbt_column:${model}.status`, "dbt_column", open, {}],
    [
      `dbt_model:${customers}`,
      "dbt_model",
      open,
      { unique_id: uniqueId(customers) },
    ],
    [`dbt_column:${customers}.customer_id`, "dbt_column", open, {}],
    [
      `dbt_model:${finDim}`,
      "dbt_model",
      [finance],
      { unique_id: uniqueId(finDim) },
    ],
    [`dbt_column:${finDim}.customer_id`, "dbt_column", [finance], {}],
  ];
  await fixture.db.query(
    `insert into catalog_node (id, kind, layer, name, attrs, datasets)
     select id, kind, 'mart', regexp_replace(id, '^.*[:.]', ''), attrs, datasets
       from jsonb_to_recordset($1::jsonb) as seeded(id text, kind text, attrs jsonb, datasets text[])`,
    [
      JSON.stringify(
        nodes.map(([id, kind, datasets, attrs]) => ({
          id,
          kind,
          datasets,
          attrs,
        })),
      ),
    ],
  );
  await fixture.db.query(
    "update catalog_node set attrs = attrs || '{\"row_scoped\":false}' where id = any($1::text[])",
    [[sales, eu, finance].map((name) => `dataset:${name}`)],
  );
  // dbt's own unique_ids: the generic test's name holds its model, column
  // and arguments, then a hash of them.
  const test = {
    singular: `test.shop.assert_${model}_positive`,
    expression: `test.shop.dbt_utils_expression_is_true_${model}_amount_0.5d2c0a1f3e`,
    compare: `test.shop.dbt_utils_equal_rowcount_${model}_ref_${finDim}_.8b1e4f0c2a`,
    customers: `test.shop.relationships_${model}_customer_id__customer_id__ref_${customers}_.c3b1a9e0d4`,
    finDim: `test.shop.relationships_${model}_customer_id__customer_id__ref_${finDim}_.0f6a2d9b71`,
    email: `test.shop.not_null_${model}_email.6e0b3c1a5f`,
    idNotNull: `test.shop.not_null_${model}_id.1d4c7e2b90`,
    idUnique: `test.shop.unique_${model}_id.9a3f0e6c12`,
    secret: `test.shop.not_null_${model}_secret.2b7d1f8e4c`,
    cost: `test.shop.not_null_${model}_cost.7c5a0b3e9d`,
    status: `test.shop.accepted_values_${model}_status__placed__secret_status.4e8b2c6a0f`,
  };
  const tests: [
    string,
    string | null,
    string,
    string | null,
    string,
    string,
    Record<string, unknown>,
  ][] = [
    [
      test.status,
      "status",
      "accepted_values",
      null,
      "generic",
      "warn",
      { values: ["placed", "secret_status"] },
    ],
    [test.idUnique, "id", "unique", null, "generic", "error", {}],
    [test.idNotNull, "id", "not_null", null, "generic", "error", {}],
    [test.email, "email", "not_null", null, "generic", "error", {}],
    [
      test.finDim,
      "customer_id",
      "relationships",
      null,
      "generic",
      "error",
      { to: finDim, field: "customer_id" },
    ],
    [
      test.customers,
      "customer_id",
      "relationships",
      null,
      "generic",
      "error",
      { to: customers, field: "customer_id" },
    ],
    [test.secret, "secret", "not_null", null, "generic", "error", {}],
    [test.cost, "cost", "not_null", null, "generic", "error", {}],
    [
      test.expression,
      null,
      "expression_is_true",
      "dbt_utils",
      "generic",
      "error",
      { expression: "amount >= 0" },
    ],
    [
      test.compare,
      null,
      "equal_rowcount",
      "dbt_utils",
      "generic",
      "error",
      { compare_model: finDim },
    ],
    [
      test.singular,
      null,
      `assert_${model}_positive`,
      null,
      "singular",
      "error",
      {},
    ],
  ];
  // The runner attests the effective column and trust rule only for a
  // stored scope (model_authority.py trusted_test).
  await fixture.db.query(
    `insert into catalog_dbt_test (id, model_id, column_name, test_name, namespace, kind, severity, arguments, datasets, effective_column, scope_rule)
     select s.*,
            case when s.datasets is null then null else s.column_name end,
            case when s.datasets is null then null else $3::integer end
       from (select id, $2, column_name, test_name, namespace, kind, severity, arguments, datasets
       from jsonb_to_recordset($1::jsonb) as seeded(
         id text, column_name text, test_name text, namespace text, kind text,
         severity text, arguments jsonb, datasets text[])
     ) as s(id, model_id, column_name, test_name, namespace, kind, severity, arguments, datasets)`,
    [
      JSON.stringify(
        tests.map(
          ([
            id,
            column_name,
            test_name,
            namespace,
            kind,
            severity,
            testArguments,
          ]) => ({
            id,
            column_name,
            test_name,
            namespace,
            kind,
            severity,
            arguments: testArguments,
            // The scope of every node the test reads: a test that reads
            // fin_dim reads finance too (model_authority.py scopes_of_tests).
            datasets: [test.finDim, test.compare].includes(id)
              ? [...open, finance]
              : open,
          }),
        ),
      ),
      `dbt_model:${model}`,
      TEST_SCOPE_RULE,
    ],
  );
  // Both relationships tests ref() their target, so the runner stored the
  // model and column the manifest resolved (dbt.py _relationship_target).
  await fixture.db.query(
    `update catalog_dbt_test
        set target_model = arguments->>'to', target_column = arguments->>'field'
      where id = any($1::text[])`,
    [[test.customers, test.finDim]],
  );
  return { model, customers, finDim, test, all: Object.values(test) };
}

export type ModelTestsSeed = Awaited<ReturnType<typeof seedModelTests>>;

/** The key the services under test hash ids with. */
export const TEST_ID_KEY = new Uint8Array(32).fill(7);

/**
 * Model-level tests whose arguments name things a viewer cannot see, besides
 * the seed's: an expression on the finance column cost, a combination with
 * the hidden column secret, a relationship to a finance raw table the runner
 * turned a source() into, and a source() it could not resolve.
 */
export async function seedArgumentTests(
  fixture: Fixture,
  seed: ModelTestsSeed,
) {
  const { model } = seed;
  const rawTable = `raw_table:raw_${fixture.prefix}.customers`;
  await fixture.db.query(
    `insert into catalog_node (id, kind, layer, name, attrs, datasets)
     values ($1, 'raw_table', 'raw', 'customers', '{}', $3),
            ($2, 'raw_column', 'raw', 'id', '{}', $3)`,
    [
      rawTable,
      `raw_column:raw_${fixture.prefix}.customers.id`,
      [fixture.finance],
    ],
  );
  const test = {
    costExpression: `test.shop.dbt_utils_expression_is_true_${model}_cost_0.3a9c1e7b20`,
    combination: `test.shop.dbt_utils_unique_combination_of_columns_${model}_id__secret.6d0f2b8a41`,
    rawSource: `test.shop.relationships_${model}_customer_id__id__source_shop_customers_.e1c4a7b302`,
    unresolved: `test.shop.relationships_${model}_id__id__source_gone_people_.b5d2e9f613`,
  };
  const rows = [
    [
      test.costExpression,
      null,
      "expression_is_true",
      "dbt_utils",
      { expression: "cost > 0" },
    ],
    [
      test.combination,
      null,
      "unique_combination_of_columns",
      "dbt_utils",
      { combination_of_columns: ["id", "secret"] },
    ],
    [
      test.rawSource,
      "customer_id",
      "relationships",
      null,
      { to: rawTable, field: "id" },
    ],
    [
      test.unresolved,
      "id",
      "relationships",
      null,
      { to: "source('gone', 'people')", field: "id" },
    ],
  ] as const;
  await fixture.db.query(
    `insert into catalog_dbt_test (id, model_id, column_name, test_name, namespace, kind, severity, arguments, datasets, effective_column, scope_rule)
     select s.*,
            case when s.datasets is null then null else s.column_name end,
            case when s.datasets is null then null else $6::integer end
       from (select id, $2, column_name, test_name, namespace, 'generic', 'error', arguments,
            case when id = $4 then $3::text[] || $5::text else $3::text[] end
       from jsonb_to_recordset($1::jsonb) as seeded(
         id text, column_name text, test_name text, namespace text, arguments jsonb)
     ) as s(id, model_id, column_name, test_name, namespace, kind, severity, arguments, datasets)`,
    [
      JSON.stringify(
        rows.map(([id, column_name, test_name, namespace, testArguments]) => ({
          id,
          column_name,
          test_name,
          namespace,
          arguments: testArguments,
        })),
      ),
      `dbt_model:${model}`,
      [fixture.sales, fixture.eu],
      test.rawSource,
      fixture.finance,
      TEST_SCOPE_RULE,
    ],
  );
  return { rawTable, test };
}

/**
 * Model-level tests that spell a column the caller cannot see some other
 * way, or name a PII column:
 *
 *   <prefix>_orders.Margin     hidden, written MARGIN in an expression and
 *                              as a key inside an argument
 *   <prefix>_orders.beløb      finance only, a name outside ASCII
 *   <prefix>_customers.ssn     hidden, in another model an expression reads
 *
 * plus an expression reading the finance model fin_dim through a ref that is
 * not the whole argument, and a combination with the PII column email.
 */
export async function seedSpelledTests(fixture: Fixture, seed: ModelTestsSeed) {
  const { model, customers, finDim } = seed;
  const open = [fixture.sales, fixture.eu];
  await fixture.db.query(
    `insert into catalog_node (id, kind, layer, name, attrs, datasets)
     values ($1, 'dbt_column', 'mart', 'Margin', '{"hidden": true}', $4),
            ($2, 'dbt_column', 'mart', 'beløb', '{}', $5),
            ($3, 'dbt_column', 'mart', 'ssn', '{"hidden": true}', $4)`,
    [
      `dbt_column:${model}.Margin`,
      `dbt_column:${model}.beløb`,
      `dbt_column:${customers}.ssn`,
      open,
      [fixture.finance],
    ],
  );
  const test = {
    upperHidden: `test.shop.dbt_utils_expression_is_true_${model}_margin.1a2b3c4d5e`,
    hiddenKey: `test.shop.dbt_utils_mutually_exclusive_ranges_${model}.2b3c4d5e6f`,
    nonAscii: `test.shop.dbt_utils_expression_is_true_${model}_bel_b.3c4d5e6f70`,
    otherHidden: `test.shop.dbt_utils_expression_is_true_${model}_ssn.4d5e6f7081`,
    embeddedRef: `test.shop.dbt_utils_expression_is_true_${model}_fin.5e6f708192`,
    piiCombination: `test.shop.dbt_utils_unique_combination_of_columns_${model}_email__id.6f708192a3`,
  };
  const rows: [string, string, Record<string, unknown>][] = [
    [test.upperHidden, "expression_is_true", { expression: "MARGIN >= 0" }],
    [
      test.hiddenKey,
      "mutually_exclusive_ranges",
      { partition_by: { margin: "asc" } },
    ],
    [test.nonAscii, "expression_is_true", { expression: "beløb > 0" }],
    [
      test.otherHidden,
      "expression_is_true",
      {
        expression: `customer_id in (select customer_id from {{ ref('${customers}') }} where ssn is not null)`,
      },
    ],
    [
      test.embeddedRef,
      "expression_is_true",
      {
        expression: `customer_id in (select customer_id from {{ ref('${finDim}') }})`,
      },
    ],
    [
      test.piiCombination,
      "unique_combination_of_columns",
      { combination_of_columns: ["email", "id"] },
    ],
  ];
  await fixture.db.query(
    `insert into catalog_dbt_test (id, model_id, column_name, test_name, namespace, kind, severity, arguments, datasets, effective_column, scope_rule)
     select s.*,
            case when s.datasets is null then null else s.column_name end,
            case when s.datasets is null then null else $6::integer end
       from (select id, $2, null, test_name, 'dbt_utils', 'generic', 'error', arguments,
            case when id = $4 then $3::text[] || $5::text else $3::text[] end
       from jsonb_to_recordset($1::jsonb) as seeded(id text, test_name text, arguments jsonb)
     ) as s(id, model_id, column_name, test_name, namespace, kind, severity, arguments, datasets)`,
    [
      JSON.stringify(
        rows.map(([id, test_name, testArguments]) => ({
          id,
          test_name,
          arguments: testArguments,
        })),
      ),
      `dbt_model:${model}`,
      open,
      test.embeddedRef,
      fixture.finance,
      TEST_SCOPE_RULE,
    ],
  );
  return { test };
}

// Hidden column names stored in the form a test does not spell them in.
const LOWER_SIGMA = "πος";
const NFD_DOT = "I\u0307X";

/**
 * Model-level tests that read a finance model whose name has capitals, as
 * dbt keeps a model's file name:
 *
 *   <prefix>_Fin_Ledger         finance     a model a viewer does not see
 *     Gebühr                    hidden      stored composed (NFC)
 *
 * one expression reads the model through an embedded ref, and one also
 * names the hidden column in capitals with a combining diaeresis (NFD).
 *
 * Two hidden columns of the test's own model fold differently in JavaScript
 * and in Postgres, and a test names each as stored:
 *
 *   <prefix>_orders.ΠΟΣ         JS lowercases to πος (final sigma), Postgres ποσ
 *   <prefix>_orders.İD          JS lowercases to i̇d, Postgres id
 *
 * and four more whose spelling in the test differs from the stored one in
 * case or normal form, in both directions (a libc collation lowercases a
 * final sigma and a dotted capital I differently from ICU):
 *
 *   πος stored, ΠΟΣ named        ΜΟΣ stored, μος named
 *   İK (U+0130) stored, I + U+0307 + K named
 *   I + U+0307 + X stored, İX named
 */
export async function seedMixedCaseTests(
  fixture: Fixture,
  seed: ModelTestsSeed,
) {
  const { model } = seed;
  const ledger = `${fixture.prefix}_Fin_Ledger`;
  await fixture.db.query(
    `insert into catalog_node (id, kind, layer, name, attrs, datasets)
     values ($1, 'dbt_model', 'mart', $3, '{}', $5),
            ($2, 'dbt_column', 'mart', $4, '{"hidden": true}', $5),
            ($6, 'dbt_column', 'mart', 'ΠΟΣ', '{"hidden": true}', $5),
            ($7, 'dbt_column', 'mart', 'İD', '{"hidden": true}', $5),
            ($8, 'dbt_column', 'mart', $12, '{"hidden": true}', $5),
            ($9, 'dbt_column', 'mart', 'ΜΟΣ', '{"hidden": true}', $5),
            ($10, 'dbt_column', 'mart', 'İK', '{"hidden": true}', $5),
            ($11, 'dbt_column', 'mart', $13, '{"hidden": true}', $5)`,
    [
      `dbt_model:${ledger}`,
      `dbt_column:${ledger}.Gebühr`,
      ledger,
      "Gebühr",
      [fixture.finance],
      `dbt_column:${model}.ΠΟΣ`,
      `dbt_column:${model}.İD`,
      `dbt_column:${model}.${LOWER_SIGMA}`,
      `dbt_column:${model}.ΜΟΣ`,
      `dbt_column:${model}.İK`,
      `dbt_column:${model}.${NFD_DOT}`,
      LOWER_SIGMA,
      NFD_DOT,
    ],
  );
  const test = {
    ledgerRef: `test.shop.dbt_utils_expression_is_true_${model}_ledger.7a8b9c0d1e`,
    ledgerHidden: `test.shop.dbt_utils_expression_is_true_${model}_fee.8b9c0d1e2f`,
    finalSigma: `test.shop.dbt_utils_expression_is_true_${model}_pos.9c0d1e2f30`,
    dottedCapital: `test.shop.dbt_utils_expression_is_true_${model}_id.0d1e2f3041`,
    storedLowerNamedUpper: `test.shop.dbt_utils_expression_is_true_${model}_pos2.1e2f304152`,
    storedUpperNamedLower: `test.shop.dbt_utils_expression_is_true_${model}_mos.2f30415263`,
    storedComposedNamedNfd: `test.shop.dbt_utils_expression_is_true_${model}_ik.30415263a4`,
    storedNfdNamedComposed: `test.shop.dbt_utils_expression_is_true_${model}_ix.41526374b5`,
  };
  const rows: [string, Record<string, unknown>][] = [
    [test.finalSigma, { expression: "ΠΟΣ > 0" }],
    [test.dottedCapital, { expression: "İD > 0" }],
    [test.storedLowerNamedUpper, { expression: "ΠΟΣ > 0" }],
    [test.storedUpperNamedLower, { expression: "μος > 0" }],
    [test.storedComposedNamedNfd, { expression: "I\u0307K > 0" }],
    [test.storedNfdNamedComposed, { expression: "İX > 0" }],
    [
      test.ledgerRef,
      {
        expression: `customer_id in (select customer_id from {{ ref('${ledger}') }})`,
      },
    ],
    [
      test.ledgerHidden,
      {
        expression: `id in (select id from {{ ref('${ledger}') }} where GEBÜHR > 0)`,
      },
    ],
  ];
  await fixture.db.query(
    `insert into catalog_dbt_test (id, model_id, column_name, test_name, namespace, kind, severity, arguments, datasets, effective_column, scope_rule)
     select s.*,
            case when s.datasets is null then null else s.column_name end,
            case when s.datasets is null then null else $6::integer end
       from (select id, $2, null, 'expression_is_true', 'dbt_utils', 'generic', 'error', arguments,
            case when id = any($4::text[]) then $3::text[] || $5::text else $3::text[] end
       from jsonb_to_recordset($1::jsonb) as seeded(id text, arguments jsonb)
     ) as s(id, model_id, column_name, test_name, namespace, kind, severity, arguments, datasets)`,
    [
      JSON.stringify(
        rows.map(([id, testArguments]) => ({ id, arguments: testArguments })),
      ),
      `dbt_model:${model}`,
      [fixture.sales, fixture.eu],
      [test.ledgerRef, test.ledgerHidden],
      fixture.finance,
      TEST_SCOPE_RULE,
    ],
  );
  return { ledger, test };
}

/** The fixture's catalog sync, made the newest so it is the current catalog. */
async function currentSync(fixture: Fixture): Promise<string> {
  const { rows } = await fixture.db.query<{ id: string }>(
    `update catalog_sync set started_at = '2100-01-01T00:00:00Z',
            finished_at = '2100-01-01T00:00:00Z'
      where git_sha = $1 returning id`,
    [fixture.gitSha],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error("the fixture has no catalog sync");
  return id;
}

/**
 * The dataset scope the catalog job stored with the model's tests, as
 * catalog_model_test_scope holds it: every contributing dataset, ancestors
 * included (model_authority.py model_dataset_scope), bound to the current
 * catalog sync.
 */
export async function publishScope(
  fixture: Fixture,
  seed: ModelTestsSeed,
  datasets: string[],
) {
  await fixture.db.query(
    `insert into catalog_model_test_scope (model_id, sync_id, datasets)
     values ($1, $2, $3)
     on conflict (model_id) do update
       set sync_id = excluded.sync_id, datasets = excluded.datasets`,
    [`dbt_model:${seed.model}`, await currentSync(fixture), datasets],
  );
}

/**
 * The model's preview, published with the served build `run`, as
 * catalog_model_preview holds it, with its own dataset scope.
 */
export async function publishPreview(
  fixture: Fixture,
  seed: ModelTestsSeed,
  run: string,
  datasets: string[],
) {
  await fixture.db.query(
    `insert into catalog_model_preview
       (model_id, sync_id, publication_run_id, datasets, synthetic, relation, body)
     values ($1, $2, $3, $4, false, '{}', '{"columns":["id"],"rows":[]}')
     on conflict (model_id) do update
       set publication_run_id = excluded.publication_run_id,
           datasets = excluded.datasets`,
    [`dbt_model:${seed.model}`, await currentSync(fixture), run, datasets],
  );
}
export type Recorded = [
  testId: string,
  status: "pass" | "warn" | "fail" | "error" | "skipped",
  failures?: number | null,
  message?: string | null,
];

/**
 * One build with these results, recorded at `at`. `published` makes it the
 * served build from then. Tests use times in 2100, so the publish step sorts
 * after every real one in the worker's database.
 */
export async function recordTestRun(
  fixture: Fixture,
  seed: ModelTestsSeed,
  options: {
    at: string;
    results: Recorded[];
    bench?: boolean;
    published?: string;
    /** The commit the run built; the fixture's own by default. */
    gitSha?: string;
    /**
     * Whether the run built the model, with a dbt_model step for it; true
     * by default. A run that did not build it is no build of the model.
     */
    built?: boolean;
    /**
     * The status of the model's dbt_model step, as transform.py maps dbt's
     * (`success` is passed; error is failed; skipped, no-op and reused are
     * skipped); passed by default.
     */
    modelStatus?: "passed" | "failed" | "skipped";
    /** When the run's dbt build step ended; `at` by default. */
    builtAt?: string;
    /**
     * The flags the run's policy_tag_lineage step wrote, by catalog node id;
     * none by default. False publishes the run with no lineage record.
     */
    lineage?: Record<string, FlagDetail> | false;
  },
): Promise<string> {
  const run = randomUUID();
  await fixture.db.query(
    options.bench
      ? "insert into run (id, job, trigger, git_sha, status, scale) values ($1, 'bench', 'bench', $2, 'passed', 1)"
      : "insert into run (id, job, trigger, git_sha, status) values ($1, 'chain', 'manual', $2, 'passed')",
    [run, options.gitSha ?? fixture.gitSha],
  );
  await fixture.db.query(
    `insert into dbt_test_result (run_id, test_id, model_id, status, failures, message, execution_ms, recorded_at)
     select $1, test_id, $2, status, failures, message, execution_ms, $3
       from jsonb_to_recordset($4::jsonb) as seeded(
         test_id text, status text, failures int, message text, execution_ms int)`,
    [
      run,
      `dbt_model:${seed.model}`,
      options.at,
      JSON.stringify(
        options.results.map(([test_id, status, failures, message], index) => ({
          test_id,
          status,
          failures: failures === undefined ? 0 : failures,
          message: message ?? null,
          execution_ms: 100 + index,
        })),
      ),
    ],
  );
  // The dbt build step, a minute long, and the model's step in it, as
  // transform.py writes them.
  if (options.built ?? true)
    await fixture.db.query(
      `insert into run_step (run_id, name, kind, started_at, wall_ms, status)
       values ($1::uuid, 'dbt build', 'dbt_build',
               $2::timestamptz - interval '1 minute', 60000, 'passed'),
              ($1::uuid, $3, 'dbt_model',
               $2::timestamptz - interval '30 seconds', 1000, $4)`,
      [
        run,
        options.builtAt ?? options.at,
        uniqueId(seed.model),
        options.modelStatus ?? "passed",
      ],
    );
  // The chain's policy_tag_lineage step records the run before its publish,
  // with each flag it writes, by catalog node id.
  if (options.published !== undefined && options.lineage !== false) {
    const flags = options.lineage ?? {};
    await fixture.db.query(
      "insert into policy_tag_lineage (run_id, declares_tags, flagged) values ($1, true, $2)",
      [run, Object.keys(flags).length],
    );
    for (const [node, detail] of Object.entries(flags))
      await fixture.db.query(
        "insert into policy_tag_lineage_flag (run_id, node_id, tags, detail) values ($1, $2, $3::jsonb, $4::jsonb)",
        [
          run,
          node,
          JSON.stringify(Object.keys(detail).sort()),
          JSON.stringify(detail),
        ],
      );
  }
  if (options.published !== undefined)
    await fixture.db.query(
      `insert into run_step (run_id, name, kind, started_at, wall_ms, status, detail)
       values ($1::uuid, 'publish', 'publish', $2::timestamptz, 0, 'passed',
               jsonb_build_object('run_id', $1::uuid::text))`,
      [run, options.published],
    );
  return run;
}

/** Every test of the seed with this status, as a run records them. */
export const every = (seed: ModelTestsSeed, status: Recorded[1]): Recorded[] =>
  seed.all.map((id) => [id, status]);

/**
 * The raw columns of crm.people and their attrs exactly as the runner
 * writes them from the source's column meta (dbt.py
 * _mark_private_raw_columns). test_dbt.py syncs the same file through
 * replace_graph and asserts these attrs, so the shape cannot drift.
 */
const RAW_TARGETS = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL(
        "../../../stack/testkit/fixtures/raw_target_columns/people.json",
        import.meta.url,
      ),
    ),
    "utf8",
  ),
) as { columns: { raw: string; attrs: Record<string, unknown> }[] };

/**
 * Relationships from customer_id to columns of a raw table every reader
 * sees, as the runner writes `relationships(to=source('crm', 'people'))`,
 * with the attrs the runner gives each column from the source's meta:
 *
 *   raw_<prefix>.people   sales
 *     person_id                       a plain target
 *     phone               pii         a PII target
 *     tax_number          hidden      a hidden target
 *     salary              restricted  sensitivity above internal: pii
 *
 * Each test's scope is the model's datasets, which hold the raw table's.
 */
export async function seedRawTargetTests(
  fixture: Fixture,
  seed: ModelTestsSeed,
) {
  const { model } = seed;
  const schema = `raw_${fixture.prefix}`;
  const rawTable = `raw_table:${schema}.people`;
  await fixture.db.query(
    `insert into catalog_node (id, kind, layer, name, attrs, datasets)
     values ($1, 'raw_table', 'raw', 'people', '{}', $2)`,
    [rawTable, [fixture.sales]],
  );
  await fixture.db.query(
    `insert into catalog_node (id, kind, layer, name, attrs, datasets)
     select $1 || name, 'raw_column', 'raw', name, attrs, $2
       from jsonb_to_recordset($3::jsonb) as seeded(name text, attrs jsonb)`,
    [
      `raw_column:${schema}.people.`,
      [fixture.sales],
      JSON.stringify(
        RAW_TARGETS.columns.map(({ raw, attrs }) => ({ name: raw, attrs })),
      ),
    ],
  );
  const test = {
    plain: `test.shop.relationships_${model}_customer_id__person_id__source_crm_people_.a1b2c3d4e5`,
    pii: `test.shop.relationships_${model}_customer_id__phone__source_crm_people_.b2c3d4e5f6`,
    hidden: `test.shop.relationships_${model}_customer_id__tax_number__source_crm_people_.c3d4e5f607`,
    restricted: `test.shop.relationships_${model}_customer_id__salary__source_crm_people_.d4e5f60718`,
  };
  await fixture.db.query(
    `insert into catalog_dbt_test (id, model_id, column_name, test_name, namespace, kind, severity, arguments, datasets, effective_column, scope_rule)
     select s.*,
            case when s.datasets is null then null else s.column_name end,
            case when s.datasets is null then null else $5::integer end
       from (select id, $2, 'customer_id', 'relationships', null, 'generic', 'error',
            jsonb_build_object('to', $3::text, 'field', field), $4::text[]
       from jsonb_to_recordset($1::jsonb) as seeded(id text, field text)
     ) as s(id, model_id, column_name, test_name, namespace, kind, severity, arguments, datasets)`,
    [
      JSON.stringify([
        { id: test.plain, field: "person_id" },
        { id: test.pii, field: "phone" },
        { id: test.hidden, field: "tax_number" },
        { id: test.restricted, field: "salary" },
      ]),
      `dbt_model:${model}`,
      rawTable,
      [fixture.sales, fixture.eu],
      TEST_SCOPE_RULE,
    ],
  );
  return { rawTable, test };
}

/**
 * Generic tests the project defines itself, whose macro the catalog does not
 * hold, so nothing proves which fields they read:
 *
 *   no_orphan_contact   on customer_id, joins <prefix>_customers and reads
 *                       its PII column contact_email, which no argument names
 *   matches_contact     on customer_id, to and field naming the hidden raw
 *                       column tax_number (seedRawTargetTests first)
 *
 * Each has the model's scope, as a runner before round 8 would have written.
 */
export async function seedProjectGenericTests(
  fixture: Fixture,
  seed: ModelTestsSeed,
  rawTable: string,
) {
  const { model, customers } = seed;
  await fixture.db.query(
    `insert into catalog_node (id, kind, layer, name, attrs, datasets)
     values ($1, 'dbt_column', 'mart', 'contact_email', '{"pii": true}', $2)`,
    [`dbt_column:${customers}.contact_email`, [fixture.sales, fixture.eu]],
  );
  const test = {
    noOrphan: `test.shop.no_orphan_contact_${model}_customer_id__ref_${customers}_.e5f6071829`,
    matches: `test.shop.matches_contact_${model}_customer_id__tax_number.f60718293a`,
  };
  await fixture.db.query(
    `insert into catalog_dbt_test (id, model_id, column_name, test_name, namespace, kind, severity, arguments, datasets, effective_column, scope_rule)
     select s.*,
            case when s.datasets is null then null else s.column_name end,
            case when s.datasets is null then null else $4::integer end
       from (select id, $2, 'customer_id', test_name, null, 'generic', 'error', arguments, $3::text[]
       from jsonb_to_recordset($1::jsonb) as seeded(id text, test_name text, arguments jsonb)
     ) as s(id, model_id, column_name, test_name, namespace, kind, severity, arguments, datasets)`,
    [
      JSON.stringify([
        {
          id: test.noOrphan,
          test_name: "no_orphan_contact",
          arguments: { contacts: customers },
        },
        {
          id: test.matches,
          test_name: "matches_contact",
          arguments: { to: rawTable, field: "tax_number" },
        },
      ]),
      `dbt_model:${model}`,
      [fixture.sales, fixture.eu],
      TEST_SCOPE_RULE,
    ],
  );
  return { test };
}

/**
 * dbt's own tests whose configuration widens what they read
 * (model_authority.py trusted_test), on columns every reader sees:
 *
 *   filtered    not_null on id with `where: "email ilike '%@x.com'"`, so its
 *               count is that PII predicate's; the runner stores no scope
 *   literal     relationships from customer_id to the literal table
 *               `analytics.customers`, which no ref() or source() resolved;
 *               stored with the model's scope, as a runner before round 9
 *               wrote it
 *   unquoted    accepted_values on status with `quote: false`, so each
 *               value is SQL; stored with the model's scope, the same way
 *   plain       not_null on status, which keeps its details
 */
export async function seedReadSetTests(fixture: Fixture, seed: ModelTestsSeed) {
  const { model } = seed;
  const open = [fixture.sales, fixture.eu];
  const test = {
    filtered: `test.shop.not_null_${model}_id.a7b8c9d0e1`,
    literal: `test.shop.relationships_${model}_customer_id__customer_id__analytics_customers.b8c9d0e1f2`,
    unquoted: `test.shop.accepted_values_${model}_status__False__lower_status_.c9d0e1f203`,
    plain: `test.shop.not_null_${model}_status.d0e1f20314`,
  };
  await fixture.db.query(
    `insert into catalog_dbt_test (id, model_id, column_name, test_name, namespace, kind, severity, arguments, datasets, effective_column, scope_rule)
     select s.*,
            case when s.datasets is null then null else s.column_name end,
            case when s.datasets is null then null else $3::integer end
       from (select id, $2, column_name, test_name, null, 'generic', 'error', arguments, datasets
       from jsonb_to_recordset($1::jsonb) as seeded(
         id text, column_name text, test_name text, arguments jsonb, datasets text[])
     ) as s(id, model_id, column_name, test_name, namespace, kind, severity, arguments, datasets)`,
    [
      JSON.stringify([
        {
          id: test.filtered,
          column_name: "id",
          test_name: "not_null",
          arguments: {},
          datasets: null,
        },
        {
          id: test.literal,
          column_name: "customer_id",
          test_name: "relationships",
          arguments: { to: "analytics.customers", field: "customer_id" },
          datasets: open,
        },
        {
          id: test.unquoted,
          column_name: "status",
          test_name: "accepted_values",
          arguments: { values: ["lower(status)"], quote: false },
          datasets: open,
        },
        {
          id: test.plain,
          column_name: "status",
          test_name: "not_null",
          arguments: {},
          datasets: open,
        },
      ]),
      `dbt_model:${model}`,
      TEST_SCOPE_RULE,
    ],
  );
  return { test };
}

/**
 * A test's SQL as the catalog sync publishes it in catalog_dbt_test_sql
 * (model_sql.py test_sql_publication): bound to the fixture's commit, with
 * the datasets it requires, and compiled code only where public_demo or
 * compiled_reviewed allows it.
 */
export async function publishTestSql(
  fixture: Fixture,
  testId: string,
  options: {
    raw?: string | null;
    compiled?: string | null;
    datasets: string[];
    publicDemo?: boolean;
    reviewed?: boolean;
    gitSha?: string;
  },
) {
  await fixture.db.query(
    `insert into catalog_dbt_test_sql
       (test_id, git_sha, required_datasets, public_demo, compiled_reviewed, raw_code, compiled_code)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [
      testId,
      options.gitSha ?? fixture.gitSha,
      options.datasets,
      options.publicDemo ?? false,
      options.reviewed ?? false,
      options.raw === undefined ? `select 1 -- raw ${testId}` : options.raw,
      options.compiled ?? null,
    ],
  );
}

/** Each test's description, as the catalog sync writes it from its yml. */
export async function describeTests(
  fixture: Fixture,
  descriptions: Record<string, string>,
) {
  for (const [id, description] of Object.entries(descriptions))
    await fixture.db.query(
      "update catalog_dbt_test set description = $2 where id = $1",
      [id, description],
    );
}
