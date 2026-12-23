import { createHmac, hkdfSync } from "node:crypto";
import type { Authorizer } from "../access/authorize.js";
import { decideTags, maskingAudit } from "../access/policy-tags.js";
import type { Principal } from "../access/principal.js";
import type { AuditLog } from "../audit/audit-log.js";
import { auditedRead } from "./audited-read.js";
import { readSnapshot } from "./read-snapshot.js";
import type { ReadPool } from "./catalog.js";
import { CURRENT_CATALOG } from "./alert-source.js";
import { servedRun, type Queryable } from "./freshness.js";
import { VISIBLE } from "./lineage.js";
import { servedLineageFlags } from "./lineage-flags.js";
import { catalogNames } from "./catalog-names.js";
import { carried } from "./column-tags-sql.js";
import { type WithheldField, withheldEntries } from "./lineage-untagged.js";
import {
  authorizeModelPreviewDatasets,
  mayReadModelData,
  readModelPreviewMetadata,
} from "./model-preview-access.js";
import { type DatasetCatalog, unavailable } from "./query.js";
import { notFound } from "./service-error.js";
import { visibleDatasets } from "./visibility.js";

/**
 * The version of the runner's trust rule (model_authority.py TEST_SCOPE_RULE)
 * whose scopes this api accepts. A test whose scope another version wrote,
 * such as one stored before the rule changed and before the next catalog sync
 * rewrote it, answers at status. Change it with the runner's. The api holds
 * no relation names or databases: the plain-relation check in the adapter's
 * own quotes and the one-database check of rules 7 to 9 (dbt_identifiers.py
 * relation_in_target) are the runner's alone, and this api
 * trusts them through the stored rule. Rule 8's ref() version literals are
 * the runner's too: the stored arguments hold the ref()'s model name only.
 * So is rule 9's refusal of a model id two manifest nodes share, such as two
 * versions of one model (shared_model_ids), which keeps such a model's tests
 * and preview without a scope. Rule 10 is the runner's too. It interprets
 * an unquoted target as the adapter validates it, including dollar signs
 * in identifiers where the dialect allows them.
 */
export const TEST_SCOPE_RULE = 10;

export const TEST_STATUSES = [
  "pass",
  "warn",
  "fail",
  "error",
  "skipped",
] as const;
export type TestStatus = (typeof TEST_STATUSES)[number];
type Counts = Record<TestStatus, number>;
export type TestSql = { raw_code: string | null; compiled_code: string | null };
type Result = {
  run_id: string;
  status: TestStatus;
  failures: number | null;
  message: string | null;
  execution_ms: number;
  recorded_at: string;
};
/**
 * Why an answer is at status: an anonymous visitor on the public demo, a
 * model whose contributing datasets the catalog could not determine, or a
 * reader who may not describe and query every one of them (or a PII model).
 */
export type DetailsReason = "anonymous" | "no_scope" | "access";
export type ModelTestsAnswer = {
  model: string;
  details: "full" | "status";
  details_reason: DetailsReason | null;
  latest_build: {
    run_id: string;
    finished_at: string;
    counts: Counts;
    report_url: string | null;
  } | null;
  served_build: {
    run_id: string;
    published_at: string;
    counts: Counts;
    report_url: string | null;
  } | null;
  tests: {
    id: string;
    column: string | null;
    name: string;
    namespace: string | null;
    kind: string;
    severity: string;
    target: { model: string; column: string } | null;
    arguments: Record<string, unknown> | null;
    /** The test's yml description or a singular test's leading Jinja comment. */
    description: string | null;
    /**
     * The test's SQL as the catalog published it under the project's model
     * SQL settings, or null: not published, or not for this reader.
     */
    code: TestSql | null;
    latest: Result | null;
    served: Result | null;
    history: { run_id: string; status: TestStatus; recorded_at: string }[];
  }[];
  /**
   * The model's columns a test names that the served run's lineage step
   * flags: their tests stay at status for everyone (lineage-untagged.ts).
   */
  withheld_fields?: WithheldField[];
};

// The model as the catalog shows it: one of its datasets is one the caller
// may describe (VISIBLE, with $1 the allowed datasets), and AML does not hide
// it.
const MODEL = `select attrs @> '{"pii": true}'::jsonb as pii
      from catalog_node
     where ${VISIBLE}
       and kind = 'dbt_model' and id = $2
       and not (attrs @> '{"hidden": true}'::jsonb)`;
// Model-level tests first, then by column, test name and id. The catalog
// lists a model's columns by name in the database's collation (lineage.ts
// columns), so that is the columns' catalog order.
const TESTS = `select id, column_name, test_name, namespace, kind, severity, arguments,
           datasets, effective_column, scope_rule, target_model, target_column,
           description
      from catalog_dbt_test
     where model_id = $1
     order by column_name is not null, column_name,
              test_name collate "C", id collate "C"`;
/** The whole fold, for a name of any letters. FOLD below is what to use. */
export const FOLD_ANY = (column: string) =>
  `normalize(lower(upper(normalize(${column}, NFC) collate "und-x-icu")), NFC)`;
// A name folded as Postgres folds it: Unicode NFC, upper, lower, NFC again,
// under the ICU root collation so the result does not depend on the
// database's libc locale (a libc collation maps a final sigma and a dotted
// capital I differently, and a name folded differently on the two sides of a
// comparison would pass). Only Postgres folds, on both sides, since
// JavaScript's toLowerCase gives other results for some letters. Lowercase
// after uppercase makes a name and its capitals meet at one spelling.
//
// Most names are plain ASCII, which takes as many bytes as characters in UTF-8,
// the only encoding normalize() accepts. NFC leaves ASCII as it is and the root
// collation maps only its 26 letters, as "C" does, so such a name folds the
// same without ICU, several times faster over a whole catalog
// (model-tests.test.ts holds the two spellings to each other).
export const FOLD = (column: string) =>
  `(case when octet_length(${column}) = char_length(${column})
         then lower((${column}) collate "C") collate "und-x-icu"
         else ${FOLD_ANY(column)} end)`;
