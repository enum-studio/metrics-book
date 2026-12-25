import type { Pool } from "pg";
import { timed, timeMethods } from "../http/timing.js";
import { checkChanges, type ChangeMark } from "./change-marks.js";
import { readSnapshot } from "./read-snapshot.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import { catalogKept } from "./catalog-kept.js";
import { provedPlan } from "./plan-proofs.js";
import {
  decideTags,
  InvalidPolicyTag,
  POLICY_TAG_PATTERN,
  maskingAudit,
  type MaskingAudit,
} from "../access/policy-tags.js";
import {
  type MaskedOutput,
  type Binding,
  type PlanNames,
  type PlanReads,
  type PlanOutput,
  bindPlan,
  planNames,
  type PlanRelation,
  refusedName,
  type PlanTags,
  verifyMaskedPlan,
} from "../semantic/masked-plan.js";
import {
  type PassthroughCall,
  passthroughCall,
} from "../semantic/passthrough.js";
import {
  inputAqlTexts,
  type QueryTransforms,
} from "../semantic/query-input.js";
import {
  raisingExpression,
  type RowScopedExpression,
} from "../semantic/row-scoped-aql.js";
import { describedQuery } from "../semantic/described-query.js";
import { AnfraError } from "../semantic/engine.js";
import type { QueryColumn } from "../semantic/types.js";
import { clipName } from "../semantic/plan-syntax.js";
import type { ReadPool } from "./catalog.js";
import { type FilteredMetric, filteredMetrics } from "./filtered-metrics.js";
import type { Queryable } from "./freshness.js";
import {
  catalogFollowsServedRun,
  columnUnrecorded,
  dbtColumnFlags,
  type RunsInForce,
  servedRunLineage,
} from "./lineage-flags.js";
import {
  flagCounts,
  type LineageFlag,
  lineageUntaggedRefusal,
} from "./lineage-untagged.js";
import {
  ALLOWED_AGGREGATES,
  type Mask,
  maskCell,
  maskedQueryColumn,
  plainColumnsSuggestion,
  strictest,
  tagPolicy,
  type TagPolicy,
} from "./masking.js";
import { ServiceError } from "./service-error.js";

/**
 * One masked output column of an answer, per masked tag it carries:
 * `field` is the answer's column, `semantic_field` the dimension, measure or
 * metric behind it (`model.field`, or a dataset metric's name) when it has one.
 */
export type MaskedField = {
  field: string;
  tag: string;
  mask: Mask;
  semantic_field?: string;
};

/** Reads the policies of the named tags; a tag without a node reads as deny. */
export type TagPolicies = (
  tags: readonly string[],
) => Promise<ReadonlyMap<string, TagPolicy>>;

/** One reader's decision on a tag: in the clear, or masked under its policy. */
export type TagDecided =
  { unmasked: true } | { unmasked: false; policy: TagPolicy };

/** Cerbos could not decide a tag; `cause` is what decideTags threw. */
class DecideFailed extends Error {
  constructor(readonly reason: unknown) {
    super("The policy tags could not be decided.");
  }
}

/**
 * Decides policy tags for one reader through Cerbos, in batches of 50, and
 * takes each masked tag's policy from the catalog the query was masked by,
 * read in the snapshot its digest was read in: a query masks by exactly the
 * policies its answer's digest covers. The queries of one read that share a
 * decider, such as a page read's, ask Cerbos about a tag once rather than
 * once per query. Each query's tags are checked before any is shared, so a
 * malformed tag refuses only the query that names it. A failed decision is
 * not kept: the next query to touch the tag asks again.
 *
 * `policies`, when given, reads the policies in place of the catalog's
 * (QueryDeps.tagPolicies); a policy it reads is shared only under the digest
 * it was read for.
 */
export function readTagDecisions(
  authorizer: Authorizer,
  principal: Principal,
  policies?: TagPolicies,
) {
  // Whether the reader sees each tag in the clear.
  const decided = new Map<string, Promise<boolean>>();
  // Each masked tag's policy, by the catalog digest it was read for.
  const read = new Map<string, Promise<TagPolicy>>();
  const share = <T>(
    kept: Map<string, Promise<T>>,
    key: string,
    one: Promise<T>,
  ) => {
    kept.set(key, one);
    one.catch(() => {
      if (kept.get(key) === one) kept.delete(key);
    });
  };
  return async (
    tags: readonly string[],
    catalog: { digest: string; policies: ReadonlyMap<string, TagPolicy> },
  ): Promise<ReadonlyMap<string, TagDecided>> => {
    const wanted = [...new Set(tags)];
    for (const tag of wanted)
      if (!POLICY_TAG_PATTERN.test(tag))
        throw new DecideFailed(new InvalidPolicyTag(tag));
    const asked = wanted.filter((tag) => !decided.has(tag));
    if (asked.length > 0) {
      const decision = decideTags(authorizer, principal, asked).catch(
        (error: unknown) => {
          throw new DecideFailed(error);
        },
      );
      for (const tag of asked)
        share(
          decided,
          tag,
          decision.then(({ unmasked }) => unmasked.has(tag)),
        );
    }
    const clear = await Promise.all(
      wanted.map((tag) => {
        const one = decided.get(tag);
        if (one === undefined) throw new Error(`Tag ${tag} was not asked.`);
        return one;
      }),
    );
    const masked = wanted.filter((_, index) => clear[index] !== true);
    const key = (tag: string) => JSON.stringify([catalog.digest, tag]);
    const unread =
      policies === undefined ? [] : masked.filter((tag) => !read.has(key(tag)));
    if (policies !== undefined && unread.length > 0) {
      const found = policies(unread);
      for (const tag of unread)
        share(
          read,
          key(tag),
          found.then((each) => each.get(tag) ?? tagPolicy(tag, null, null)),
        );
    }
    const decidedPolicies = await Promise.all(
      masked.map(
        async (tag) =>
          [
            tag,
            policies === undefined
              ? catalog.policies.get(tag)
              : await read.get(key(tag)),
          ] as const,
      ),
    );
    const out = new Map<string, TagDecided>();
    wanted.forEach((tag, index) => {
      if (clear[index] === true) out.set(tag, { unmasked: true });
    });
    for (const [tag, policy] of decidedPolicies)
      out.set(tag, {
        unmasked: false,
        policy: policy ?? tagPolicy(tag, null, null),
      });
    return out;
  };
}

type Columns = Map<string, string[]>;
/** Where every tag of the catalog sits, names folded to lower case. */
type TagCatalog = {
  /** mart → column → tags, dimension tags included on the columns they read. */
  marts: Map<string, Columns>;
  /** mart → column → tags whose mask does not fit the column's type. */
  unfit: Map<string, Columns>;
  /** AML model → the mart it reads. */
  models: Map<string, string>;
  /** Every AML model the catalog holds a node for. */
  known: Set<string>;
  byName: Columns;
  unfitByName: Columns;
  /** `model.field` of dimensions and measures, and a dataset metric's name. */
  fields: Columns;
  fieldsUnfit: Columns;
  /**
   * Every field the catalog lists, tagged or not: each dimension, each
   * measure its model's `measure_policy_tags` names, and each metric of the
   * dataset. A field outside it is missing, and fails closed.
   */
  listed: Set<string>;
  /** The dataset's metrics, by name. */
  metrics: Set<string>;
  /** Tagged dimensions whose tags sit on the columns they read. */
  placed: Set<string>;
  /**
   * The dataset's tagged dimensions with no `reads` edge, by folded
   * `model.field`: their tags sit on no column the catalog names, so a query
   * that names one places them on the columns anfra compiles it to
   * (QueryMasking.place).
   */
  unread: Map<string, { field: string } & FieldTags>;
  /**
   * A measure's or metric's tags that sit on no column it reads, where the
   * catalog publishes them: its own `policy:` tags, its fallback's, and
   * those of the fields it references. Every tag of a metric marked
   * `policy_tags_fallback` is here. Its other tags came from the columns it
   * reads, where they sit.
   */
  own: Columns;
  /**
   * Every name that shows a metric's targets, `plan_<metric>` and
   * `plan_variance_of_<metric>`, with each metric it may be read as, whether
   * or not the catalog lists the name yet. The metric's tags sit on no column of the
   * published targets, so a query that names one is decided by the metric's
   * own value too (QueryMasking.targets).
   */
  targets: Map<string, TargetOf[]>;
  all: Set<string>;
  /**
   * Each column the served run's lineage step flags, by column name folded:
   * denied for every caller (lineage-untagged.ts, lineage-flags.ts). Each
   * flag names its own model, so a plan whose reads are known is refused for
   * that model's column alone (refuseLockedReads), and any other by the name.
   */
  lineage: Map<string, LineageFlag[]>;
  /**
   * The relations the served run's lineage step recorded columns for: each
   * dbt model and raw table of its build, folded. A plan that reads any
   * other relation is refused. Null when the served run declares no tag, or
   * nothing is served yet.
   */
  recorded: {
    run: string | null;
    relations: Set<string>;
    /** Each recorded relation's columns, folded. */
    columns: Map<string, Set<string>>;
    /** A run in force does not say which model a relation is (RunColumns). */
    unrelated?: boolean;
  } | null;
  /**
   * Each mart relation the runs in force serve, by the name a compiled plan
   * reads, its dbt alias: the dbt models it is, folded (RunColumns
   * relations). The catalog and the record name the model, so a plan's
   * relation resolves through this first. Empty when nothing is recorded.
   */
  served: Map<string, Set<string>>;
  /**
   * A digest of how the catalog places its tags and of their policies: which
   * tags sit on which columns, fields, measures and metrics, which mart each
   * model reads where that mart carries a tag, and each tag's mask and
   * aggregates. Two catalogs with one digest place every tag on the same
   * columns and fields and mask it alike. A field or model added without a
   * tag leaves it unchanged. Empty when the catalog carries no tag.
   */
  digest: string;
  /**
   * Each tag's published policy, read in the snapshot the digest was read
   * in, so a query masks by the very policies its digest covers. A tag
   * without a `policy_tag` node is absent, and reads as deny.
   */
  policies: Map<string, TagPolicy>;
};

const tagList = z.array(z.string());
const measureTags = z.record(z.string(), tagList);
const fold = (name: string) => name.toLowerCase();
/**
 * A header field as the plan's parse names its output: libpg-query cuts a
 * name to 63 bytes, and the plan check accepts a longer one only as a label
 * of the outermost select no other name shares (plan-syntax.ts).
 */
const planName = (name: string) => fold(clipName(name));
/** The prefix of the metric `mb build` adds to bind an alert to its served AML (semantic_source.py). */
export const SOURCE_CHECK_PREFIX = "mb_source_";

const add = (
  into: Map<string, readonly string[]>,
  key: string,
  tags: readonly string[],
) => {
  if (tags.length === 0 && into.has(key)) return;
  into.set(key, [...new Set([...(into.get(key) ?? []), ...tags])].sort());
};
const addColumn = (
  into: Map<string, Columns>,
  mart: string,
  column: string,
  tags: readonly string[],
) => {
  const columns = into.get(mart) ?? new Map<string, string[]>();
  add(columns, column, tags);
  into.set(mart, columns);
};
/** `<model>.<column>` in its two parts; a dbt model's name holds no dot. */
const splitColumn = (name: string) => {
  const dot = name.indexOf(".");
  return dot < 0 ? [name, ""] : [name.slice(0, dot), name.slice(dot + 1)];
};
const splitId = (id: string, kind: string) =>
  splitColumn(id.slice(kind.length + 1));

/** The names the metrics that read targets take (docs/decisions/budgets.md). */
const TARGET_PREFIXES = ["plan_variance_of_", "plan_"] as const;

/** The metric a target is set for, the dataset that holds it and the tags it carries. */
type TargetOf = { metric: string; dataset: string; tags: readonly string[] };

/**
 * Reads every tagged column, field, measure and metric of the catalog, and
 * which mart each AML model reads. Columns are read across every dataset, so
 * a compiled plan that names a mart outside the dataset still finds its tags.
 * A tag in `policy_tags_unfit` has a mask the node's type cannot take, and is
 * kept apart so it denies the node.
 *
 * A kept catalog is served while its change mark holds, so every table read
 * here needs the change_record_write('catalog') trigger: a new table goes in
 * migration and in TABLES of change-marks_security_test.ts.
 */