// A column the served run's lineage step flags (lineage-flags.ts), whose node
// id folded is in $3, counts as PII for every caller: its test details stay
// at status, admins included. The flags come from that step's table, never
// the catalog's copy.
const FLAGGED = `lower(catalog_node.id) = any($3::text[])`;
// A dimension's own tag counts on the column it reads, as in a query.
const TAGS = carried("policy_tags");
// The catalog nodes a test refers to, by id as the test spells it ($2, which
// the database folds), and whether the caller sees each one: VISIBLE, with $1
// the allowed datasets, and not hidden by AML. dbt keeps a model's file name,
// capitals included, so ids match without case; nodes that fold alike count
// as one, PII if any is and visible only if all are.
const NODES = `select asked.spelled as id,
           bool_or(case when catalog_node.kind in ('dbt_model', 'raw_table')
                then attrs @> '{"pii": true}'::jsonb
                else attrs @> '{"pii": true}'::jsonb
                  and not (coalesce(attrs->'policy_tags', '[]'::jsonb) @> '["pii"]'::jsonb)
                  and not jsonb_exists(coalesce(attrs->'declassified', '{}'::jsonb), 'pii')
                or ${FLAGGED}
           end) as pii,
           jsonb_agg(${TAGS}) as tags,
           bool_and(${VISIBLE}
            and not (attrs @> '{"hidden": true}'::jsonb)) as visible
      from (select spelled, ${FOLD("spelled")} as folded
              from unnest($2::text[]) as asked(spelled)) as asked
      join catalog_node
        on catalog_node.kind in ('dbt_model', 'dbt_column', 'raw_table', 'raw_column')
       and ${FOLD("catalog_node.id")} = asked.folded
     group by asked.spelled`;
// Every column of the models $2 (words as the test spells them, which the
// database folds), with the model word and the name word each matched, and
// whether the caller sees it, as NODES decides it.
const COLUMNS = `select model.spelled as model, named.spelled as name,
           (case when catalog_node.kind in ('dbt_model', 'raw_table')
                then attrs @> '{"pii": true}'::jsonb
                else attrs @> '{"pii": true}'::jsonb
                  and not (coalesce(attrs->'policy_tags', '[]'::jsonb) @> '["pii"]'::jsonb)
                  and not jsonb_exists(coalesce(attrs->'declassified', '{}'::jsonb), 'pii')
                or ${FLAGGED}
           end) as pii,
           ${TAGS} as tags,
           (${VISIBLE}
            and not (attrs @> '{"hidden": true}'::jsonb)) as visible
      from (select spelled, ${FOLD("spelled")} as folded
              from unnest($2::text[]) as words(spelled)) as model
      join catalog_node
        on catalog_node.kind = 'dbt_column'
       and ${FOLD("split_part(substr(catalog_node.id, 12), '.', 1)")} = model.folded
      join (select spelled, ${FOLD("spelled")} as folded
              from unnest($2::text[]) as words(spelled)) as named
        on ${FOLD("catalog_node.name")} = named.folded`;
// What a published SQL may read that COLUMNS cannot find by word alone: the
// raw tables and raw columns of its sources, and a column of any kind whose
// name is more than one word. Each row carries the words ($2) that name it and
// its relation (a raw table, or a column's table or model), and whether the
// caller sees it, as NODES decides it.
const SQL_READS = `with spoken as (
        select ${FOLD("spelled")} as folded, array_agg(spelled) as spelled
          from unnest($2::text[]) as words(spelled)
         group by 1
      )
    select kind, name, relation,
           coalesce(named.spelled, '{}') as named_by,
           coalesce(related.spelled, '{}') as relation_named_by,
           (case when kind = 'raw_table'
                then attrs @> '{"pii": true}'::jsonb
                else attrs @> '{"pii": true}'::jsonb
                  and not (coalesce(attrs->'policy_tags', '[]'::jsonb) @> '["pii"]'::jsonb)
                  and not jsonb_exists(coalesce(attrs->'declassified', '{}'::jsonb), 'pii')
                or ${FLAGGED}
           end) as pii,
           ${TAGS} as tags,
           (${VISIBLE}
            and not (attrs @> '{"hidden": true}'::jsonb)) as visible
      from (select catalog_node.*,
                   split_part(
                     substr(id, case kind when 'raw_table' then 11 else 12 end),
                     '.',
                     case kind when 'dbt_column' then 1 else 2 end
                   ) as relation
              from catalog_node
             where kind in ('raw_table', 'raw_column', 'dbt_column')) as catalog_node
      left join spoken as named on named.folded = ${FOLD("catalog_node.name")}
      left join spoken as related on related.folded = ${FOLD("catalog_node.relation")}
     where name !~ '^[[:alnum:]_]+$'
        or (kind <> 'dbt_column' and named.folded is not null)`;
// The contributing datasets the current catalog sync, at this git SHA,
// computed for a tested model (model_authority.py model_dataset_scope), and
// that sync's git SHA.
const TEST_SCOPE = `select s.datasets, c.git_sha
      from catalog_model_test_scope s
      join (${CURRENT_CATALOG}) c on c.id = s.sync_id and c.git_sha = $2
     where s.model_id = $1`;
// The SQL the catalog published for the tests of model $1, as model-sql.ts
// reads a model's: only from the current passed catalog sync at the api's git
// SHA ($2), only a sample publication for an anonymous visitor ($3), compiled
// code only where the project and the row allow it ($4 the sample deployment,
// $5 reviewed compilations enabled), and only when every dataset the
// publication requires is one the caller may describe ($6, which holds no
// dataset with row rules) and the catalog's own policy node for it is shown
// and states no row rules.
const TEST_SQL = `select s.test_id, s.raw_code,
           case when ($4::boolean and s.public_demo)
                  or ($5::boolean and s.compiled_reviewed)
             then s.compiled_code end as compiled_code
      from catalog_dbt_test_sql s
      join catalog_dbt_test t on t.id = s.test_id
     where t.model_id = $1
       and s.git_sha = $2
       and s.git_sha = (
         select git_sha from catalog_sync where status = 'passed'
         order by finished_at desc nulls last, started_at desc limit 1
       )
       and (not $3::boolean or s.public_demo)
       and not exists (
         select 1 from unnest(s.required_datasets) as membership(name)
         left join catalog_node policy on policy.id = 'dataset:' || membership.name
         where membership.name is null or membership.name <> all($6::text[])
           or policy.kind is distinct from 'dataset'
           or policy.name is distinct from membership.name
           or policy.attrs @> '{"hidden": true}'::jsonb
           or policy.attrs->'row_scoped' is distinct from 'false'::jsonb
       )`;
// The newest non-bench run that built the model $1: a dbt_model step named by
// the model's dbt unique_id, as transform.py record_models writes one after
// its dbt build step, with status passed (dbt's `success`), whatever tests
// that run recorded. A step dbt errored, skipped, left a no-op or reused is
// no build of the model. Its time is when the run's dbt build step ended.
const LATEST_BUILD = `select run.id as run_id,
           build.started_at + build.wall_ms * interval '1 millisecond' as finished_at
      from catalog_node model
      join run_step step
        on step.kind = 'dbt_model' and step.name = model.attrs->>'unique_id'
       and step.status = 'passed'
      join run on run.id = step.run_id and run.trigger <> 'bench'
      join run_step build on build.run_id = run.id and build.kind = 'dbt_build'
     where model.id = $1 and model.kind = 'dbt_model'
     order by finished_at desc, run.id desc
     limit 1`;
// Each test's newest $3 non-bench results, newest first, through the
// (test_id, recorded_at desc) index, with the commit each run built.
const HISTORY = `select t.test_id, h.run_id, h.status, h.failures, h.message,
           h.execution_ms, h.recorded_at, h.git_sha
      from unnest($1::text[]) as t(test_id)
      cross join lateral (
        select r.run_id, r.status, r.failures, r.message, r.execution_ms,
               r.recorded_at, run.git_sha
          from dbt_test_result r join run on run.id = r.run_id
         where r.test_id = t.test_id and r.model_id = $2 and run.trigger <> 'bench'
         order by r.recorded_at desc, r.run_id desc
         limit $3
      ) h
     order by t.test_id, h.recorded_at desc, h.run_id desc`;
// Every result of these tests in the builds $3, the latest and the served,
// with the commit each run built.
const IN_BUILDS = `select r.run_id, r.test_id, r.status, r.failures, r.message,
           r.execution_ms, r.recorded_at, run.git_sha
      from dbt_test_result r join run on run.id = r.run_id
     where r.test_id = any($1::text[]) and r.model_id = $2
       and r.run_id = any($3::uuid[])`;

type TestRow = {
  id: string;
  column_name: string | null;
  test_name: string;
  namespace: string | null;
  kind: string;
  severity: string;
  arguments: Record<string, unknown>;
  /**
   * Every dataset behind every node the test reads, its relationships target
   * included, as the catalog sync that wrote the tests computed it; null
   * when a dependency could not be named.
   */
  datasets: string[] | null;
  /**
   * The column the test's macro reads, as the catalog spells it, which the
   * runner proved a visible column of the model before trusting the test.
   */
  effective_column: string | null;
  /** The trust rule that wrote datasets; null with them. */
  scope_rule: number | null;
  /**
   * A relationships test's target as the runner resolved it through the
   * manifest's depends_on: a project model's name and its catalog column.
   * Null for a literal, a source or another package's model, which the
   * arguments cannot tell from a local model of the same name.
   */
  target_model: string | null;
  target_column: string | null;
  description: string | null;
};
type ResultRow = {
  run_id: string;
  test_id: string;
  status: TestStatus;
  failures: number | null;
  message: string | null;
  execution_ms: number;
  recorded_at: Date;
  git_sha: string;
};

const emptyCounts = (): Counts => ({
  pass: 0,
  warn: 0,
  fail: 0,
  error: 0,
  skipped: 0,
});

/**
 * The id a test is shown with when its details are held back: dbt's
 * unique_id writes the test's arguments into it, such as accepted values,
 * hidden column names and source names. A keyed hash keeps it stable within
 * a deployment without letting a reader confirm a guessed value.
 */
export function opaqueTestId(key: Uint8Array, uniqueId: string): string {
  return `t_${createHmac("sha256", key).update(uniqueId).digest("hex").slice(0, 16)}`;
}

/** opaqueTestId's key: its own derivation of AUTH_SECRET, never stored. */
export function modelTestIdKey(authSecret: string): Uint8Array {
  return new Uint8Array(
    hkdfSync("sha256", authSecret, "", "metrics-book model test ids", 32),
  );
}

/** Every string value in a test's arguments, and every key, at any depth. */
function walk(
  value: unknown,
  found: { values: string[]; keys: string[] } = { values: [], keys: [] },
) {
  if (typeof value === "string") found.values.push(value);
  else if (Array.isArray(value)) for (const item of value) walk(item, found);
  else if (typeof value === "object" && value !== null)
    for (const [key, item] of Object.entries(value)) {
      found.keys.push(key);
      walk(item, found);
    }
  return found;
}

// A name in any script: `beløb`, `Cost` and `cost` are each one word, and so
// is a name with a combining mark NFC has no single character for.
const WORD = /[\p{L}\p{M}\p{N}_]+/gu;