async function tagCatalog(
  db: Queryable,
  dataset: string,
  inForce?: RunsInForce,
): Promise<TagCatalog> {
  const nodes = await db.query<{
    id: string;
    kind: string;
    tags: unknown;
    unfit: unknown;
    measures: unknown;
    measures_unfit: unknown;
    measures_own: unknown;
    own: unknown;
    fallback: unknown;
    datasets: string[] | null;
    declared_in: unknown;
  }>(
    `select id, kind, datasets,
         case when kind = 'dimension' then attrs->'declared_in' end as declared_in,
         masking->'tags' as tags, masking->'unfit' as unfit,
         masking->'measures' as measures, masking->'measures_unfit' as measures_unfit,
         masking->'measures_own' as measures_own, masking->'own' as own, masking->'fallback' as fallback
       from catalog_node where masking is not null order by id`,
  );
  // The flags and declared column tags of the generation anfra serves, from
  // the lineage step that ran before its publish, never the catalog's later
  // copy. A flagged or tagged column the catalog has no node for yet is
  // denied or masked all the same.
  const served = await servedRunLineage(db, inForce);
  const flagged = dbtColumnFlags(served.flags);
  const catalog: TagCatalog = {
    marts: new Map(),
    unfit: new Map(),
    models: new Map(),
    known: new Set(),
    byName: new Map(),
    unfitByName: new Map(),
    fields: new Map(),
    fieldsUnfit: new Map(),
    listed: new Set(),
    metrics: new Set(),
    placed: new Set(),
    unread: new Map(),
    own: new Map(),
    targets: new Map(),
    all: new Set(),
    lineage: new Map(),
    recorded: null,
    served: new Map(),
    digest: "",
    policies: new Map(),
  };
  const dimensions = new Map<
    string,
    { tags: string[]; unfit: string[]; here: boolean }
  >();
  for (const node of nodes.rows) {
    const tags = node.tags === null ? [] : tagList.parse(node.tags);
    const unfit = node.unfit === null ? [] : tagList.parse(node.unfit);
    for (const tag of [...tags, ...unfit]) catalog.all.add(tag);
    if (node.kind === "dbt_column") {
      const [mart = "", column = ""] = splitId(node.id, "dbt_column").map(fold);
      addColumn(catalog.marts, mart, column, tags);
      add(catalog.byName, column, tags);
      if (unfit.length) {
        addColumn(catalog.unfit, mart, column, unfit);
        add(catalog.unfitByName, column, unfit);
      }
    } else if (node.kind === "dimension") {
      const key = fold(node.id.slice("dimension:".length));
      catalog.listed.add(key);
      if (tags.length === 0 && unfit.length === 0) continue;
      add(catalog.fields, key, tags);
      if (unfit.length) add(catalog.fieldsUnfit, key, unfit);
      // A dimension a dataset declares is one only its queries can name. A
      // node that says neither counts in every dataset.
      const declared =
        node.declared_in == null
          ? node.datasets
          : tagList.parse(node.declared_in);
      const here = !declared?.length || declared.includes(dataset);
      dimensions.set(node.id, { tags, unfit, here });
    } else if (node.kind === "metric") {
      const [owner, name = ""] = splitId(node.id, "metric");
      // A project metric's name is one dataset's alone, and a target is set on
      // it. A template's copy of the metric holds no target.
      if (node.id.startsWith("metric:"))
        for (const prefix of TARGET_PREFIXES) {
          const shown = fold(`${prefix}${name}`);
          catalog.targets.set(shown, [
            ...(catalog.targets.get(shown) ?? []),
            { metric: name, dataset: owner ?? "", tags: [...tags, ...unfit] },
          ]);
        }
      if (owner !== dataset) continue;
      catalog.listed.add(fold(name));
      catalog.metrics.add(fold(name));
      add(catalog.fields, fold(name), tags);
      if (unfit.length) add(catalog.fieldsUnfit, fold(name), unfit);
      if (node.own !== null)
        add(catalog.own, fold(name), tagList.parse(node.own));
      // A metric whose tags came from the fallback has none on a column.
      if (node.fallback !== null && node.fallback !== false)
        add(catalog.own, fold(name), [...tags, ...unfit]);
    } else {
      const model = fold(node.id.slice("model:".length));
      catalog.known.add(model);
      if (node.measures !== null)
        for (const [measure, carried] of Object.entries(
          measureTags.parse(node.measures),
        )) {
          const key = `${model}.${fold(measure)}`;
          catalog.listed.add(key);
          add(catalog.fields, key, carried);
          for (const tag of carried) catalog.all.add(tag);
        }
      if (node.measures_own !== null)
        for (const [measure, own] of Object.entries(
          measureTags.parse(node.measures_own),
        ))
          add(catalog.own, `${model}.${fold(measure)}`, own);
      if (node.measures_unfit !== null)
        for (const [measure, carried] of Object.entries(
          measureTags.parse(node.measures_unfit),
        )) {
          add(catalog.fieldsUnfit, `${model}.${fold(measure)}`, carried);
          for (const tag of carried) catalog.all.add(tag);
        }
    }
  }
  // The served run's declared tags, beside the catalog's: a column added or
  // tagged by this generation carries its tags before the catalog sync.
  const runRows: Record<string, unknown>[] = [];
  if (served.columns?.declares) {
    const relations = new Set<string>();
    const listed = new Map<string, Set<string>>();
    for (const [id, { tags, unfit }] of served.columns.columns) {
      const raw = id.startsWith("raw_column:");
      const [owner = "", column = ""] = splitId(
        id,
        raw ? "raw_column" : "dbt_column",
      );
      // A raw column is <schema>.<table>.<column>: its relation is the table.
      const [table, name] = raw
        ? [
            column.slice(0, column.indexOf(".")),
            column.slice(column.indexOf(".") + 1),
          ]
        : [owner, column];
      relations.add(table);
      listed.set(table, (listed.get(table) ?? new Set()).add(fold(name)));
      for (const tag of [...tags, ...unfit]) catalog.all.add(tag);
      if (raw) continue;
      addColumn(catalog.marts, table, name, tags);
      add(catalog.byName, name, tags);
      if (unfit.length) {
        addColumn(catalog.unfit, table, name, unfit);
        add(catalog.unfitByName, name, unfit);
      }
      if (tags.length || unfit.length)
        runRows.push({ id: `run:${id}`, kind: "dbt_column", tags, unfit });
    }
    catalog.recorded = {
      run: served.run,
      relations,
      columns: listed,
      ...(served.columns.unrelated && { unrelated: true }),
    };
    catalog.served = served.columns.relations;
  }
  for (const [name, flags] of flagged) {
    const column = name.slice(name.indexOf(".") + 1);
    catalog.lineage.set(column, [
      ...(catalog.lineage.get(column) ?? []),
      ...flags,
    ]);
  }
  if (
    catalog.all.size === 0 &&
    catalog.lineage.size === 0 &&
    catalog.recorded === null
  )
    return catalog;
  const edges = await db.query<{ child_id: string; parent_id: string }>(
    // The parent kinds are disjoint. PostgreSQL can scan the small model
    // index and look up only the tagged dimensions by their child keys.
    `select child_id, parent_id from catalog_edge
       where edge_type = 'reads' and child_id like 'model:%' and parent_id like 'dbt_model:%'
     union all
     select child_id, parent_id from catalog_edge
       where edge_type = 'reads' and child_id = any($1::text[]) and parent_id like 'dbt_column:%'
     order by child_id, parent_id`,
    [[...dimensions.keys()]],
  );
  for (const edge of edges.rows) {
    if (edge.child_id.startsWith("model:")) {
      catalog.models.set(
        fold(edge.child_id.slice("model:".length)),
        fold(edge.parent_id.slice("dbt_model:".length)),
      );
      continue;
    }
    // A dimension's own policy: tags apply to every column it reads.
    const [mart = "", column = ""] = splitId(edge.parent_id, "dbt_column").map(
      fold,
    );
    const { tags = [], unfit = [] } = dimensions.get(edge.child_id) ?? {};
    catalog.placed.add(fold(edge.child_id.slice("dimension:".length)));
    addColumn(catalog.marts, mart, column, tags);
    add(catalog.byName, column, tags);
    if (unfit.length) {
      addColumn(catalog.unfit, mart, column, unfit);
      add(catalog.unfitByName, column, unfit);
    }
  }
  for (const [id, { tags, unfit, here }] of dimensions) {
    const field = id.slice("dimension:".length);
    if (here && !catalog.placed.has(fold(field)))
      catalog.unread.set(fold(field), { field, tags, unfit });
  }
  catalog.digest = await placementDigest(
    db,
    catalog,
    [...nodes.rows, ...runRows],
    edges.rows,
    [...flagged],
  );
  return catalog;
}

/** What one kept catalog may hold, counted as placementCacheBytes counts. */
export const PLACEMENT_CACHE_BYTES = 8 * 1024 * 1024;
/** What every kept catalog together may hold; the oldest go first past it. */
export const PLACEMENT_CACHE_TOTAL_BYTES = 64 * 1024 * 1024;
/** The fewest and the most catalogs, one per dataset and runs in force, kept. */
export const PLACEMENT_CACHE_CATALOGS = 4;
export const PLACEMENT_CACHE_MAX_CATALOGS = 32;

/**
 * How many catalogs a process keeps when it serves `served` datasets: one
 * each, so every dataset's first reader finds its catalog kept, from
 * PLACEMENT_CACHE_CATALOGS (a publish keeps two generations of a few) to
 * PLACEMENT_CACHE_MAX_CATALOGS, and always within PLACEMENT_CACHE_TOTAL_BYTES.
 */
export function placementCacheCatalogs(served: number): number {
  return Math.min(
    PLACEMENT_CACHE_MAX_CATALOGS,
    Math.max(PLACEMENT_CACHE_CATALOGS, served),
  );
}

// A kept catalog holds every tagged column, recorded relation and flag of its
// runs, and a dimension may put its tags on many columns. Count each string
// where it is held, at two bytes a character, and each slot of a map, set,
// array or object at 32 bytes, more than V8 spends, and keep the catalog only
// within the budget. Undefined past it.
function placementCacheBytes(catalog: TagCatalog): number | undefined {
  let bytes = 0;
  const seen = new Set<object>();
  const pending: unknown[] = [catalog];
  for (let value = pending.pop(); ; value = pending.pop()) {
    if (typeof value === "string") bytes += 16 + 2 * value.length;
    else if (typeof value === "object" && value !== null) {
      if (seen.has(value)) continue;
      seen.add(value);
      const items =
        value instanceof Map
          ? [...value].flat()
          : value instanceof Set || Array.isArray(value)
            ? [...(value as Iterable<unknown>)]
            : Object.values(value);
      bytes += 32 + 32 * items.length;
      for (const item of items) pending.push(item);
    } else bytes += 8;
    if (bytes > PLACEMENT_CACHE_BYTES) return undefined;
    if (pending.length === 0) return bytes;
  }
}

/**
 * One bounded catalog cache per query service. All reader decisions stay in
 * requestMasking. Given a request, every query of that request shares the
 * catalog the first of them validated for the same dataset and runs in
 * force: a page or goals read's queries are masked under one catalog,
 * validated after the read began, instead of each validating its own.
 */
export function createPlacementReader(
  pool: Pick<Pool, "query" | "connect">,
  catalogs = PLACEMENT_CACHE_CATALOGS,
) {
  const validate = createValidatedPlacementReader(pool, catalogs);
  const perRequest = new WeakMap<object, Map<string, Promise<TagCatalog>>>();
  const read = (
    dataset: string,
    runs: RunsInForce,
    request?: object,
  ): Promise<TagCatalog> => {
    if (request === undefined) return validate(dataset, runs);
    const key = JSON.stringify([dataset, runs.stamp]);
    let shared = perRequest.get(request);
    if (!shared) {
      shared = new Map();
      perRequest.set(request, shared);
    }
    const kept = shared.get(key);
    if (kept) return kept;
    const reading = validate(dataset, runs);
    shared.set(key, reading);
    // A failed read is not shared: the request's next query reads again.
    const own = shared;
    reading.catch(() => {
      if (own.get(key) === reading) own.delete(key);
    });
    return reading;
  };
  return Object.assign(read, { kept: validate.kept });
}

/**
 * Keeps up to `catalogs` catalogs, within PLACEMENT_CACHE_TOTAL_BYTES, each with the mark of the snapshot it was read
 * in. A kept catalog is served while its mark holds: every committed write to
 * a table tagCatalog reads records itself in change_record, domain catalog,
 * in the writer's own transaction. A miss marks the snapshot it reads the catalog
 * in, so a kept catalog never pairs one catalog state with another's mark.
 */
function createValidatedPlacementReader(
  pool: Pick<Pool, "query" | "connect">,
  catalogs: number,
) {
  type Entry =
    | { mark: ChangeMark; catalog: Promise<TagCatalog>; bytes: number }
    | { skipUntil: number };
  const cache = new Map<string, Entry>();
  const remember = (key: string, entry: Entry) => {
    const first = cache.keys().next();
    if (!cache.has(key) && cache.size >= catalogs && !first.done)
      cache.delete(first.value);
    cache.set(key, entry);
  };
  // Past PLACEMENT_CACHE_TOTAL_BYTES the oldest catalogs go, never `kept`.
  const trim = (kept: string) => {
    let total = 0;
    for (const entry of cache.values())
      if ("mark" in entry) total += entry.bytes;
    for (const [key, entry] of cache) {
      if (total <= PLACEMENT_CACHE_TOTAL_BYTES) return;
      // A catalog still being read (bytes 0) frees nothing; leave it.
      if (key === kept || !("mark" in entry) || entry.bytes === 0) continue;
      total -= entry.bytes;
      cache.delete(key);
    }
  };
  // A catalog too large to keep is read directly. Recheck it after a minute.
  const skip = (key: string) => {
    remember(key, { skipUntil: Date.now() + 60_000 });
  };
  const read = async (
    dataset: string,
    runs: RunsInForce,
  ): Promise<TagCatalog> => {
    const key = JSON.stringify([dataset, runs.stamp]);
    if (key.length > 4096)
      return readSnapshot(pool, (db) => tagCatalog(db, dataset, runs));
    const entry = cache.get(key);
    if (entry && "skipUntil" in entry && Date.now() < entry.skipUntil)
      return readSnapshot(pool, (db) => tagCatalog(db, dataset, runs));
    if (
      entry &&
      "mark" in entry &&
      (await checkChanges(pool, "catalog", entry.mark)).unchanged
    )
      return entry.catalog;
    return readSnapshot(pool, async (db) => {
      const { mark } = await checkChanges(db, "catalog");
      // A concurrent read may have kept this catalog while the mark was
      // taken. Its catalog is current for this snapshot too when its mark
      // holds here, so concurrent reads share one catalog.
      const kept = cache.get(key);
      if (
        kept &&
        kept !== entry &&
        "mark" in kept &&
        (await checkChanges(db, "catalog", kept.mark)).unchanged
      )
        return kept.catalog;
      const filling = {
        mark,
        catalog: tagCatalog(db, dataset, runs),
        bytes: 0,
      };
      remember(key, filling);
      try {
        const catalog = await filling.catalog;
        if (cache.get(key) === filling) {
          const bytes = placementCacheBytes(catalog);
          if (bytes === undefined) skip(key);
          else {
            filling.bytes = bytes;
            trim(key);
          }
        }
        return catalog;
      } catch (error) {
        if (cache.get(key) === filling) cache.delete(key);
        throw error;
      }
    });
  };
  /**
   * The datasets whose newest entry is a kept catalog. One too large to keep
   * is left out, though an older generation of it is still kept, so nothing
   * reads it whole again on every pass.
   */
  const kept = (): string[] => {
    const newest = new Map<string, Entry>();
    for (const [key, entry] of cache) {
      const [dataset] = JSON.parse(key) as [string, string];
      newest.delete(dataset);
      newest.set(dataset, entry);
    }
    return [...newest]
      .filter(([, entry]) => "mark" in entry)
      .map(([dataset]) => dataset);
  };
  return Object.assign(read, { kept });
}

/** At most this many plans' bindings are kept per tag catalog. */
export const BINDS_PER_CATALOG = 1024;
/** A binding counted above this is used and not kept. */
export const BIND_MAX_BYTES = 64 * 1024;
/** What every catalog's kept bindings together may hold. */
export const BINDS_BUDGET_BYTES = 4 * 1024 * 1024;
const binds = catalogKept<PlanOutput>({
  perCatalog: BINDS_PER_CATALOG,
  maxBytes: BIND_MAX_BYTES,
  budgetBytes: BINDS_BUDGET_BYTES,
});
let bound = 0;

/** A binding counted as two bytes a character and a slot a string or segment. */
function bindBytes(output: PlanOutput): number {
  let bytes = 512;
  for (const segment of output.segments) {
    bytes += 64 + 2 * (segment.open?.length ?? 0);
    for (const column of segment.columns)
      bytes += 64 + 2 * (column?.length ?? 0);
  }
  return bytes;
}

const frozenOutput = (output: PlanOutput): PlanOutput =>
  Object.freeze({
    segments: Object.freeze(
      output.segments.map((segment) =>
        Object.freeze({
          ...segment,
          columns: Object.freeze([...segment.columns]),
        }),
      ),
    ),
  }) as PlanOutput;

/**
 * refuseUnrecorded's answer for this plan against this catalog: a plan that
 * bound is kept under the catalog object and a sha256 of its text, and served
 * again only for exactly those. The binding reads nothing but the plan's
 * names, which its text decides, and the catalog's record, served marts and
 * models, which a new catalog object replaces on any catalog write, publish
 * or rollback. The names come from planNames, which caches them by the same
 * text. A refusal is never kept.
 */
export async function boundPlan(
  catalog: TagCatalog,
  sql: string,
): Promise<PlanOutput | undefined> {
  if (catalog.recorded === null) return undefined;
  const key = createHash("sha256").update(sql).digest("base64");
  const found = binds.get(catalog, key);
  if (found !== undefined) return found;
  bound++;
  // The names are read from the very text the key hashes, never passed in,
  // so no caller can keep one plan's binding under another plan's text.
  const names = await planNames(sql);
  let binding: ReturnType<typeof refuseUnrecorded>;
  try {
    binding = refuseUnrecorded(catalog, names);
  } catch (error) {
    // What the plan reads is not certain, so a lock counts by its name.
    refuseLineage(catalog, names);
    throw error;
  }
  if (binding === undefined) return undefined;
  // A kept binding passed this for the same catalog, locks included.
  refuseLockedReads(catalog, binding.reads);
  // A run in force may serve a relation as a model the record cannot name.
  if (catalog.recorded.unrelated) refuseLineage(catalog, names);
  const { output } = binding;
  const bytes = bindBytes(output);
  // Too large to keep: used as it is, without a frozen copy.
  if (bytes > BIND_MAX_BYTES) return output;
  const kept = frozenOutput(output);
  binds.keep(catalog, key, kept, bytes);
  return kept;
}

/** How many plans refuseUnrecorded has bound, and what is kept, for tests. */
export function planBinds(): { bound: number; values: number; bytes: number } {
  return { bound, ...binds.size() };
}

/**
 * Refuses a plan that reads a relation or a column the lineage step of no
 * run in force recorded: its tags are unknown, so it is never served clear.
 * A relation is matched by its own name, never by its SQL alias: first as a
 * mart relation the record serves (its dbt alias, catalog.served), refused
 * when the runs in force serve it as different models, then directly or as
 * an AML model whose mart is recorded. Every column reference is bound as
 * DuckDB and Postgres bind it (bindPlan, docs/decisions/masking_binding.md),
 * reading the record as a lower bound on each relation's columns: a
 * reference is accepted only where it binds to a column the record lists,
 * and a plan holding a node, clause or function off the binder's closed set
 * is refused. Returns the plan's output, for refuseUnrecordedAnswer, and
 * the columns it reads of each mart, for refuseLockedReads.
 */
function refuseUnrecorded(
  catalog: TagCatalog,
  names: PlanNames,
): { output: PlanOutput; reads: PlanReads } | undefined {
  const { recorded } = catalog;
  if (recorded === null) return undefined;
  const martOf = (relation: PlanRelation) => {
    const name = fold(relation.name);
    const served = catalog.served.get(name);
    if (served !== undefined)
      return served.size === 1 ? [...served][0] : undefined;
    return recorded.relations.has(name) ? name : catalog.models.get(name);
  };
  // A column named through a recorded relation's alias anywhere must be
  // listed for that relation's mart. bindPlan refuses a relation the record
  // does not know, in its own scope, never by a CTE's name elsewhere.
  const marts = new Map<string, string>();
  for (const relation of names.relations) {
    const mart = martOf(relation);
    if (mart !== undefined && recorded.relations.has(mart))
      marts.set(fold(relation.alias ?? relation.name), mart);
  }
  for (const parts of names.references) {
    const mart = parts.length > 1 ? marts.get(parts.at(-2) ?? "") : undefined;
    const column = parts.at(-1) ?? "";
    if (mart !== undefined && recorded.columns.get(mart)?.has(column) !== true)
      throw columnUnrecorded(recorded.run, `${mart}.${column}`);
  }
  const bound: Binding =
    names.tree === undefined
      ? {
          unbound: {
            reason: "shape",
            column: "aql",
            ...(names.unbindable !== undefined && {
              construct: names.unbindable,
            }),
          },
        }
      : bindPlan(names.tree, (relation) => {
          const mart = martOf(relation);
          const columns =
            mart === undefined ? undefined : recorded.columns.get(mart);
          return mart === undefined || columns === undefined
            ? undefined
            : { mart, columns };
        });
  if ("output" in bound) return bound;
  const { reason, relation, column, construct } = bound.unbound;
  if (reason === "function") throw functionUnchecked(column);
  const misread = refusedName(construct);
  if (misread !== undefined) throw nameUnreadable(misread);
  const field = relation ? `${relation}.${column}` : column;
  throw columnUnrecorded(
    recorded.run,
    field,
    reason === "source"
      ? `Qualify ${column} with the relation the plan means it to read, in the select that reads it: SQL may bind it to a column of ${relation ?? column} the record does not list. If ${field} is a new column, run the chain (mb run chain) so the policy_tag_lineage step records it, then retry.`
      : reason === "nothing"
        ? `Name a column a relation the plan reads lists: no source in scope binds ${field}.`
        : reason === "position"
          ? `Name each column instead of reading ${field} by position: the star may read a column the record does not list.`
          : reason === "relation"
            ? undefined
            : construct === undefined
              ? "Send a plan that libpg-query reads, one select whose every column reference names its relation."
              : `Send a plan without ${construct.slice(0, 64)}: the masking check binds only the clauses anfra emits for typed AQL (docs/decisions/masking_binding.md).`,
  );
}

/**
 * A plan calls a function or operator off BOUND_PLAN_FUNCTIONS, in a project
 * that declares a policy tag: it may read a column no reference names, as
 * DuckDB's COLUMNS('re') does. Refused for every caller.
 */
const functionUnchecked = (name: string) =>
  new ServiceError(
    400,
    "invalid_query",
    `The compiled plan calls ${name.slice(0, 64)}, which the policy tag check cannot bind to the columns it reads.`,
    undefined,
    {
      field: name.slice(0, 64),
      value: name.slice(0, 64),
      rule: "In a project that declares a policy tag, a plan may call only functions and operators that read nothing but their arguments (BOUND_PLAN_FUNCTIONS in masked-plan.ts, docs/decisions/masking_binding.md); a project's own sql_* or agg_* passthrough to any other native function is refused for every caller.",
      suggestion:
        "Use AQL's typed functions, or a passthrough to a function on the list; a maintainer adds a native function only after checking it reads nothing but its arguments.",
    },
  );

/** `tenureMonths` as `tenure_months`; undefined when that is not a plain name. */
const lowerName = (name: string): string | undefined => {
  const lower = name
    .replace(/([a-z0-9])([A-Z])|([A-Z])(?=[A-Z][a-z])/gu, (_, a, b, c) =>
      c === undefined ? `${String(a)}_${String(b)}` : `${String(c)}_`,
    )
    .toLowerCase();
  return lower !== name && /^[a-z_][a-z0-9_]*$/u.test(lower)
    ? lower
    : undefined;
};

/**
 * A plan holds a name the two warehouses may bind differently (exactNames in
 * masked-plan.ts), in a project that declares a policy tag. The query gave it
 * or a definition did, so a retry never helps: refused for every caller.
 */
const nameUnreadable = (name: string) => {
  // A definition may give the name, and exports print it: one line, whole characters.
  const shown = name.slice(0, 64).toWellFormed().replace(/\p{C}/gu, " ");
  const lower = lowerName(name)?.slice(0, 64);
  const written = `in lower case with underscores${lower === undefined ? "" : `: ${lower}`}`;
  return new ServiceError(
    400,
    "invalid_query",
    `The query names a column ${shown}. Write it ${written}.`,
    undefined,
    {
      field: shown,
      value: shown,
      rule: "In a project that declares a policy tag, every name in a query's compiled plan is lower case and no two differ only in how they are written: Postgres and DuckDB read a capital differently, so the policy tag check could not tell which column is read (docs/decisions/masking_binding.md).",
      suggestion: `Write ${shown} ${written}, wherever the query gives or uses that name. If the query does not name it, a model or table it reads does: rename it there.`,
    },
  );
};

/**
 * Refuses an answer whose plan returns a star over a relation that may hold
 * a column the record does not list: a star expands to every column of the
 * generation anfra serves, recorded or not. The header must hold exactly
 * the plan's outputs: each named output at its position and, at each star's
 * positions, as many columns as the record lists for it, each one of them.
 * The record lists only columns the warehouse held, so a header of that
 * length holds no other column.
 */
function refuseUnrecordedAnswer(
  catalog: TagCatalog,
  output: PlanOutput | undefined,
  columns: readonly QueryColumn[],
): void {
  const { recorded } = catalog;
  if (recorded === null || output === undefined) return;
  const star = output.segments.find((segment) => segment.open !== undefined);
  if (star?.open === undefined) return;
  const header = columns.map(({ name }) => fold(name));
  const expected = output.segments.reduce(
    (sum, segment) => sum + segment.columns.length,
    0,
  );
  if (header.length !== expected)
    throw columnUnrecorded(
      recorded.run,
      `${star.open}.*`,
      `Name each column instead of selecting ${star.open}.*: the answer has ${String(header.length)} columns where the plan's outputs and the record list ${String(expected)}.`,
    );
  let at = 0;
  for (const segment of output.segments) {
    for (const [index, named] of segment.columns.entries()) {
      const column = header[at + index] ?? "";
      const listed =
        segment.open === undefined
          ? named === null || named === column
          : segment.columns.includes(column);
      if (!listed)
        throw columnUnrecorded(
          recorded.run,
          `${segment.open ?? ""}.${column}`,
          `Name each column instead of selecting ${segment.open ?? "a star"}.*: the answer's column ${String(at + index + 1)} is ${column}, which the plan does not name there.`,
        );
    }
    at += segment.columns.length;
  }
}

/**
 * Refuses a bound plan that reads a column the lineage check flags, of the
 * model the flag names. The binder proved where each reference reads, as both
 * warehouses bind it, so a flag on another model's column of the same name
 * does not count, unless the flag says nothing of the columns below it
 * (flagCounts). A star of a served relation may return a column no record
 * lists, so every flag counts there. Denied for every caller, before any tag
 * is decided.
 */
function refuseLockedReads(catalog: TagCatalog, reads: PlanReads): void {
  const columns = [...reads].flatMap(([mart, names]) =>
    [...names].map((name) => fold(`${mart}.${name}`)),
  );
  const star = [...reads.values()].some((names) => names.has("*"));
  for (const flag of [...catalog.lineage.values()].flat())
    if (star || columns.some((column) => flagCounts(flag, column)))
      throw lineageUntaggedRefusal(flag);
}

/**
 * Refuses a plan whose reads are not certain and that may read a column the
 * lineage check flags, of whatever model: one it names by any part of a
 * reference, or any column when it selects a star or cannot be read.
 */
function refuseLineage(catalog: TagCatalog, names: PlanNames): void {
  if (catalog.lineage.size === 0) return;
  const [flag] = names.everything
    ? [...catalog.lineage.values()].flat()
    : [...names.columns].flatMap(
        (name) => catalog.lineage.get(fold(name)) ?? [],
      );
  if (flag !== undefined) throw lineageUntaggedRefusal(flag);
}

/** A tag list or map with every empty entry left out, keys sorted; undefined when empty. */
const placedTags = (value: unknown): unknown => {
  if (Array.isArray(value))
    return value.length === 0 ? undefined : value.map(String).sort();
  if (value === null || typeof value !== "object") return undefined;
  const kept = Object.entries(value)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .flatMap(([name, each]) => {
      const tags = placedTags(each);
      return tags === undefined ? [] : [[name, tags] as const];
    });
  return kept.length === 0 ? undefined : Object.fromEntries(kept);
};

/**
 * Digests only how the catalog places its tags and their policies (L1): a
 * node that carries no tag, and which mart a model reads when that mart
 * carries none, leave the digest unchanged, so a sync that adds an untagged
 * field never refuses a stored read.
 */