/** A test with its argument strings and the words of its strings and keys, as spelled. */
type Said = { test: TestRow; values: string[]; words: Set<string> };

function said(test: TestRow): Said {
  const { values, keys } = walk(test.arguments);
  return {
    test,
    values,
    words: new Set(
      [...keys, ...values].flatMap((text) => text.match(WORD) ?? []),
    ),
  };
}
const ONE_WORD = new RegExp(`^(?:${WORD.source})$`, "u");

// A source() the runner could not turn into its raw table's id, or one a
// published SQL reads.
const SOURCE_CALL = /\bsource\s*\(/u;
const RAW_TABLE = "raw_table:";

/**
 * The catalog nodes a test names besides its own model: its column, each
 * model or column of this model that an argument or a whole identifier in an
 * argument names (the runner turns every ref() into a model name, so
 * `expression_is_true: "cost > 0"` names the column cost), each raw table a
 * source() argument became, and the column a `to` and `field` pair points
 * to, on a model or on a raw table, whatever the test is called. Each id is
 * as the test spells it; NODES folds it.
 */
function references(name: string, { test, values, words }: Said): string[] {
  const field = pointedField(test);
  return [
    ...(test.column_name === null
      ? []
      : [`dbt_column:${name}.${test.column_name}`]),
    ...[...new Set([...values, ...words])].flatMap((word) => [
      `dbt_model:${word}`,
      `dbt_column:${name}.${word}`,
    ]),
    ...values.filter((value) => value.startsWith(RAW_TABLE)),
    ...(field === null ? [] : [field]),
  ];
}

/**
 * The column a test's `to` and `field` arguments point to, as the catalog
 * names it: `dbt_column:<model>.<field>` for a model, and
 * `raw_column:<schema>.<table>.<field>` for the runner's
 * `raw_table:<schema>.<table>`.
 */
function pointedField(test: TestRow) {
  const { to, field } = test.arguments;
  if (typeof to !== "string" || typeof field !== "string") return null;
  return to.startsWith(RAW_TABLE)
    ? `raw_column:${to.slice(RAW_TABLE.length)}.${field}`
    : `dbt_column:${to}.${field}`;
}

/**
 * The relationship a `relationships` test checks, only as the runner
 * resolved it through the manifest. The arguments drop a ref()'s package,
 * so their `to` alone could name a local model a foreign ref() or a
 * literal table only shares a name with.
 */
function relationship(test: TestRow) {
  return test.test_name === "relationships" &&
    test.target_model !== null &&
    test.target_column !== null
    ? { model: test.target_model, column: test.target_column }
    : null;
}

// dbt's own generic tests, each of which reads its model's column and, for
// relationships, its target's field, and nothing else (model_authority.py
// BUILT_IN_TESTS). The runner also proves dbt's macros are the ones that run
// and trusts no other test. Each maps to the arguments the catalog stores
// for it: the kwargs its macro takes in pinned dbt-core's
// tests/generic/builtin.sql besides model and column_name, which the runner
// leaves out (model_authority.py BUILT_IN_ARGUMENTS).
const BUILT_IN_ARGUMENTS = new Map<string, ReadonlySet<string>>([
  ["unique", new Set()],
  ["not_null", new Set()],
  ["accepted_values", new Set(["values", "quote"])],
  ["relationships", new Set(["to", "field"])],
]);

// What may not appear in an accepted_values value's text
// (model_authority.py UNSAFE_LITERAL). Pinned dbt-adapters renders each value
// as '{{ value }}' with no escaping, so a quote ends the literal, a backslash
// can escape the closing quote, and control characters (C0, DEL, C1) are
// unsafe in a literal. Pinned dbt-core also renders
// every test kwarg again at compile time, list entries included, so a `{`
// starts Jinja and a `(` may be an implicit var(), ref(), env_var(), source()
// or doc() call dbt wraps in {{ }}.
const UNSAFE_LITERAL = /['\\{(\u0000-\u001f\u007f-\u009f]/u;

// A string pinned dbt-core wraps in {{ }} and renders as an implicit call
// (model_authority.py IMPLICIT_CALL), here across lines too.
const IMPLICIT_CALL = /^\s*(env_var|ref|var|source|doc)\s*\(.+\)\s*$/su;

// A column name, or a relationships field, dbt may write into a trusted
// test's SQL (model_authority.py SQL_IDENTIFIER). dbt never renders
// column_name, and the built-ins write {{ column_name }} and {{ field }} into
// the query as they are, while the catalog keeps any column name the
// warehouse has. So only a simple ASCII identifier is one column; a quoted
// one or any other text keeps the details back.
const SQL_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Whether dbt's compile-time render leaves a stored argument as written: no
 * text at any depth starts Jinja (`{`) or reads as an implicit call
 * (model_authority.py rendered_as_written). The runner stores a resolved
 * relationships `to` as a name, so it is held to the same rule.
 */
function renderedAsWritten(value: unknown): boolean {
  if (typeof value === "string")
    return !value.includes("{") && !IMPLICIT_CALL.test(value);
  if (Array.isArray(value)) return value.every(renderedAsWritten);
  if (value !== null && typeof value === "object")
    return Object.values(value).every(renderedAsWritten);
  return true;
}

/**
 * Whether accepted_values' values each render inside their quotes, as
 * written: a list of strings and numbers, never booleans, whose text has no
 * UNSAFE_LITERAL character (model_authority.py literal_values).
 */
function literalValues(values: unknown) {
  return (
    Array.isArray(values) &&
    values.every(
      (value) =>
        (typeof value === "string" || typeof value === "number") &&
        !UNSAFE_LITERAL.test(String(value)),
    )
  );
}

/**
 * Whether a test's read set can be known: one of dbt's own generic tests.
 * Any other test, a project's own or a package's generic test included, can
 * read fields no argument names, so its details stay back. Of what
 * model_authority.py trusted_test proves, the arguments show some: only the
 * kwargs the built-in's macro takes, none holding Jinja or an implicit call
 * dbt renders at compile time, and for accepted_values `quote` absent or
 * true (an explicit null is not dbt's default) and every value inside its
 * quotes. The column, the attested column and a relationships field must
 * each be a simple ASCII identifier, since dbt writes them into the SQL
 * unrendered. The rest (config, macro overrides, the effective column, a
 * resolved relationships target) reach the api as a scope of the current
 * rule with an attested column, or as none. The relationships target column
 * must also be in the catalog (`resolved`).
 */
function readsOnlyNamedFields(test: TestRow) {
  const known = BUILT_IN_ARGUMENTS.get(test.test_name);
  const stored = test.arguments;
  return (
    test.kind === "generic" &&
    test.namespace === null &&
    known !== undefined &&
    (test.column_name === null || SQL_IDENTIFIER.test(test.column_name)) &&
    test.effective_column !== null &&
    SQL_IDENTIFIER.test(test.effective_column) &&
    (test.test_name !== "relationships" ||
      (typeof stored.field === "string" &&
        SQL_IDENTIFIER.test(stored.field))) &&
    Object.keys(stored).every((key) => known.has(key)) &&
    renderedAsWritten(stored) &&
    (test.test_name !== "accepted_values" ||
      ((!("quote" in stored) || stored.quote === true) &&
        literalValues(stored.values)))
  );
}

/**
 * The dbt tests attached to one model and their results
 * (docs/specs/2026-11-27-dbt-tests-in-the-catalog.md). Anyone who sees the
 * model in the catalog sees its tests and their status. Failure counts, dbt's
 * message, the test's arguments and dbt's id for it can reveal data, so they
 * need what the model profile and preview need: describe and query on every
 * contributing dataset (ancestors included, as the published preview scope
 * holds them), no row rules, no PII flag on the model or the column.
 */
export function createModelTestsService(deps: {
  pool: ReadPool;
  catalog: DatasetCatalog;
  authorizer: Authorizer;
  audit: AuditLog;
  gitSha: string;
  publicDemo: boolean;
  /** Keys opaqueTestId; derived from AUTH_SECRET in main.ts. */
  testIdKey: Uint8Array;
  /**
   * The project's stack.yml publish_model_sql and publish_compiled_model_sql,
   * which govern a test's SQL as they govern a model's. Off when left out.
   */
  publishSql?: { raw: boolean; compiled: boolean };
}) {
  /** One request's reads, against one snapshot: latest, served and history agree. */
  const snapshot = <T>(work: (db: Queryable) => Promise<T>) =>
    readSnapshot(deps.pool, work);

  return (
    principal: Principal,
    name: string,
    history: number,
    requestId?: string,
  ): Promise<ModelTestsAnswer> =>
    auditedRead(
      deps.audit,
      "model_tests",
      principal,
      `dbt_model:${name}`,
      async () => {
        if (!mayReadModelData(principal, deps.publicDemo))
          throw notFound("node_not_found");
        const allowed = await visibleDatasets(
          deps.authorizer,
          deps.catalog,
          principal,
        );
        const modelId = `dbt_model:${name}`;
        return snapshot(async (db) => {
          const model = (
            await db.query<{ pii: boolean }>(MODEL, [allowed, modelId])
          ).rows[0];
          if (model === undefined) throw notFound("node_not_found");
          const served = await servedRun(db);
          // The lineage flags of the served run and of any run a pending
          // switch may serve; a run with no record, in a project that
          // declares a policy tag, is refused.
          const lineage = await servedLineageFlags(db);
          const flaggedIds = lineage
            .filter((flag) => flag.nodeId.startsWith("dbt_column:"))
            .map((flag) => flag.nodeId.toLowerCase());
          // As the profile and preview decide it: describe and query on every
          // contributing dataset, ancestors included, as the current catalog
          // sync computed them for the tested model. When the model also has
          // a published preview, its scope is added, so the stricter union
          // decides. Anonymous visitors see only synthetic profile data, and
          // test results are never synthetic.
          const tested = (
            await db.query<{ datasets: string[]; git_sha: string }>(
              TEST_SCOPE,
              [modelId, deps.gitSha],
            )
          ).rows[0];
          // The datasets the model's own answer was authorized against.
          let authorized = new Set<string>();
          const decided = await (async (): Promise<DetailsReason | null> => {
            if (!mayReadModelData(principal, false)) return "anonymous";
            if (model.pii) return "access";
            if (tested === undefined) return "no_scope";
            const preview = served?.run_id
              ? await readModelPreviewMetadata(
                  db,
                  name,
                  deps.gitSha,
                  served.run_id,
                  false,
                )
              : null;
            const datasets = [
              ...new Set([...tested.datasets, ...(preview?.datasets ?? [])]),
            ].sort();
            if (
              !(await authorizeModelPreviewDatasets(
                deps,
                db,
                principal,
                datasets,
              ))
            )
              return "access";
            authorized = new Set(datasets);
            return null;
          })();

          const defined = (await db.query<TestRow>(TESTS, [modelId])).rows.map(
            said,
          );
          // A test's SQL, as model-sql.ts decides a model's: a signed-in
          // person in a project that publishes SQL, or a visitor of the
          // sample deployment, reading only datasets free of row rules.
          // mayReadModelData above already refused service accounts,
          // impersonation, exports, previews and alert tests. SQL text stays
          // out of MCP (docs/security/threat_model.md).
          const anonymous = principal.kind === "anonymous";
          const rowRules = deps.catalog.rowRules?.bind(deps.catalog);
          const sqlEnabled = deps.publishSql?.raw === true;
          const published = new Map<string, TestSql>();
          if (
            defined.length > 0 &&
            principal.via !== "mcp" &&
            rowRules !== undefined &&
            (anonymous ? deps.publicDemo : sqlEnabled || deps.publicDemo)
          )
            for (const row of (
              await db.query<{
                test_id: string;
                raw_code: string | null;
                compiled_code: string | null;
              }>(TEST_SQL, [
                modelId,
                deps.gitSha,
                anonymous || !sqlEnabled,
                deps.publicDemo,
                !anonymous && sqlEnabled && deps.publishSql?.compiled === true,
                allowed.filter((dataset) => rowRules(dataset).length === 0),
              ])
            ).rows)
              if (row.raw_code !== null || row.compiled_code !== null)
                published.set(row.test_id, {
                  raw_code: row.raw_code,
                  compiled_code: row.compiled_code,
                });
          // What a published SQL names: every word of its text, with the
          // test's column and the column its macro reads. Its SQL is shown
          // only when no word names a model or column the caller may not
          // see, a PII or flagged column, or a column whose policy tag is
          // masked for the caller, as an argument would keep details back.
          const coded = new Map<string, Said>(
            defined.flatMap((spoken): [string, Said][] => {
              const code = published.get(spoken.test.id);
              if (code === undefined) return [];
              return [
                [
                  spoken.test.id,
                  {
                    test: spoken.test,
                    values: spoken.values,
                    words: new Set([
                      ...spoken.words,
                      ...[code.raw_code, code.compiled_code].flatMap(
                        (text) => text?.match(WORD) ?? [],
                      ),
                      ...[
                        spoken.test.column_name,
                        spoken.test.effective_column,
                      ].filter((word) => word !== null),
                    ]),
                  },
                ],
              ];
            }),
          );
          // Every column of this model and of every model an argument may
          // name, so a hidden, restricted or PII column is found however an
          // argument spells it.
          const columns = (
            await db.query<{
              model: string;
              name: string;
              pii: boolean;
              tags: unknown;
              visible: boolean;
            }>(COLUMNS, [
              allowed,
              [
                ...new Set([
                  name,
                  ...defined.flatMap(({ words }) => [...words]),
                  ...[...coded.values()].flatMap(({ words }) => [...words]),
                ]),
              ],
              flaggedIds,
            ])
          ).rows;
          /** Whether a test's words name a column of this model, or of a model they name, that `matches`. */
          const names = (
            { words }: Said,
            matches: (column: (typeof columns)[number]) => boolean,
          ) =>
            columns.some(
              (column) =>
                (column.model === name || words.has(column.model)) &&
                words.has(column.name) &&
                matches(column),
            );
          const folded = new Map(
            (
              await db.query<{
                id: string;
                pii: boolean;
                tags: unknown;
                visible: boolean;
              }>(NODES, [
                allowed,
                [
                  ...new Set([
                    ...defined.flatMap((test) => references(name, test)),
                    ...defined.flatMap(({ test }) =>
                      test.effective_column === null
                        ? []
                        : [`dbt_column:${name}.${test.effective_column}`],
                    ),
                    // Every model a published SQL may name.
                    ...[...coded.values()].flatMap(({ words }) =>
                      [...words].map((word) => `dbt_model:${word}`),
                    ),
                    // The target as the runner resolved it, which may be
                    // spelled otherwise than the arguments.
                    ...defined.flatMap(({ test }) => {
                      const target = relationship(test);
                      return target === null
                        ? []
                        : [
                            `dbt_model:${target.model}`,
                            `dbt_column:${target.model}.${target.column}`,
                          ];
                    }),
                  ]),
                ],
                flaggedIds,
              ])
            ).rows.map((row) => [row.id, row]),
          );
          /** A catalog node by id as a test spells it, matched as NODES folds it. */
          const node = (id: string) => folded.get(id);
          const reads =
            coded.size === 0
              ? []
              : (
                  await db.query<{
                    kind: string;
                    name: string;
                    relation: string;
                    named_by: string[];
                    relation_named_by: string[];
                    pii: boolean;
                    tags: unknown;
                    visible: boolean;
                  }>(SQL_READS, [
                    allowed,
                    [
                      ...new Set([
                        name,
                        ...[...coded.values()].flatMap(({ words }) => [
                          ...words,
                        ]),
                      ]),
                    ],
                    flaggedIds,
                  ])
                ).rows;
          /**
           * The raw tables, raw columns and many-word columns a test's SQL
           * names. A source() may name its table otherwise than the
           * warehouse does, so a SQL that calls one is checked against every
           * raw column it names.
           */
          const readsOf = (id: string) => {
            const code = published.get(id);
            const words = coded.get(id)?.words;
            if (code === undefined || words === undefined) return [];
            const text = `${code.raw_code ?? ""}\n${code.compiled_code ?? ""}`;
            const sourced = SOURCE_CALL.test(text);
            const lower = text.toLowerCase();
            const spoken = (list: string[]) =>
              list.some((word) => words.has(word));
            return reads.filter(
              (row) =>
                (row.kind === "dbt_column"
                  ? row.relation === name || spoken(row.relation_named_by)
                  : sourced || spoken(row.relation_named_by)) &&
                (ONE_WORD.test(row.name)
                  ? spoken(row.named_by)
                  : lower.includes(row.name.toLowerCase())),
            );
          };
          // A test on a column the caller cannot see in the catalog is left
          // out, and so is one whose arguments name a model, column or raw
          // table the caller cannot see: dbt writes those names into the
          // test's id, and an expression names columns. A source() that is
          // not a known raw table fails closed.
          const tests = defined.filter(
            (spoken) =>
              (spoken.test.column_name === null ||
                node(`dbt_column:${name}.${spoken.test.column_name}`)
                  ?.visible === true) &&
              !spoken.values.some((value) => SOURCE_CALL.test(value)) &&
              spoken.values
                .filter((value) => value.startsWith(RAW_TABLE))
                .every((id) => node(id)?.visible === true) &&
              references(name, spoken).every(
                (id) => node(id)?.visible !== false,
              ) &&
              !names(spoken, (column) => !column.visible),
          );
          const ids = tests.map(({ test }) => test.id);
          // An answer without tests holds nothing back, so it gives no
          // reason, and an untested model reads like one whose tests are all
          // hidden from the caller.
          const reason = tests.length === 0 ? null : decided;
          const full = tests.length > 0 && decided === null;
          // A test reads more than its model: a relationships test reads its
          // target too. So its details also need describe and query on every
          // dataset of its own scope, decided as the model's are. A test
          // without a scope (a dependency the catalog could not name) stays
          // at status. Each set of datasets beyond the model's is decided
          // once.
          const scoped = new Set<string>();
          // The policy tags decide a tagged column's details (spec 2026-11-28,
          // decision 5): the reader must unmask every tag on a column the
          // details would show or an argument names. Only the tags of the
          // columns these tests read are decided, once.
          const tagged = (lists: unknown): string[] =>
            Array.isArray(lists)
              ? [
                  ...new Set(
                    lists
                      .flat(Infinity)
                      .filter((tag) => typeof tag === "string"),
                  ),
                ]
              : [];
          const read = (spoken: Said) => [
            ...references(name, spoken).flatMap((id) => tagged(node(id)?.tags)),
            ...(spoken.test.effective_column === null
              ? []
              : tagged(
                  node(`dbt_column:${name}.${spoken.test.effective_column}`)
                    ?.tags,
                )),
            ...columns
              .filter(
                (column) =>
                  (column.model === name || spoken.words.has(column.model)) &&
                  spoken.words.has(column.name),
              )
              .flatMap((column) => tagged(column.tags)),
          ];
          // The tags of what each shown test's published SQL names.
          const readBySql = (spoken: Said) => {
            const code = coded.get(spoken.test.id);
            return code === undefined
              ? []
              : [
                  ...[...code.words].flatMap((word) =>
                    tagged(node(`dbt_model:${word}`)?.tags),
                  ),
                  ...columns
                    .filter(
                      (column) =>
                        (column.model === name ||
                          code.words.has(column.model)) &&
                        code.words.has(column.name),
                    )
                    .flatMap((column) => tagged(column.tags)),
                  ...readsOf(spoken.test.id).flatMap((row) => tagged(row.tags)),
                ];
          };
          const sqlShown = tests.some(({ test }) => coded.has(test.id));
          const decision =
            full || sqlShown
              ? await decideTags(deps.authorizer, principal, [
                  ...new Set([
                    ...(full ? tests.flatMap(read) : []),
                    ...tests.flatMap(readBySql),
                  ]),
                ])
              : null;
          const masking =
            decision !== null &&
            decision.masked.size + decision.unmasked.size > 0
              ? maskingAudit(decision)
              : undefined;
          /** Whether a tag of these lists is masked for the reader, so the details stay at status. */
          const covered = (lists: unknown) =>
            tagged(lists).some((tag) => decision?.unmasked.has(tag) !== true);
          if (full) {
            const decisions = new Map<string, boolean>();
            for (const { test } of tests) {
              // Only a scope the current rule wrote: an older rule trusted
              // tests whose read set it did not prove.
              if (test.datasets === null || test.scope_rule !== TEST_SCOPE_RULE)
                continue;
              const beyond = [...new Set(test.datasets)]
                .filter((dataset) => !authorized.has(dataset))
                .sort();
              const key = JSON.stringify(beyond);
              let allowed = decisions.get(key);
              if (allowed === undefined) {
                allowed =
                  beyond.length === 0 ||
                  (await authorizeModelPreviewDatasets(
                    deps,
                    db,
                    principal,
                    beyond,
                  ));
                decisions.set(key, allowed);
              }
              if (allowed) scoped.add(test.id);
            }
          }

          // The latest build is the newest build of the model, not the newest
          // with a result: a later build that ran none of the caller's tests
          // still makes an older failure history.
          const latestBuild = (
            await db.query<{ run_id: string; finished_at: Date }>(
              LATEST_BUILD,
              [modelId],
            )
          ).rows[0];
          const builds = [latestBuild?.run_id, served?.run_id].filter(
            (run): run is string => run !== undefined,
          );
          const inBuilds = (
            await db.query<ResultRow>(IN_BUILDS, [ids, modelId, builds])
          ).rows;
          const recent =
            history === 0
              ? []
              : (await db.query<ResultRow>(HISTORY, [ids, modelId, history]))
                  .rows;
          const byTest = new Map<string, ResultRow[]>();
          for (const row of recent)
            byTest.set(row.test_id, [...(byTest.get(row.test_id) ?? []), row]);

          // A build that ran none of the caller's tests counts zero of each.
          const counts = (run: string) => {
            const tally = emptyCounts();
            for (const row of inBuilds)
              if (row.run_id === run) tally[row.status] += 1;
            return tally;
          };
          // The run report is the ops route, so the link needs what that
          // route needs: ops:read for a person who is not on MCP.
          let mayReport = false;
          if (
            principal.kind === "person" &&
            principal.via !== "mcp" &&
            builds.length > 0
          ) {
            try {
              mayReport =
                (
                  await deps.authorizer.authorize(principal, "read", [
                    { kind: "ops", id: "run", attr: {} },
                  ])
                )[0] === true;
            } catch (cause) {
              throw unavailable(cause);
            }
          }
          // Each flagged column of this model a test names, by its column,
          // the column its macro reads or a word of its arguments, listed so
          // no test detail is held back silently.
          const prefix = `${name.toLowerCase()}.`;
          const named = new Set(
            [...defined, ...coded.values()].flatMap(({ test, words }) =>
              [test.column_name, test.effective_column, ...words].flatMap(
                (word) =>
                  word === null ? [] : [`${prefix}${word.toLowerCase()}`],
              ),
            ),
          );
          const flagged = lineage.filter(
            (flag) =>
              flag.nodeId.startsWith("dbt_column:") && named.has(flag.column),
          );
          let withheld: WithheldField[] = [];
          if (flagged.length > 0) {
            // A reader may see the model and not each of its columns.
            const names = await catalogNames(db, [allowed, []]);
            withheld = withheldEntries(
              new Map(
                flagged
                  .filter((flag) => names.shows(flag.column))
                  .map((flag) => [
                    flag.column.slice(prefix.length),
                    flag.flags,
                  ]),
              ),
              names,
            );
          }
          const reportUrl = (run: string) =>
            mayReport ? `/api/v1/ops/runs/${run}` : null;

          const answer: ModelTestsAnswer = {
            model: name,
            details: full ? "full" : "status",
            details_reason: reason,
            latest_build:
              latestBuild === undefined
                ? null
                : {
                    run_id: latestBuild.run_id,
                    finished_at: latestBuild.finished_at.toISOString(),
                    counts: counts(latestBuild.run_id),
                    report_url: reportUrl(latestBuild.run_id),
                  },
            // The run the marts serve, whenever it is known, even when it
            // recorded nothing for this model.
            served_build:
              served === null
                ? null
                : {
                    run_id: served.run_id,
                    published_at: served.published_at,
                    counts: counts(served.run_id),
                    report_url: reportUrl(served.run_id),
                  },
            tests: tests.map((spoken) => {
              const { test } = spoken;
              const rows = byTest.get(test.id) ?? [];
              const declared = relationship(test);
              const target =
                declared !== null &&
                node(`dbt_model:${declared.model}`)?.visible === true &&
                node(`dbt_column:${declared.model}.${declared.column}`)
                  ?.visible === true
                  ? declared
                  : null;
              // A PII column keeps its test's details back from everyone,
              // whether the test is on it or an argument names it, and so
              // does a PII model an argument names. Only a test whose read
              // set is known shows details: a singular test's SQL and a
              // project or package macro are not in the catalog, so nothing
              // proves the fields they read safe, and they stay at status.
              // A relationships `to` must name a model or raw table whose
              // column `field` the catalog holds: a literal table name the
              // runner left as it is names nothing the scope covers.
              const pointed = pointedField(test);
              const resolved =
                pointed === null
                  ? test.test_name !== "relationships"
                  : node(pointed)?.visible === true;
              // The runner attests the column a trusted test's macro reads,
              // the kwarg when dbt gave no top-level column_name. A test
              // without one is not proved, and the column must be one the
              // caller sees and not PII.
              const effective =
                test.effective_column === null
                  ? undefined
                  : node(`dbt_column:${name}.${test.effective_column}`);
              const detailed =
                full &&
                scoped.has(test.id) &&
                effective?.visible === true &&
                !effective.pii &&
                !covered(effective.tags) &&
                readsOnlyNamedFields(test) &&
                resolved &&
                !references(name, spoken).some(
                  (id) => node(id)?.pii === true || covered(node(id)?.tags),
                ) &&
                !names(spoken, (column) => column.pii || covered(column.tags));
              // The stored scope is the catalog's at its git SHA, so only a
              // result of a build of that commit shows its count and message.
              // Its SQL when published for this reader and naming nothing
              // the reader may not see in full.
              const code = coded.get(test.id);
              const sql =
                code !== undefined &&
                !model.pii &&
                !readsOf(test.id).some(
                  (row) => !row.visible || row.pii || covered(row.tags),
                ) &&
                [...code.words].every((word) => {
                  const named = node(`dbt_model:${word}`);
                  return (
                    named === undefined ||
                    (named.visible && !named.pii && !covered(named.tags))
                  );
                }) &&
                !names(
                  code,
                  (column) =>
                    !column.visible || column.pii || covered(column.tags),
                )
                  ? (published.get(test.id) ?? null)
                  : null;
              const counted = (row: ResultRow) =>
                detailed && row.git_sha === tested?.git_sha;
              const result = (row: ResultRow | undefined): Result | null =>
                row === undefined
                  ? null
                  : {
                      run_id: row.run_id,
                      status: row.status,
                      failures: counted(row) ? row.failures : null,
                      message: counted(row) ? row.message : null,
                      execution_ms: row.execution_ms,
                      recorded_at: row.recorded_at.toISOString(),
                    };
              return {
                id: detailed ? test.id : opaqueTestId(deps.testIdKey, test.id),
                column:
                  test.column_name ?? (detailed ? test.effective_column : null),
                name: test.test_name,
                namespace: test.namespace,
                kind: test.kind,
                severity: test.severity,
                target,
                arguments: detailed ? test.arguments : null,
                description: test.description,
                code: sql,
                // The test's result in the latest build: a partial build
                // that did not run it leaves it without one.
                latest: result(
                  latestBuild === undefined
                    ? undefined
                    : inBuilds.find(
                        (row) =>
                          row.test_id === test.id &&
                          row.run_id === latestBuild.run_id,
                      ),
                ),
                served: result(
                  served === null
                    ? undefined
                    : inBuilds.find(
                        (row) =>
                          row.test_id === test.id &&
                          row.run_id === served.run_id,
                      ),
                ),
                history: rows.slice(0, history).map((row) => ({
                  run_id: row.run_id,
                  status: row.status,
                  recorded_at: row.recorded_at.toISOString(),
                })),
              };
            }),
            ...(withheld.length > 0 && { withheld_fields: withheld }),
          };
          return {
            answer,
            rows: answer.tests.length,
            status: answer.details,
            ...(masking && { masking }),
          };
        });
      },
      requestId,
    );
}