async function placementDigest(
  db: Queryable,
  catalog: TagCatalog,
  nodes: readonly Record<string, unknown>[],
  edges: readonly { child_id: string; parent_id: string }[],
  flagged: readonly (readonly [string, readonly LineageFlag[]])[],
): Promise<string> {
  const placed = nodes.flatMap((node) => {
    const tags = placedTags({
      tags: node.tags,
      unfit: node.unfit,
      measures: node.measures,
      measures_unfit: node.measures_unfit,
      measures_own: node.measures_own,
      own: node.own,
    });
    if (tags === undefined) return [];
    const fallback = node.fallback !== null && node.fallback !== false;
    return [[node.id, node.kind, tags, fallback]];
  });
  const taggedMarts = new Set(
    [...catalog.marts, ...catalog.unfit].flatMap(([mart, columns]) =>
      [...columns.values()].some((tags) => tags.length > 0) ? [mart] : [],
    ),
  );
  const reads = edges.filter(
    (edge) =>
      !edge.child_id.startsWith("model:") ||
      taggedMarts.has(fold(edge.parent_id.slice("dbt_model:".length))),
  );
  // A relation served as a tagged mart under another name places the
  // mart's tags on it; one served as its own model's name places nothing new.
  const aliased = [...catalog.served]
    .filter(
      ([relation, models]) =>
        [...models].some((model) => taggedMarts.has(model)) &&
        !(models.size === 1 && models.has(relation)),
    )
    .map(([relation, models]) => [relation, [...models].sort()] as const)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  const tags = [...catalog.all].sort();
  // Every tag the catalog places, read once in this snapshot: the policies
  // the queries mask by are exactly the ones digested here, and a tag outside
  // the digest has none, so it reads as deny.
  const found = await db.query<{
    name: string;
    description: string | null;
    attrs: unknown;
  }>(TAG_POLICIES_STATEMENT, [tags]);
  for (const row of found.rows)
    catalog.policies.set(
      row.name,
      tagPolicy(row.name, row.description, row.attrs),
    );
  const policies = tags.map((tag) => {
    const policy = catalog.policies.get(tag);
    if (policy === undefined) return [tag, null];
    return [
      tag,
      policy.mask,
      policy.aggregates,
      policy.roundStep?.toString() ?? null,
    ];
  });
  return createHash("sha256")
    .update(
      JSON.stringify([
        placed,
        reads,
        policies,
        flagged.map(([column, flags]) => [
          column,
          flags.map((flag) => flag.tag).sort(),
        ]),
        ...(aliased.length > 0 ? [aliased] : []),
      ]),
    )
    .digest("hex");
}

export const TAG_POLICIES_STATEMENT =
  "select name, description, attrs from catalog_node where kind = 'policy_tag' and name = any($1::text[])";

/** The published policies of the named tags, from their `policy_tag` nodes. */
export function catalogTagPolicies(db: Queryable): TagPolicies {
  return async (tags) => {
    const found = await db.query<{
      name: string;
      description: string | null;
      attrs: unknown;
    }>(TAG_POLICIES_STATEMENT, [[...tags]]);
    const policies = new Map<string, TagPolicy>();
    for (const row of found.rows)
      policies.set(row.name, tagPolicy(row.name, row.description, row.attrs));
    return policies;
  };
}

/**
 * The dbt models a mart relation is served as (catalog.served), by the name a
 * plan reads it by; empty for a name no run in force serves a mart as.
 */
const servedModels = (catalog: TagCatalog, name: string): string[] => [
  ...(catalog.served.get(fold(name)) ?? []),
];

/**
 * A kept catalog is shared by every read while its mark holds and is never
 * changed once built, so what is worked out from it alone is kept beside it,
 * for at most CATALOG_MEMO_ENTRIES names each, and goes with it.
 */
export const CATALOG_MEMO_ENTRIES = 4096;
const catalogMemos = new WeakMap<object, Map<string, unknown>>();
function fromCatalog<T>(part: object, key: string, work: () => T): T {
  let memo = catalogMemos.get(part);
  if (!memo) {
    memo = new Map();
    catalogMemos.set(part, memo);
  }
  if (memo.has(key)) return memo.get(key) as T;
  const value = work();
  if (memo.size < CATALOG_MEMO_ENTRIES) memo.set(key, value);
  return value;
}

/** The physical columns a relation of a plan may read, by the names it uses. */
function relationColumns(
  catalog: TagCatalog,
  from: Map<string, Columns>,
  { name, alias }: PlanRelation,
): ReadonlyMap<string, readonly string[]> | undefined {
  const keys = [
    ...new Set(
      [alias, name]
        .filter((key) => key !== undefined)
        .flatMap((key) => [fold(key), ...servedModels(catalog, key)]),
    ),
  ];
  const known = (key: string) =>
    catalog.models.has(key) || catalog.marts.has(key);
  // A name the catalog does not hold adds nothing, so it is not in the key:
  // the catalog's own names bound what is kept.
  const named = keys.filter((key) => known(key) || from.has(key));
  return fromCatalog(from, named.join("\0"), () => {
    if (!named.some(known)) return undefined;
    const columns = new Map<string, string[]>();
    for (const key of named)
      for (const mart of [key, catalog.models.get(key)])
        for (const [column, tags] of from.get(mart ?? "") ?? [])
          add(columns, column, tags);
    return columns;
  });
}

/** The semantic field behind an answer's column: `model.field` or a metric's name. */
const semanticField = (column: QueryColumn) =>
  column.modelId === undefined
    ? column.fieldName
    : `${column.modelId}.${column.fieldName}`;

/**
 * Every tag of an AML model: its mart's columns and its fields. A model whose
 * mart the catalog cannot name takes every tag of the catalog: masking too
 * much is the safe failure.
 */
function modelTags(catalog: TagCatalog, model: string): string[] {
  const mart = catalog.models.get(model);
  if (mart === undefined && !catalog.marts.has(model)) return [...catalog.all];
  return [
    ...fromCatalog(catalog, `model_tags\0${model}`, () =>
      everyModelTag(catalog, model, mart),
    ),
  ];
}

function everyModelTag(
  catalog: TagCatalog,
  model: string,
  mart: string | undefined,
): readonly string[] {
  const every = new Set<string>();
  for (const from of [catalog.marts, catalog.unfit])
    for (const tags of from.get(mart ?? model)?.values() ?? [])
      for (const tag of tags) every.add(tag);
  for (const from of [catalog.fields, catalog.fieldsUnfit])
    for (const [field, tags] of from)
      if (field.startsWith(`${model}.`)) for (const tag of tags) every.add(tag);
  return [...every].sort();
}

/**
 * The AML models a relation of a plan reads: those whose mart it is or is
 * served as, or the model of its name. Empty when the catalog cannot name it.
 */
function relationModels(catalog: TagCatalog, relation: string): string[] {
  const models: string[] = [];
  // The relation, and each dbt model it is served as under another name.
  for (const name of new Set([relation, ...servedModels(catalog, relation)])) {
    for (const [model, mart] of catalog.models)
      if (mart === name) models.push(model);
    if (catalog.known.has(name) || catalog.marts.has(name)) models.push(name);
  }
  return [...new Set(models)];
}

/** Every tag of the models behind the relations, or of the catalog for one it cannot name. */
function relationTags(
  catalog: TagCatalog,
  relations: Iterable<string>,
): Set<string> {
  const every = new Set<string>();
  for (const relation of relations) {
    const models = relationModels(catalog, relation);
    if (models.length === 0) return new Set(catalog.all);
    for (const model of models)
      for (const tag of modelTags(catalog, model)) every.add(tag);
  }
  return every;
}

/**
 * The relations a plan reads, CTEs left out: what its fields may read. A
 * relation named like a CTE somewhere in the plan stays in when the catalog
 * names it, since it may be read outside that CTE's scope.
 */
const readRelations = (catalog: TagCatalog, names: PlanNames) =>
  names.relations
    .filter(
      (relation) =>
        relation.schema ||
        !names.ctes.has(relation.name) ||
        relationModels(catalog, relation.name).length > 0,
    )
    .map((relation) => relation.name);

/**
 * The semantic tags of every model a plan reads (spec decision 4 at verify
 * time): its dimensions', measures' and the dataset's metrics' tags, each
 * with a field that carries it, and whether every field carrying it has it
 * on a column it reads. A dimension with a `reads` edge has every tag there;
 * a measure or metric has each tag but its own, which sits on no column
 * (general M1); a fallback's tags are its own too. Without published own
 * tags, every tag counts as its own. A
 * relation the catalog cannot name reads every field.
 */
function semanticTags(
  catalog: TagCatalog,
  names: PlanNames,
): Map<string, { field: string; placed: boolean }> {
  const models = new Set<string>();
  let everything = names.everything;
  for (const relation of readRelations(catalog, names)) {
    const found = relationModels(catalog, relation);
    if (found.length === 0) everything = true;
    for (const model of found) models.add(model);
  }
  const carried = new Map<string, { field: string; placed: boolean }>();
  for (const from of [catalog.fields, catalog.fieldsUnfit])
    for (const [field, tags] of from) {
      const dot = field.indexOf(".");
      const reads =
        dot < 0
          ? catalog.metrics.has(field)
          : everything || models.has(field.slice(0, dot));
      if (!reads) continue;
      const own = catalog.own.get(field);
      for (const tag of tags) {
        const placed =
          from === catalog.fields &&
          (catalog.placed.has(field) ||
            (own !== undefined && !own.includes(tag)));
        const before = carried.get(tag);
        // The field named is one that leaves the tag unplaced.
        carried.set(tag, {
          field: before && !before.placed ? before.field : field,
          placed: (before?.placed ?? true) && placed,
        });
      }
    }
  return carried;
}

type FieldTags = { tags: readonly string[]; unfit: readonly string[] };

/**
 * The tags of each field that sit on no column it reads, by the field's own
 * name: a dataset metric's, and those of a measure or dimension of any model.
 * The plan shows none of them, so a computed field can only take them from
 * the name its query writes. Without published own tags every tag counts.
 */
const unplacedTags = (catalog: TagCatalog) => tagsByName(catalog, false);
/** The tags a measure or metric takes from a column it reads, likewise. */
const columnTags = (catalog: TagCatalog) => tagsByName(catalog, true);
const tagsByName = (
  catalog: TagCatalog,
  onColumn: boolean,
): ReadonlyMap<string, FieldTags> =>
  fromCatalog(catalog, onColumn ? "column_tags" : "unplaced_tags", () => {
    const found = new Map<string, { tags: Set<string>; unfit: Set<string> }>();
    for (const from of [catalog.fields, catalog.fieldsUnfit])
      for (const [field, tags] of from) {
        if (catalog.placed.has(field)) continue;
        const own = catalog.own.get(field);
        const loose = tags.filter(
          (tag) => (own?.includes(tag) ?? true) !== onColumn,
        );
        if (loose.length === 0) continue;
        const name = field.slice(field.indexOf(".") + 1);
        const into = found.get(name) ?? { tags: new Set(), unfit: new Set() };
        found.set(name, into);
        for (const tag of loose) {
          into.tags.add(tag);
          if (from === catalog.fieldsUnfit) into.unfit.add(tag);
        }
      }
    return new Map(
      [...found].map(([name, { tags, unfit }]) => [
        name,
        { tags: [...tags], unfit: [...unfit] },
      ]),
    );
  });
/** The own name of every field and metric the catalog lists. */
const fieldWords = (catalog: TagCatalog): ReadonlySet<string> =>
  fromCatalog(
    catalog,
    "field_words",
    () =>
      new Set(
        [...catalog.listed, ...catalog.metrics].map((field) =>
          field.slice(field.indexOf(".") + 1),
        ),
      ),
  );
/**
 * Whether a text names a field. anfra can glue an operator to a name, so a
 * name counts at the end of a longer word too, unless that word is another
 * listed field joined by an underscore: `plan_x` is no `x`, and no operator
 * ends in one.
 */
const names = (
  text: string,
  name: string,
  words: ReadonlySet<string>,
  /** Whether the whole word from `at` to `end` names something else. */
  other: (at: number, end: number) => boolean = () => false,
) => {
  for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1)) {
    const end = at + name.length;
    if (/\w/.test(text.charAt(end)) || other(at, end)) continue;
    if (text.charAt(at - 1) !== "_") return true;
    let start = at;
    while (start > 0 && /\w/.test(text.charAt(start - 1))) start--;
    if (!words.has(text.slice(start, end))) return true;
  }
  return false;
};

/**
 * Whether a text may name a dimension, by the dimension's own folded name. The
 * label a block gives an output, written `{ <name>: …` or `, <name>: …`, does
 * not. Every other shape does, the same name on another model included: a
 * function a query declares can give a model any other model's name. Exported
 * for its test.
 */
export const namesDimension = (
  text: string,
  name: string,
  words: ReadonlySet<string>,
) =>
  names(
    text,
    name,
    words,
    (at, end) =>
      /^\s*:(?!:)/.test(text.slice(end, end + 64)) &&
      /[{,]\s*$/.test(text.slice(Math.max(0, at - 64), at)),
  );

/** Every text of a query that may name a field, folded. */
const queryTexts = (query: {
  aql: string;
  input: QueryTransforms | undefined;
}) =>
  [
    query.aql,
    ...(query.input ? inputAqlTexts(query.input) : []).map(({ text }) => text),
  ].map(fold);

type NamedTags = {
  /** Each tag, with the name of a field that carries it. */
  tags: ReadonlyMap<string, string>;
  unfit: ReadonlySet<string>;
};
/**
 * The unplaced tags of every field the query's text or input names. Any
 * computed field may be made of any of them, so each takes them all: AQL
 * reaches a field only by its name. Without the query every field counts as
 * named.
 */
function namedTags(
  catalog: TagCatalog,
  query: { aql: string; input: QueryTransforms | undefined } | undefined,
  unplaced = unplacedTags(catalog),
): NamedTags {
  const tags = new Map<string, string>();
  const unfit = new Set<string>();
  if (unplaced.size === 0) return { tags, unfit };
  const texts = query && queryTexts(query);
  const words = fieldWords(catalog);
  for (const [name, carried] of unplaced) {
    if (texts && !texts.some((text) => names(text, name, words))) continue;
    for (const tag of carried.tags) if (!tags.has(tag)) tags.set(tag, name);
    for (const tag of carried.unfit) unfit.add(tag);
  }
  return { tags, unfit };
}

/**
 * The tags a semantic output column carries from its field, measure or
 * metric. An ad hoc field, or a field the catalog does not list, takes every
 * tag of the models it reads: its own model's, and those of the relations
 * its values come from, or of every relation of the plan when it reads none,
 * and, when it is `computed`, the `named` tags.
 */
function fieldTags(
  catalog: TagCatalog,
  column: QueryColumn,
  reads: readonly string[],
  plan: readonly string[],
  sourceCheck: string | undefined,
  named: Iterable<string>,
  computed: boolean,
): string[] {
  const key = fold(semanticField(column));
  // The alert source check is the core's own constant, `@aql 1`. Only the
  // exact name the alert service expects, referenced bare as the declared
  // metric, is exempt; the query service refuses any caller that names it.
  if (
    sourceCheck !== undefined &&
    column.modelId === undefined &&
    column.fieldName === sourceCheck &&
    (!column.adhoc || !column.isMeasure) &&
    reads.length === 0
  )
    return [];
  // anfra marks a bare dataset metric ad hoc, but not a measure.
  if (
    column.modelId === undefined &&
    catalog.metrics.has(key) &&
    (!column.adhoc || (!column.isMeasure && computed))
  )
    // Another computed value, or a plain breakdown, may take a metric's name.
    return [...new Set([...(catalog.fields.get(key) ?? []), ...named])].sort();
  if (!column.adhoc && column.modelId !== undefined && catalog.listed.has(key))
    return catalog.fields.get(key) ?? [];
  const relations = new Set(
    reads.map((read) => read.slice(0, read.indexOf("."))),
  );
  if (relations.size === 0 && column.modelId === undefined)
    for (const relation of plan) relations.add(relation);
  const every = relationTags(catalog, relations);
  if (column.modelId !== undefined)
    for (const tag of modelTags(catalog, fold(column.modelId))) every.add(tag);
  for (const tag of named) every.add(tag);
  return [...every].sort();
}

/**
 * The tags a listed metric or measure takes only from columns it reads. Not
 * its own, those of its fallback or of a field it references, nor one that
 * does not fit it. None where the catalog does not publish which are its own,
 * for a value the query computes, and where a run in force recorded no
 * columns, or none by relation: a column renamed since the sync, or read
 * through a mart's alias, would read as untagged.
 */
function inheritedTags(
  catalog: TagCatalog,
  column: QueryColumn,
  computed: boolean,
): Set<string> {
  const key = fold(semanticField(column));
  const listed =
    column.modelId === undefined
      ? catalog.metrics.has(key) &&
        (!column.adhoc || (!column.isMeasure && computed))
      : !column.adhoc && column.isMeasure && catalog.listed.has(key);
  const own = catalog.own.get(key);
  const { recorded } = catalog;
  if (!listed || own === undefined || !recorded || recorded.unrelated)
    return new Set();
  const loose = new Set([...own, ...(catalog.fieldsUnfit.get(key) ?? [])]);
  return new Set(
    (catalog.fields.get(key) ?? []).filter((tag) => !loose.has(tag)),
  );
}

/**
 * The tags the conditions of a filtered metric add to the metric's own
 * (filtered-metrics.ts): those of each field its `where`, the query's own
 * `filters` and the structured input name. The catalog must list the field as
 * a dimension whose tags all fit and sit on the columns it reads, so the
 * plan's proof finds them there. Any other field adds every tag of its model
 * and those the output carries as an ad hoc field. A column the lineage check
 * flags was refused with its plan (boundPlan, verify).
 */
function conditionTags(
  catalog: TagCatalog,
  { fields }: FilteredMetric,
  adhoc: () => string[],
): string[] {
  // Read once, however many fields a caller's input names.
  let every: string[] | undefined;
  return fields.flatMap((field) => {
    const key = fold(field);
    const tags = catalog.fields.get(key);
    // A measure always has an entry here and is never placed.
    if (
      catalog.listed.has(key) &&
      !catalog.fieldsUnfit.has(key) &&
      (tags === undefined || catalog.placed.has(key))
    )
      return tags ?? [];
    return [
      ...(tags ?? []),
      ...modelTags(catalog, key.slice(0, key.indexOf("."))),
      ...(every ??= adhoc()),
    ];
  });
}

/** The tags one semantic dimension carries, as a query that outputs it would read them. */
export type DimensionTags = {
  tags: string[];
  /** Tags whose mask does not fit the dimension: each denies it when masked. */
  unfit: string[];
  /** The first lineage flag on a column it reads: denied for every reader. */
  lineage?: LineageFlag;
  /** The dimension's AML type, what a query's output column of it is masked as. */
  type: QueryColumn["semantic_type"];
};

const SEMANTIC_TYPES: ReadonlySet<string> = new Set([
  "text",
  "number",
  "date",
  "datetime",
  "truefalse",
]);

/** Every tag the catalog carries, on any node, and those the served run declares. */
export async function catalogTags(db: Queryable): Promise<string[]> {
  return [...(await tagCatalog(db, "")).all].sort();
}

/**
 * The tags of each named dimension (`model.field`), read from the same tag
 * catalog a query reads: a listed dimension carries its published tags, as a
 * query's output column of it does (fieldTags), and the tags of the columns
 * its `reads` edges name, the served run's declared tags included, as the
 * proof of a plan that reads them does; with no edge, every tag of its model.
 * One the catalog does not list takes every tag of its model, and a name
 * without a model every tag of the catalog, so a field it cannot name fails
 * closed. A dimension reading a
 * column the served run's lineage step flags is denied for everyone, as a
 * plan reading that column is refused. Null when the catalog carries no tag
 * and flags nothing. It reads in several statements, so a caller gives it
 * one snapshot (readSnapshot), as narrowMasking does. `kept` is a catalog a
 * placement reader (createPlacementReader) validated for this same read.
 */
export async function dimensionTags(
  db: Queryable,
  fields: readonly string[],
  kept?: TagCatalog,
): Promise<Map<string, DimensionTags> | null> {
  const catalog = kept ?? (await tagCatalog(db, ""));
  if (catalog.all.size === 0 && catalog.lineage.size === 0) return null;
  const ids = fields.map((field) => `dimension:${field}`);
  // One after the other: a snapshot is one client, which runs one query at a time.
  const types = await db.query<{ id: string; type: string | null }>(
    "select id, attrs->>'type' as type from catalog_node where kind = 'dimension' and id = any($1::text[])",
    [ids],
  );
  const reads = await db.query<{ child_id: string; parent_id: string }>(
    "select child_id, parent_id from catalog_edge where edge_type = 'reads' and child_id = any($1::text[]) and parent_id like 'dbt_column:%' order by child_id, parent_id",
    [ids],
  );
  const follows =
    catalog.lineage.size > 0 && (await catalogFollowsServedRun(db));
  const result = new Map<string, DimensionTags>();
  for (const field of fields) {
    const key = fold(field);
    const dot = key.indexOf(".");
    const listed = dot > 0 && catalog.listed.has(key);
    const id = `dimension:${field}`;
    const read = reads.rows
      .filter((edge) => edge.child_id === id)
      .map((edge) => splitId(edge.parent_id, "dbt_column").map(fold));
    // A listed dimension carries its published tags and, as a plan reading
    // its columns would, the tags the served run declares on them before the
    // catalog sync copies them (tagCatalog keeps both in catalog.marts). One
    // with no edge may read any column of its model, so it takes them all.
    const placed = new Set<string>();
    const placedUnfit = new Set<string>();
    if (listed && read.length > 0)
      for (const [mart = "", column = ""] of read) {
        for (const tag of catalog.marts.get(mart)?.get(column) ?? [])
          placed.add(tag);
        for (const tag of catalog.unfit.get(mart)?.get(column) ?? [])
          placedUnfit.add(tag);
      }
    else if (listed)
      for (const tag of modelTags(catalog, key.slice(0, dot))) placed.add(tag);
    const tags = listed
      ? [...new Set([...(catalog.fields.get(key) ?? []), ...placed])].sort()
      : dot > 0
        ? modelTags(catalog, key.slice(0, dot))
        : [...catalog.all].sort();
    const unfit = listed
      ? [
          ...new Set([...(catalog.fieldsUnfit.get(key) ?? []), ...placedUnfit]),
        ].sort()
      : [];
    // A field with no edge may read any column of its model: any flag counts.
    const [lineage] =
      listed && read.length > 0
        ? read.flatMap(([mart = "", column = ""]) =>
            (catalog.lineage.get(column) ?? []).filter(
              // The edge says which model it reads, once the catalog follows
              // the served run and that run recorded the column. Until then
              // the name alone counts.
              (flag) =>
                !follows ||
                catalog.recorded?.columns.get(mart)?.has(column) !== true ||
                flagCounts(flag, `${mart}.${column}`),
            ),
          )
        : [...catalog.lineage.values()].flat();
    const declared = types.rows.find((row) => row.id === id)?.type ?? "";
    result.set(field, {
      tags,
      unfit,
      ...(lineage && { lineage }),
      type: SEMANTIC_TYPES.has(declared)
        ? (declared as QueryColumn["semantic_type"])
        : "text",
    });
  }
  return result;
}

/** How one request masks: decided once per tag, proved on every plan. */
export type QueryMasking = {
  /**
   * Refuses a query that names a metric showing the targets of a metric whose
   * own value, as `valueOf` decides it, is withheld from the caller. No column
   * of the plan carries that metric's tags, so no later proof finds them.
   */
  targets(
    aql: string,
    input: QueryTransforms | undefined,
    valueOf: (dataset: string, metric: string) => Promise<MetricReading>,
  ): Promise<void>;
  /**
   * Refuses caller AQL or query input that calls one of anfra's SQL
   * passthrough functions while any tag of the catalog is masked for the
   * caller. Runs before anfra compiles: with no plan yet, every tag of the
   * catalog stands in for the tags of the models the plan would read.
   */
  passthrough(aql: string, input?: unknown): Promise<void>;
  /**
   * Refuses caller AQL or query input that can fail on a stored value while
   * it names a field whose own tag hides its aggregates from the caller: the
   * failure, or none, would tell on which side of a value it is. Runs after
   * the plan and its outputs are proved, and before anfra runs it.
   * `described` says whether `header` decided the outputs already: anfra's
   * compile describes none of a pipeline's, so here each computed one is
   * refused unless the tag allows its aggregates. `fromGit` are measures of the
   * text the core copied from a definition, which may compute.
   */
  raising(
    query: {
      aql: string;
      input: QueryTransforms | undefined;
      fromGit?: readonly string[] | undefined;
    },
    described: boolean,
  ): Promise<void>;
  /**
   * Puts the tags of each masked dimension the query names, and the catalog
   * places on no column, on the columns anfra compiles that dimension to, so
   * every plan of this query is proved as if the sync had recorded them. A
   * tag whose mask does not fit the dimension denies it here. Runs before the
   * query's own compile; `compile` compiles the probe. Where anfra refuses the
   * probe, the query's own compile answers first, with the caller's own error,
   * and a plan it still gives is refused before it runs.
   */
  place(
    query: { aql: string; input: QueryTransforms | undefined },
    compile: (aql: string) => Promise<string>,
  ): Promise<void>;
  /**
   * Decides the tags a compiled plan's columns carry, then proves the plan
   * wherever a tag is masked. Runs on the candidate and the streamed plan.
   */
  verify(sql: string): Promise<void>;
  /**
   * Decides the tags of the answer's fields, places each masked semantic tag
   * on the columns its field reads, proves the streamed plan again with
   * them, and fixes how each output column is masked. Refuses before any row
   * is kept. `query` is the text and input anfra ran, which say whether an
   * output is a filtered metric; without it none is.
   */
  header(
    columns: readonly QueryColumn[],
    fields: readonly string[],
    query?: { aql: string; input: QueryTransforms | undefined },
  ): Promise<void>;
  /** Masks one batch in place of the received one. */
  mask(rows: (string | boolean | null)[][]): (string | boolean | null)[][];
  /** The stored column of an output field, with its masked type and masked_fields. */
  column(
    name: string,
    original: QueryColumn,
  ): { query_column: QueryColumn; masked_fields: MaskedField[] } | undefined;
  /** The tags an output field carries that this caller sees in the clear. */
  unmaskedTags(name: string): string[];
  /**
   * The masked tags an output's value is worked out from: those on the columns
   * whose values reach it in the proved plan, and those of a field the query
   * names that sit on no column. Undefined where the plan shows no column
   * behind the output, so a caller reads it as not known.
   */
  behind(name: string): string[] | undefined;
  /** The decision to keep with a stored answer, for every later read of it. */
  stored(): StoredMasking;
};

/**
 * The masking decision kept with a stored answer: the tags it shows in the
 * clear, the tags it shows masked, and the digest of the tag catalog it was
 * decided on. The owner is the stored answer's principal.
 */
export type StoredMasking = MaskingAudit & { catalog: string };

/** What one request's masking needs from the query service. */
export type MaskingContext = {
  placements?: ReturnType<typeof createPlacementReader>;
  db: Queryable;
  authorizer: Authorizer;
  /**
   * Reads the tags' policies in place of the catalog's own, read in the
   * digest's snapshot; for tests (QueryDeps.tagPolicies).
   */
  policies?: TagPolicies;
  principal: Principal;
  dataset: string;
  /** The HMAC key of sha256 masks; a keyed mask without it is unavailable. */
  key: Buffer | undefined;
  /** Called with the decided tags whenever they change, for audit_event. */
  record: (audit: MaskingAudit) => void;
  /** Thrown when a keyed mask has no key, or Cerbos cannot decide a tag. */
  unavailable: (cause?: unknown) => Error;
  /**
   * The exact `mb_source_<digest>` metric the alert service binds its query
   * to. Only that name, read bare, carries no tag; absent for every caller.
   */
  sourceCheck?: string;
  /**
   * The runs in force the caller read and confirms again after anfra
   * answers (confirmRunsInForce). The masking reads the lineage of exactly
   * these runs instead of reading them a second time; absent, it reads them.
   */
  runsInForce?: RunsInForce;
  /**
   * The read this query belongs to, such as a page read's receipt: its
   * queries share one validated tag catalog (createPlacementReader).
   */
  request?: object;
  /**
   * The read's tag decisions for this principal (readTagDecisions), shared
   * by its queries; absent, the query decides its own.
   */
  decisions?: ReturnType<typeof readTagDecisions>;
};

/**
 * The tags a dataset metric carries now, as published, with those of the metric
 * a target of it is set for. Null where they cannot be told: the catalog does
 * not list the metric, or it has not been synced since the run now served,
 * which may have tagged a column the metric reads. Empty when the catalog
 * carries no tag. It reads in several statements, so a caller gives it one
 * snapshot (readSnapshot).
 */
export async function metricTags(
  db: Queryable,
  dataset: string,
  metric: string,
): Promise<readonly string[] | null> {
  const catalog = await tagCatalog(db, dataset);
  if (catalog.all.size === 0) return [];
  const name = fold(metric);
  if (!catalog.metrics.has(name) || !(await catalogFollowsServedRun(db)))
    return null;
  return [
    ...new Set([
      ...(catalog.fields.get(name) ?? []),
      ...(catalog.own.get(name) ?? []),
      ...(catalog.fieldsUnfit.get(name) ?? []),
      ...(catalog.targets.get(name) ?? []).flatMap((base) => base.tags),
    ]),
  ];
}

/**
 * Reads where the catalog's tags sit, for one request. Null when the catalog
 * carries no tag: the request takes the untagged path unchanged. Tags are
 * decided only as the request touches them, through Cerbos in batches of 50,
 * and the audit record starts as two empty lists, so a request that fails
 * before any plan still records its masking.
 */
export function requestMasking(
  context: MaskingContext,
): Promise<QueryMasking | null> {
  // Reading the tags and every check the answer makes are the request's
  // masking time (http/timing.ts).
  return timed("mask", async () => {
    const masking = await readMasking(context);
    return masking === null
      ? null
      : timeMethods(masking, "mask", [
          "passthrough",
          "place",
          "verify",
          "header",
          "mask",
        ]);
  });
}

/** Tags Cerbos could not decide, as the refusal a caller reads. */
const undecided =
  (unavailable: (cause?: unknown) => Error) =>
  (error: unknown): never => {
    if (!(error instanceof DecideFailed)) throw error;
    throw error.reason instanceof InvalidPolicyTag
      ? invalidPolicyTagRefusal(error.reason)
      : unavailable(error.reason);
  };

async function readMasking(
  context: MaskingContext,
): Promise<QueryMasking | null> {
  const { db, authorizer, policies, principal, dataset, key, record } = context;
  const catalog =
    context.placements && context.runsInForce
      ? await context.placements(dataset, context.runsInForce, context.request)
      : await tagCatalog(db, dataset, context.runsInForce);
  if (catalog.all.size === 0 && catalog.lineage.size === 0) return null;
  const unmasked = new Set<string>();
  const masked = new Map<string, TagPolicy>();
  record({ unmasked: [], masked: [] });
  const decisions =
    context.decisions ?? readTagDecisions(authorizer, principal, policies);
  // This query's own tags: those it touches, however the read shares them.
  const decide = async (tags: Iterable<string>) => {
    const asked = [...new Set(tags)].filter(
      (tag) => !unmasked.has(tag) && !masked.has(tag),
    );
    if (asked.length === 0) return;
    // Cerbos failing never unmasks: the request is refused.
    const decided = await decisions(asked, catalog).catch(
      undecided(context.unavailable),
    );
    for (const [tag, decision] of decided)
      if (decision.unmasked) unmasked.add(tag);
      else masked.set(tag, decision.policy);
    record(maskingAudit({ unmasked, masked: new Set(masked.keys()) }));
  };
  // The columns this query's probes put tags on (QueryMasking.place).
  const probed = new Map<string, Columns>();
  // The refusal of every plan of a query whose probe anfra refused.
  let unprobed: ServiceError | undefined;
  // The masked semantic tags of the last plan that sit on no column it reads.
  let unplaced = new Map<string, string>();
  // The plan's tags, plus each masked semantic tag on the columns it reads.
  const planTags = (
    extra: Map<string, Columns> = new Map(),
    unattributed: ReadonlyMap<string, string> = new Map(),
  ): PlanTags => {
    const byName = new Map(catalog.byName);
    for (const columns of extra.values())
      for (const [column, tags] of columns) add(byName, column, tags);
    return {
      byName,
      // Copies: the proof is kept under a key of these, so a decision added
      // while it runs must not reach the proof without reaching the key.
      masked: new Map(masked),
      unmasked: new Set(unmasked),
      unattributed: new Map([...unplaced, ...unattributed]),
      table: (relation) => {
        const columns = relationColumns(catalog, catalog.marts, relation);
        const placed = extra.get(fold(relation.name));
        if (!placed) return columns;
        // A relation the catalog cannot name still carries tags by name.
        const merged = new Map(columns ?? byName);
        for (const [column, tags] of placed) add(merged, column, tags);
        return merged;
      },
      unfit: (relation, column) =>
        (relation
          ? (relationColumns(catalog, catalog.unfit, relation) ??
            catalog.unfitByName)
          : catalog.unfitByName
        ).get(column) ?? [],
    };
  };
  let checked: readonly MaskedOutput[] | undefined;
  // How many tags were masked when `checked` was proved.
  let checkedWith = 0;
  // Whether `checked` was proved with the tags of fields put on columns too.
  let checkedPlaced = false;
  let lastPlan: string | undefined;
  let lastRelations: string[] = [];
  let lastOutput: PlanOutput | undefined;
  let policiesByField: (TagPolicy | undefined)[] = [];
  let yearKeys: boolean[] = [];
  let types: QueryColumn["semantic_type"][] = [];
  let fieldNames: readonly string[] = [];
  let entries: MaskedField[] = [];
  let clear: string[][] = [];
  let headed = false;
  // What each output of the headed plan reads, and the tags no column shows.
  let valueReads = new Map<string, readonly string[]>();
  let loose: readonly string[] = [];
  // The proof reads the same placements its key is built from (plan-proofs.ts).
  const prove = async (
    sql: string,
    extra: Map<string, Columns> = new Map(),
    unattributed: ReadonlyMap<string, string> = new Map(),
  ) => {
    if (unprobed) throw unprobed;
    checkedWith = masked.size;
    checkedPlaced = extra.size > 0 || unattributed.size > 0;
    const placements = probed.size > 0 ? mergePlacements(extra, probed) : extra;
    checked = await provedPlan(
      catalog,
      sql,
      planTags(placements, unattributed),
      placements,
    );
    return checked;
  };

  return {
    async targets(aql, input, valueOf) {
      if (catalog.targets.size === 0) return;
      const texts = queryTexts({ aql, input });
      const words = fieldWords(catalog);
      for (const [name, bases] of catalog.targets) {
        if (
          !texts.some((text) => text.includes(name) && names(text, name, words))
        )
          continue;
        for (const { dataset: held, metric } of bases) {
          const value = await valueOf(held, metric);
          // Kept with the answer, so a later read of it decides them again.
          if (value.masking)
            await decide([...value.masking.unmasked, ...value.masking.masked]);
          if (value.refusal !== null)
            throw withheldTargets(name, metric, value.refusal);
        }
      }
    },
    async passthrough(aql, input) {
      const call = passthroughCall(aql, input);
      if (!call) return;
      await decide(catalog.all);
      const policy = [...masked.values()].sort((a, b) =>
        a.tag.localeCompare(b.tag),
      )[0];
      if (policy) throw passthroughRefusal(call, policy);
    },
    async raising({ aql, input, fromGit = [] }, described) {
      const hiddenOf = async ({ tags, unfit }: NamedTags) => {
        await decide(tags.keys());
        return [...tags].flatMap(([tag, field]) => {
          const policy = masked.get(tag);
          const denied = policy?.mask === "deny" || unfit.has(tag);
          return policy && (denied || policy.aggregates !== "allowed")
            ? [{ field, policy, denied }]
            : [];
        });
      };
      const hidden = await hiddenOf(namedTags(catalog, { aql, input }));
      // An output is decided before the run only where the compile's
      // description is certain to be the answer's. A pipeline has none, and one
      // of another statement may leave an output out. There a measure whose tag
      // sits on a column it reads may stand beside nothing that can fail either.
      const certain =
        described &&
        describedQuery(
          aql,
          input ? inputAqlTexts(input).map(({ text }) => text) : [],
        ) !== undefined;
      const late = certain
        ? []
        : await hiddenOf(
            namedTags(catalog, { aql, input }, columnTags(catalog)),
          );
      if (hidden.length + late.length === 0) return;
      if (!described && hidden.length > 0) {
        if (lastPlan === undefined) throw notChecked("aql", masked);
        if (!checked || checkedWith !== masked.size) await prove(lastPlan);
        if (!checked) throw notChecked("aql", masked);
        for (const { name, computed, aggregates } of checked)
          for (const { policy, denied } of computed ? hidden : []) {
            const allowed = ALLOWED_AGGREGATES[policy.aggregates];
            if (denied) throw refusal("masked_field_denied", name, policy);
            if (
              aggregates.length === 0 ||
              !aggregates.every((fn) => allowed.has(fn))
            )
              throw refusal("masked_field_use", name, policy);
          }
      }
      // A number stands for each measure from git, as a metric's name would.
      const own = fromGit.reduce(
        (text, part) => text.replaceAll(part, "n: 0"),
        aql,
      );
      const found = raisingExpression(own, input);
      const [first] = [...hidden, ...late];
      if (found && first)
        throw raisingRefusal(found, first.field, first.policy);
    },
    async place(query, compile) {
      if (catalog.unread.size === 0) return;
      const texts = queryTexts(query);
      const words = fieldWords(catalog);
      for (const [key, { field, tags, unfit }] of catalog.unread) {
        const name = key.slice(key.indexOf(".") + 1);
        if (!texts.some((text) => namesDimension(text, name, words))) continue;
        await decide([...tags, ...unfit]);
        const denied = unfit.flatMap((tag) => masked.get(tag) ?? [])[0];
        if (denied) throw unplaceable(field, denied, true);
        const policy = tags.flatMap((tag) => masked.get(tag) ?? [])[0];
        if (!policy) continue;
        const reads = await dimensionReads(field, compile);
        if (reads === undefined) {
          unprobed ??= unplaceable(field, policy);
          continue;
        }
        // No column to put the tags on, so no plan could be checked for them.
        if (reads.length === 0) throw unplaceable(field, policy);
        for (const read of reads) {
          const dot = read.indexOf(".");
          addColumn(probed, read.slice(0, dot), read.slice(dot + 1), tags);
        }
      }
    },
    async verify(sql) {
      // Every column the plan references, read from its parse tree, and
      // every semantic tag of the models it reads, before anfra runs it.
      const names = await planNames(sql);
      // With nothing recorded no reference can be bound: a lock counts by name.
      if (catalog.recorded === null) refuseLineage(catalog, names);
      lastOutput = await boundPlan(catalog, sql);
      const touched: string[] = names.everything ? [...catalog.all] : [];
      for (const name of names.columns)
        touched.push(
          ...(catalog.byName.get(name) ?? []),
          ...(catalog.unfitByName.get(name) ?? []),
        );
      const semantic = semanticTags(catalog, names);
      await decide([...touched, ...semantic.keys()]);
      // A masked semantic tag no column carries may be any aggregate, so no
      // aggregate may be filtered or sorted on.
      unplaced = new Map(
        [...semantic]
          .filter(([tag, { placed }]) => !placed && masked.has(tag))
          .map(([tag, { field }]) => [tag, field]),
      );
      lastPlan = sql;
      lastRelations = readRelations(catalog, names);
      checked = undefined;
      if (masked.size > 0) await prove(sql);
    },
    async header(answered, fields, query) {
      // Described by another statement of the query, or under a name the query
      // declares itself: then the column is the query's own, and carries every
      // tag it may hold.
      const own =
        query &&
        describedQuery(
          query.aql,
          query.input ? inputAqlTexts(query.input).map(({ text }) => text) : [],
        );
      const described = answered.map((column) =>
        query && (own?.has(fold(column.fieldName)) ?? true)
          ? {
              ...column,
              adhoc: true,
              // The model too is another statement's.
              ...(!own && { modelId: undefined }),
              // No dataset metric either, whatever its name.
              isMeasure:
                column.isMeasure || !own || column.modelId === undefined,
            }
          : column,
      );
      const written =
        query === undefined || !own
          ? undefined
          : filteredMetrics(query.aql, query.input);
      // A listed metric limited by its conditions, where anfra says the
      // output is the query's own measure of that name. It is read as the
      // metric's own query describes its output, so it carries the metric's
      // tags, and denies those that do not fit it.
      const filtered = new Map<string, FilteredMetric & { as: QueryColumn }>();
      const columns = described.map((column) => {
        const found = written?.get(column.name);
        if (
          found === undefined ||
          column.modelId !== undefined ||
          !column.adhoc ||
          !column.isMeasure ||
          column.fieldName !== column.name ||
          catalog.metrics.has(fold(column.name)) ||
          !catalog.metrics.has(fold(found.metric))
        )
          return column;
        filtered.set(column.name, { ...found, as: column });
        return { ...column, fieldName: found.metric, adhoc: false };
      });
      const fieldOf = (name: string) =>
        columns.find((column) => column.name === name);
      if (lastPlan === undefined) throw notChecked(fields[0] ?? "aql", masked);
      refuseUnrecordedAnswer(catalog, lastOutput, answered);
      const plan = lastPlan;
      // Where each output's values come from decides an ad hoc field's tags.
      const outputs = checked ?? (await prove(plan));
      const named = namedTags(catalog, query);
      // A metric is an aggregate or reads no column. A breakdown of plain
      // values, such as a date's month, is no metric and takes no metric's tag.
      const computed = (name: string, column: QueryColumn) => {
        const output = outputs.find(
          (each) => fold(each.name) === planName(name),
        );
        return (
          column.isMeasure ||
          !output ||
          output.computed ||
          output.reads.length === 0
        );
      };
      const tagsOf = (name: string, column: QueryColumn) => {
        const carried = (each: QueryColumn) =>
          fieldTags(
            catalog,
            each,
            outputs.find((output) => fold(output.name) === planName(name))
              ?.reads ?? [],
            lastRelations,
            context.sourceCheck,
            each.adhoc && computed(name, each) ? named.tags.keys() : [],
            computed(name, each),
          );
        const found = filtered.get(name);
        if (!found) return carried(column);
        return [
          ...new Set([
            ...carried(column),
            ...conditionTags(catalog, found, () => carried(found.as)),
          ]),
        ].sort();
      };
      await decide(named.tags.keys());
      await decide(
        fields.flatMap((name) => {
          const column = fieldOf(name);
          if (!column) return [];
          return [
            ...tagsOf(name, column),
            ...(catalog.fieldsUnfit.get(fold(semanticField(column))) ?? []),
          ];
        }),
      );
      fieldNames = fields;
      headed = true;
      valueReads = new Map(
        outputs.map((output) => [fold(output.name), output.reads]),
      );
      loose = [...named.tags.keys()];
      // Which tags each field shows in the clear, so a later read of the
      // stored answer can name the field a tag it may no longer see sits on.
      clear = fields.map((name) => {
        const column = fieldOf(name);
        if (!column) return [];
        const reads =
          outputs.find((each) => fold(each.name) === planName(name))?.reads ??
          [];
        return [
          ...new Set([
            ...tagsOf(name, column),
            ...reads.flatMap(
              (read) =>
                catalog.byName.get(read.slice(read.indexOf(".") + 1)) ?? [],
            ),
          ]),
        ]
          .filter((tag) => unmasked.has(tag))
          .sort();
      });
      if (masked.size === 0) return;
      if (!checked || checkedWith !== masked.size || checkedPlaced)
        await prove(plan);
      if (!checked) throw notChecked(fields[0] ?? "aql", masked);
      // A tag a metric took from a column it reads stays on that column: the
      // proof above found it there, inside an aggregate the tag allows, in no
      // other part of the output and as no step's group key. It says nothing of the metric's other
      // columns, which the query may join on or sum.
      const proved = checked;
      const settled = new Map(
        fields.map((name) => {
          const column = fieldOf(name);
          const output = proved.find(
            (each) => fold(each.name) === planName(name),
          );
          if (!column || !output) return [name, new Set<string>()];
          const limits = filtered.get(name);
          const loose = new Set([
            ...output.masked,
            ...named.tags.keys(),
            ...(limits
              ? conditionTags(catalog, limits, () => [...catalog.all])
              : []),
          ]);
          const inherited = inheritedTags(
            catalog,
            column,
            computed(name, column),
          );
          return [
            name,
            new Set(
              output.aggregated.filter(
                (tag) => inherited.has(tag) && !loose.has(tag),
              ),
            ),
          ];
        }),
      );
      const shownTags = (name: string, column: QueryColumn) =>
        tagsOf(name, column).filter((tag) => !settled.get(name)?.has(tag));
      // An output that decided which rows there are is one of the answer's.
      const names = new Set(fields.map(planName));
      if (checked.some((each) => each.kept && !names.has(fold(each.name))))
        throw notChecked(fields[0] ?? "aql", masked);
      // Spec decision 4 holds for semantic tags too: each masked tag of a
      // field goes onto the columns whose values reach its output, and the
      // plan is proved again, so a filter or sort on it is refused. A field
      // that reads no column marks every aggregate instead.
      const extra = new Map<string, Columns>();
      // A field the query names may be what it filters or sorts on, also one
      // of a model the plan does not read.
      const unattributed = new Map(
        [...named.tags].filter(
          ([tag]) => masked.has(tag) && !unplaced.has(tag),
        ),
      );
      for (const name of fields) {
        const column = fieldOf(name);
        const output = checked.find(
          (each) => fold(each.name) === planName(name),
        );
        if (!column || !output) continue;
        const tags = shownTags(name, column).filter((tag) => masked.has(tag));
        if (tags.length === 0) continue;
        // A read of a relation the catalog cannot name lands on every column
        // of that name, through byName.
        const reads = output.reads;
        if (reads.length === 0)
          for (const tag of tags) unattributed.set(tag, semanticField(column));
        for (const read of reads) {
          const dot = read.indexOf(".");
          addColumn(extra, read.slice(0, dot), read.slice(dot + 1), tags);
        }
      }
      if (extra.size > 0 || unattributed.size > 0)
        await prove(plan, extra, unattributed);
      const found = outputMasks(
        {
          masked,
          tagsOf: shownTags,
          unfitOf: (name, column) => [
            ...(catalog.fieldsUnfit.get(fold(semanticField(column))) ?? []),
            ...(column.adhoc && computed(name, column) ? named.unfit : []),
          ],
        },
        checked,
        fields,
        columns,
      );
      if (
        !key &&
        found.policies.some(
          (policy) =>
            policy?.mask === "sha256" || policy?.mask === "sha256_number",
        )
      )
        throw context.unavailable();
      policiesByField = found.policies;
      yearKeys = found.yearKeys;
      entries = found.fields;
      types = fields.map((name) => fieldOf(name)?.semantic_type);
    },
    mask(rows) {
      if (!headed) throw notChecked("aql", masked);
      if (!policiesByField.some(Boolean)) return rows;
      // Masked here, before the batch is kept, stored or paged.
      return rows.map((row) =>
        row.map((cell, index) => {
          const policy = policiesByField[index];
          return policy
            ? maskCell(cell, policy, types[index], key, yearKeys[index])
            : cell;
        }),
      );
    },
    column(name, original) {
      const policy = policiesByField[fieldNames.indexOf(name)];
      if (!policy) return undefined;
      return {
        query_column: maskedQueryColumn(original, policy.mask),
        masked_fields: entries.filter((entry) => entry.field === name),
      };
    },
    unmaskedTags(name) {
      return clear[fieldNames.indexOf(name)] ?? [];
    },
    behind(name) {
      const reads = valueReads.get(planName(name)) ?? [];
      if (reads.length === 0) return undefined;
      const tags = new Set(loose);
      for (const read of reads) {
        const dot = read.indexOf(".");
        const relation = { name: read.slice(0, dot) };
        const column = read.slice(dot + 1);
        for (const [from, byName] of [
          [catalog.marts, catalog.byName],
          [catalog.unfit, catalog.unfitByName],
        ] as const)
          // A relation the catalog cannot name may be any that has the column.
          for (const tag of (
            relationColumns(catalog, from, relation) ?? byName
          ).get(column) ?? [])
            tags.add(tag);
      }
      return [...tags].filter((tag) => masked.has(tag)).sort();
    },
    stored() {
      return {
        ...maskingAudit({ unmasked, masked: new Set(masked.keys()) }),
        catalog: catalog.digest,
      };
    },
  };
}

/** What deciding a withheld metric needs: a request masking's catalog and decision readers. */
export type WithheldContext = Pick<
  MaskingContext,
  | "placements"
  | "db"
  | "authorizer"
  | "policies"
  | "principal"
  | "runsInForce"
  | "request"
  | "decisions"
>;

/**
 * Whether no aggregate of a dataset metric may reach this reader: the metric
 * carries a tag masked for them whose policy denies every aggregate
 * (`aggregates: deny`, or `mask: deny`), so the plan prover would refuse any
 * query that asks for it. The refusal is the prover's `masked_field_use`,
 * named for the metric; null otherwise, `count_only` and `allowed` included.
 * A page read leaves such a metric out before it plans
 * (docs/specs/2026-12-02-page-query-planner.md). It never throws: when the
 * catalog or Cerbos cannot answer, the metric is not withheld, and its query
 * runs and is refused or masked like every other query; `failed` hears why.
 */
export async function withheldMetric(
  context: WithheldContext,
  dataset: string,
  metric: string,
  failed: (error: unknown) => void,
): Promise<ServiceError | null> {
  try {
    const catalog =
      context.placements && context.runsInForce
        ? await context.placements(
            dataset,
            context.runsInForce,
            context.request,
          )
        : await tagCatalog(context.db, dataset, context.runsInForce);
    const name = fold(metric);
    if (!catalog.metrics.has(name)) return null;
    const tags = [
      ...new Set([
        ...(catalog.fields.get(name) ?? []),
        ...(catalog.own.get(name) ?? []),
      ]),
    ].sort();
    // Targets are withheld with the value of the metric they are set for.
    const bases = catalog.targets.get(name) ?? [];
    for (const tag of bases.flatMap((base) => base.tags))
      if (!tags.includes(tag)) tags.push(tag);
    if (tags.length === 0) return null;
    const decisions =
      context.decisions ??
      readTagDecisions(context.authorizer, context.principal, context.policies);
    const decided = await decisions(tags, catalog);
    for (const tag of tags) {
      const decision = decided.get(tag);
      if (
        decision !== undefined &&
        !decision.unmasked &&
        (decision.policy.aggregates === "deny" ||
          decision.policy.mask === "deny")
      ) {
        const base = bases.find((each) => each.tags.includes(tag));
        return base
          ? withheldTargets(
              metric,
              base.metric,
              refusal("masked_field_use", base.metric, decision.policy),
            )
          : refusal("masked_field_use", metric, decision.policy);
      }
    }
    return null;
  } catch (error) {
    failed(error);
    return null;
  }
}

/** What deciding a metric's own value needs, beside a withheld metric's context. */
export type ReadingContext = WithheldContext &
  Pick<MaskingContext, "key" | "unavailable"> & {
    /** The SQL anfra compiles the AQL to; absent where no query service is at hand. */
    compile?: (aql: string) => Promise<string>;
  };

/** Whether a reader may see a metric's own value, and the tags that decided it. */
export type MetricReading = {
  /** What the value answers this reader instead of a number; null when it is shown. */
  refusal: ServiceError | null;
  /** The tags decided, for audit_event; absent when the catalog carries none. */
  masking?: MaskingAudit;
};

/**
 * Whether a dataset metric's own value reaches this reader in the clear, for
 * what stands for that value but is no query: its targets
 * (docs/decisions/budgets.md). The decision is the value's: the proof a query
 * of the metric passes, on the SQL anfra compiles for it, which never runs. A
 * metric's published tags say too little for that: they miss a tagged key the
 * metric only joins on, and a definition the catalog has not synced yet. So a
 * count of a `count_only` column is shown and a sum of it is not. Only a
 * published tag that denies every aggregate refuses without the proof.
 *
 * Nothing proves the answer again, so unlike withheldMetric it throws when the
 * catalog, Cerbos or anfra cannot answer, and without `compile`.
 */
export async function metricReading(
  context: ReadingContext,
  dataset: string,
  metric: string,
): Promise<MetricReading> {
  const catalog =
    context.placements && context.runsInForce
      ? await context.placements(dataset, context.runsInForce, context.request)
      : await tagCatalog(context.db, dataset, context.runsInForce);
  if (catalog.all.size === 0 && catalog.lineage.size === 0)
    return { refusal: null };
  const name = fold(metric);
  const unfit = catalog.fieldsUnfit.get(name) ?? [];
  const tags = [
    ...new Set([
      ...(catalog.fields.get(name) ?? []),
      ...(catalog.own.get(name) ?? []),
      ...unfit,
    ]),
  ].sort();
  const decisions =
    context.decisions ??
    readTagDecisions(context.authorizer, context.principal, context.policies);
  const decided = await decisions(tags, catalog).catch(
    undecided(context.unavailable),
  );
  const masked = tags.flatMap((tag) => {
    const decision = decided.get(tag);
    return decision === undefined || decision.unmasked ? [] : [decision.policy];
  });
  let masking = maskingAudit({
    unmasked: new Set(tags.filter((tag) => decided.get(tag)?.unmasked)),
    masked: new Set(masked.map(({ tag }) => tag)),
  });
  for (const policy of masked) {
    if (policy.aggregates === "deny" || policy.mask === "deny")
      return { refusal: refusal("masked_field_use", metric, policy), masking };
    if (unfit.includes(policy.tag))
      return {
        refusal: refusal("masked_field_denied", metric, policy),
        masking,
      };
  }
  if (context.compile === undefined || !/^[a-z_]\w*$/i.test(metric))
    throw context.unavailable();
  const proof = await readMasking({
    ...context,
    decisions,
    dataset,
    record: (audit) => {
      masking = audit;
    },
  });
  if (proof === null) return { refusal: null, masking };
  const aql = `explore { measures { value: ${metric} } }`;
  const sql = await context.compile(aql);
  const column: QueryColumn = {
    name: "value",
    fieldName: metric,
    label: metric,
    adhoc: false,
    isMeasure: true,
  };
  try {
    await proof.verify(sql);
    await proof.header([column], ["value"], { aql, input: undefined });
  } catch (error) {
    if (!(error instanceof ServiceError) || error.status !== 403) throw error;
    // The proof names its own column, `value`: name the metric instead.
    const policy =
      error.code === "masked_field_use" || error.code === "masked_field_denied"
        ? await maskedPolicy(catalog, decisions, error.value)
        : undefined;
    return {
      refusal:
        policy === undefined
          ? error
          : refusal(
              error.code as "masked_field_use" | "masked_field_denied",
              metric,
              policy,
            ),
      masking,
    };
  }
  const shown = proof.column("value", column)?.masked_fields[0];
  if (shown !== undefined) {
    const policy = await maskedPolicy(catalog, decisions, shown.tag);
    if (policy === undefined) throw context.unavailable();
    return { refusal: refusal("masked_field_use", metric, policy), masking };
  }
  return { refusal: null, masking };
}

/** The policy of a tag the reader's decisions mask. */
async function maskedPolicy(
  catalog: TagCatalog,
  decisions: ReturnType<typeof readTagDecisions>,
  tag: unknown,
): Promise<TagPolicy | undefined> {
  if (typeof tag !== "string" || !catalog.all.has(tag)) return undefined;
  const decision = (await decisions([tag], catalog)).get(tag);
  return decision === undefined || decision.unmasked
    ? undefined
    : decision.policy;
}

/** What a read of a stored answer or a rendered export needs to decide its tags again. */
export type StoredReadContext = {
  /**
   * The tag catalog is read in one repeatable-read snapshot from this pool,
   * and the connection is given back before Cerbos decides.
   */
  db: ReadPool;
  authorizer: Authorizer;
  principal: Principal;
  /** The decision kept with the answer; null when its catalog carried no tag. */
  stored: StoredMasking | null;
  /**
   * False when an answer the decision covers is gone: every tag of the
   * catalog then counts as shown in the clear. Defaults to true.
   */
  intact?: boolean;
  /** The answer's columns, with the tags each showed in the clear. */
  columns: readonly { name: string; unmasked_tags?: string[] }[];
  /**
   * The refusal's field when no column names the tag, and its suggestion:
   * `result_id` and "Run the query again" for a stored answer, `id` and
   * "Export the page again" for a rendered export.
   */
  refusal: { field: string; suggestion: string; columns: boolean };
  /** Thrown when Cerbos cannot decide a tag. */
  unavailable: (cause?: unknown) => Error;
};

/** How a stored answer's read refuses: the column naming the tag, or `result_id`. */
export const STORED_RESULT_REFUSAL = {
  field: "result_id",
  suggestion:
    "Run the query again: the new answer is masked for your current access.",
  columns: true,
} as const;

/** How a rendered export's release refuses: always on its `id`. */
export const PAGE_EXPORT_REFUSAL = {
  field: "id",
  suggestion:
    "Export the page again: the new file is masked for your current access.",
  columns: false,
} as const;

/**
 * Decides a stored answer's tags again for the reader, through the same
 * batched Cerbos decision a query makes. The answer is never masked again:
 * what was stored masked stays masked for everyone, and a tag it shows in the
 * clear that is masked for the reader now refuses the read. When the tag
 * catalog's placement or policies changed since the answer was stored, or an
 * answer it covers is gone, every tag of the catalog counts as shown in the
 * clear: the answer may hold a column tagged since. The catalog's tags span
 * every dataset, so they hold the union of the datasets the answers read.
 * Returns the audit record of the read, or null when neither the stored
 * answer nor the catalog carries a tag. A refusal carries the record.
 */
export async function recheckStoredMasking(
  context: StoredReadContext,
): Promise<MaskingAudit | null> {
  const { db, authorizer, principal, stored, columns, refusal } = context;
  // One snapshot: separate statements could take the catalog's nodes before
  // a sync and the served run's tags after it, and see neither tag.
  const catalog = await readSnapshot(db, (snapshot) =>
    tagCatalog(snapshot, ""),
  );
  // A column flagged since the answer was stored may be in it: the answer was
  // checked against another catalog, so the read is refused for everyone.
  const [flag] = [...catalog.lineage.values()].flat();
  if (
    flag !== undefined &&
    (context.intact === false || stored?.catalog !== catalog.digest)
  )
    throw lineageUntaggedRefusal(flag, refusal.field);
  const shown = new Set(stored?.unmasked ?? []);
  if (
    catalog.all.size > 0 &&
    (context.intact === false || stored?.catalog !== catalog.digest)
  )
    for (const tag of catalog.all) shown.add(tag);
  if (shown.size === 0 && !stored?.masked.length && catalog.all.size === 0)
    return null;
  const decision = await decideTags(authorizer, principal, [...shown]).catch(
    (error: unknown) => {
      throw error instanceof InvalidPolicyTag
        ? invalidPolicyTagRefusal(error)
        : context.unavailable(error);
    },
  );
  const audit = maskingAudit({
    unmasked: decision.unmasked,
    masked: new Set([...(stored?.masked ?? []), ...decision.masked]),
  });
  const [tag] = [...decision.masked].sort();
  if (tag === undefined) return audit;
  const field =
    (refusal.columns
      ? columns.find((column) => column.unmasked_tags?.includes(tag))?.name
      : undefined) ?? refusal.field;
  throw new StoredMaskingChanged(audit, field, tag, refusal.suggestion);
}

/**
 * The refusal for a catalog that names a policy tag no project can declare.
 * Retrying cannot help: the published catalog itself is wrong, so the answer
 * names the tag and points at the check that refuses it.
 */
export const invalidPolicyTagRefusal = (error: InvalidPolicyTag) =>
  new ServiceError(
    503,
    "unavailable",
    `The catalog names the policy tag ${JSON.stringify(error.tag.slice(0, 80))}, which no project can declare, so its fields cannot be decided.`,
    undefined,
    {
      field: "policy_tags",
      value: error.tag.slice(0, 80),
      rule: "A policy tag is a lowercase name of at most 63 characters, declared in access/policy_tags.yml.",
      suggestion:
        "Run mb check in the project, fix the tag it names, and publish the catalog again.",
      cause: error,
    },
  );

/** A stored answer shows a tag in the clear that is masked for its reader now. */
export class StoredMaskingChanged extends ServiceError {
  constructor(
    readonly audit: MaskingAudit,
    field: string,
    tag: string,
    suggestion: string,
  ) {
    super(
      403,
      "stored_result_masking_changed",
      `This stored answer shows ${field} unmasked under the policy tag ${tag}, which is masked for you now.`,
      undefined,
      {
        field,
        value: tag,
        rule: "A stored answer is read only while every policy tag it shows unmasked may still be unmasked by its reader. Stored values are never masked again on read.",
        suggestion,
      },
    );
  }
}

// Fix 3g: the first wall against AQL's raw-SQL escape. The plan checker is
// the second, and accepts only functions anfra emits for typed AQL.
const passthroughRefusal = (call: PassthroughCall, policy: TagPolicy) =>
  new ServiceError(
    403,
    "masked_field_passthrough",
    `${call.field} calls ${call.name}, one of anfra's SQL passthrough functions, while the policy tag ${policy.tag} is masked for you.`,
    undefined,
    {
      field: call.field,
      value: call.name,
      rule: `While a tag is masked for you, caller AQL and query input may not call sql_*, agg_* or ai_* functions: they paste native SQL that can read a masked column no field names. ${policy.tag}: ${policy.description ?? "no description is published"}.`,
      suggestion:
        "use AQL functions instead; anfra's SQL passthrough functions are refused while a column this query reads is masked for you",
    },
  );

const raisingRefusal = (
  found: RowScopedExpression,
  field: string,
  policy: TagPolicy,
) =>
  new ServiceError(
    403,
    "masked_field_use",
    `${found.field} uses ${found.construct}, which can fail on a stored value, in a query that names ${field}, which carries the policy tag ${policy.tag} and is masked for you.`,
    undefined,
    {
      field,
      value: policy.tag,
      rule: `${policy.tag}: ${policy.description ?? "no description is published"}. Its aggregates are ${policy.aggregates}, so a query that names ${field} may hold only field and metric references, comparisons, numbers under 10^15 with at most six decimal places, and functions that cannot fail on a stored value: a failure would tell the value.`,
      suggestion: `Leave ${field} out of the query, or ${found.construct}. A computation belongs in a definition in git.`,
    },
  );

const notChecked = (field: string, masked: ReadonlyMap<string, TagPolicy>) =>
  new ServiceError(
    403,
    "masked_field_use",
    "The semantic query could not prove where every masked field is used.",
    undefined,
    {
      field,
      rule: "Every output column must match a column of the checked plan.",
      suggestion: plainColumnsSuggestion(masked.values()),
    },
  );

/** The tags of every placement given, by mart and column. */
const mergePlacements = (
  ...placements: ReadonlyMap<string, Columns>[]
): Map<string, Columns> => {
  const merged = new Map<string, Columns>();
  for (const each of placements)
    for (const [mart, columns] of each)
      for (const [column, tags] of columns)
        addColumn(merged, mart, column, tags);
  return merged;
};

/** With no tags at all, a plan's proof only says what each output reads. */
const NO_TAGS: PlanTags = {
  table: () => new Map(),
  byName: new Map(),
  masked: new Map(),
};

/**
 * The columns whose values reach a dimension, from its own compiled plan:
 * none where the plan shows none or cannot be read, and undefined where anfra
 * refuses to compile it.
 */
async function dimensionReads(
  field: string,
  compile: (aql: string) => Promise<string>,
): Promise<readonly string[] | undefined> {
  if (!/^\w+\.\w+$/u.test(field)) return [];
  try {
    const sql = await compile(`explore { dimensions { value: ${field} } }`);
    const outputs = await verifyMaskedPlan(sql, NO_TAGS);
    return outputs.flatMap((output) => output.reads);
  } catch (error) {
    if (error instanceof ServiceError && error.status === 403) return [];
    if (
      error instanceof AnfraError &&
      (error.reason !== undefined ||
        error.status === 400 ||
        error.status === 422)
    )
      return undefined;
    throw error;
  }
}

/** Refuses a query that names a masked dimension in any use at all. */
const unplaceable = (field: string, policy: TagPolicy, unfit = false) =>
  new ServiceError(
    403,
    unfit ? "masked_field_denied" : "masked_field_filter",
    `${field} carries the policy tag ${policy.tag}, which is masked for you, and ${unfit ? "its mask does not fit the field" : "the api cannot tell which columns it reads"}.`,
    undefined,
    {
      field,
      value: policy.tag,
      rule: `${policy.tag}: ${policy.description ?? "no description is published"}. A query names a masked field only where its mask can be checked.`,
      suggestion: `Leave ${field} out of the query, and any other field or value written ${field.slice(field.indexOf(".") + 1)}: the api cannot tell them apart.`,
    },
  );

/** How each output field of an answer is masked, in the order of its fields. */
export type OutputMasks = {
  policies: (TagPolicy | undefined)[];
  yearKeys: boolean[];
  fields: MaskedField[];
};

/**
 * Combines the checked plan with each output column's semantic field: a plain
 * value carrying a masked tag is masked with the strictest of its masks; an
 * aggregated value whose field carries a masked tag must have come from an
 * aggregate that tag allows, or the answer is refused before any row is kept.
 * A field whose mask does not fit its type is denied. Each output column must
 * match exactly one column of the plan by name.
 */
function outputMasks(
  masking: {
    masked: ReadonlyMap<string, TagPolicy>;
    tagsOf: (name: string, column: QueryColumn) => string[];
    unfitOf: (name: string, column: QueryColumn) => string[];
  },
  plan: readonly MaskedOutput[],
  fields: readonly string[],
  columns: readonly QueryColumn[],
): OutputMasks {
  const policies: (TagPolicy | undefined)[] = [];
  const yearKeys: boolean[] = [];
  const masked: MaskedField[] = [];
  const names = plan.map((each) => fold(each.name));
  if (
    new Set(names).size !== names.length ||
    new Set(fields.map(planName)).size !== fields.length
  )
    throw notChecked("aql", masking.masked);
  for (const name of fields) {
    const column = columns.find((each) => each.name === name);
    const output = plan.find((each) => fold(each.name) === planName(name));
    if (!column || !output) throw notChecked(name, masking.masked);
    const source = semanticField(column);
    const unfit = masking.unfitOf(name, column);
    const semantic = masking
      .tagsOf(name, column)
      .filter((tag) => masking.masked.has(tag));
    const tags = [...new Set([...output.masked, ...semantic])].sort();
    const carried = tags.map((tag) => masking.masked.get(tag));
    for (const policy of carried)
      if (policy?.mask === "deny" || (policy && unfit.includes(policy.tag)))
        throw refusal("masked_field_denied", name, policy);
    yearKeys.push(output.yearKey);
    if (output.masked.length === 0 && output.aggregates.length > 0) {
      for (const policy of carried)
        if (
          policy &&
          !output.aggregates.every((fn) =>
            ALLOWED_AGGREGATES[policy.aggregates].has(fn),
          )
        )
          throw refusal("masked_field_use", name, policy);
      policies.push(undefined);
      continue;
    }
    const applied = carried.filter((policy) => policy !== undefined);
    if (applied.length === 0) {
      policies.push(undefined);
      continue;
    }
    const chosen = strictest(applied);
    policies.push(chosen);
    for (const policy of applied)
      masked.push({
        field: name,
        tag: policy.tag,
        mask: chosen.mask,
        ...(!column.adhoc && { semantic_field: source }),
      });
  }
  return { policies, yearKeys, fields: masked };
}

/** The refusal of a metric that shows the targets of one whose value was `refused`. */
const withheldTargets = (name: string, metric: string, refused: ServiceError) =>
  new ServiceError(
    403,
    refused.code,
    `${name} shows the targets of ${metric}, and the value of ${metric} is withheld from you.`,
    undefined,
    {
      field: name,
      ...(refused.value !== null && { value: refused.value }),
      ...(refused.rule !== null && { rule: refused.rule }),
      suggestion: `Leave ${name} out of the query.`,
    },
  );

function refusal(
  code: "masked_field_denied" | "masked_field_use",
  field: string,
  policy: TagPolicy,
) {
  const allowed = [...ALLOWED_AGGREGATES[policy.aggregates]];
  return new ServiceError(
    403,
    code,
    `${field} carries the policy tag ${policy.tag}, which is masked for you, and this query uses it where its mask does not hold.`,
    undefined,
    {
      field,
      value: policy.tag,
      rule: `${policy.tag}: ${policy.description ?? "no description is published"}. Its mask is ${policy.mask} and its aggregates ${policy.aggregates}.`,
      suggestion:
        code === "masked_field_denied" || allowed.length === 0
          ? `Leave ${field} out of the query.`
          : `Aggregate it with ${allowed.join(", ")}.`,
    },
  );
}
