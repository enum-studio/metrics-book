import { metricLinkWords } from "@metrics-book/charts";
import type { TableSchema } from "@metrics-book/charts/page-queries";
import { modelProjectPath, modelSourceUrl } from "../access/project-source.js";
import { randomUUID } from "node:crypto";
import type { Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import { type AuditLog, AuditUnavailable } from "../audit/audit-log.js";
import { InvalidPolicyTag, type MaskingAudit } from "../access/policy-tags.js";
import {
  type PolicyTagNote,
  type Anchor,
  anchor,
  type DataFreshness,
  type DatasetAnswer,
  type Freshness,
  datasetAnswer,
  DIRECTIONS,
  LEVELS,
  type LineageAnswer,
  lineageAnswer,
  type LineageInput,
  type MetricAnswer,
  metricAnswer,
  metricNodeAttrs,
  type MetricValues,
  type DrawnMetrics,
  type NameDescription,
  type PageDescriptions,
  type PageMetricDescriptor,
  type ModelField,
  isOneDatasetsDimension,
  modelPair,
  nodeAttrs,
  shortName,
  type RelationshipAnswer,
  relationshipAnswer,
  type NodeAttrs,
  summaryOf,
  type TermAnswer,
  termAnswer,
  uncataloguedJoins,
} from "./catalog-shapes.js";
import type { PageNames } from "./page-metric-names.js";
import { readableDescriptions } from "./value-names.js";
import { appsReading, openApps, servedApps } from "./apps.js";
import { invalidName } from "./audit-name.js";
import {
  type CatalogTreeWithDates,
  catalogTreeAnswer,
  TREE_LIMIT,
  TREE_STATEMENT,
  type TreeRow,
  type TreeModelRow,
  MODEL_PAGE_SIZE,
  TREE_MODELS_STATEMENT,
  treeAttrs,
  treeValueDates,
} from "./catalog-tree.js";
import {
  addLoadHistory,
  addDeliveryHistory,
  groupSources,
  SOURCE_LIMIT,
  NEVER_LOADED_STATEMENT,
  SOURCES_STATEMENT,
  type ReverseEtlCatalog,
  type SourceCatalog,
  type SourceRow,
} from "./pipeline-catalog.js";
import { canStartRun } from "./ops-chain.js";
import { addSourceActivity, describeSchedules } from "./source-activity.js";
import { resolvePeriod, type SourcesPeriodQuery } from "./source-period.js";
import { catalogSync, type Queryable, servedRun } from "./freshness.js";
import {
  hasDataFreshness,
  readDataFreshness,
  recordedRun,
} from "./catalog-data-freshness.js";
import {
  INPUT_BEHIND_HOURS,
  mergePageFreshness,
  type PageDataFreshness,
} from "./page-freshness.js";
import {
  LINEAGE_STATEMENTS,
  collapse,
  expandedWalk,
  lineageSummary,
  type NodeRow,
  walk,
} from "./lineage.js";
import {
  type DatasetCatalog,
  notFound,
  ServiceError,
  unavailable,
} from "./query.js";
import {
  visibleCatalog,
  visibleDatasets,
  type CatalogVisibility,
} from "./visibility.js";
import type { ReportVisibility } from "./reports.js";
import { rowFacts, type RowFacts } from "./metric-rows-plan.js";
import type { ShowDataset } from "../semantic/types.js";
import { cutToSummary } from "./metric-links.js";
import {
  definitionTexts,
  distinctionOf,
  metricText,
  aliasLookup,
  shortTextFor,
} from "./metric-text.js";
import {
  MODEL_BUILDS_STATEMENT,
  MODELS_STATEMENT,
  SHOWN_COLUMNS_STATEMENT,
} from "./catalog-models-sql.js";
import {
  type ModelFilter,
  type FolderReadme,
  type ModelFolderAnswer,
  type ModelListAnswer,
  type ModelPagesAnswer,
  modelMetrics,
  metricsByModel,
  type ModelBuildRow,
  type ModelNodeRow,
  modelFolder,
  modelList,
  placeModels,
} from "./catalog-models.js";
import { mayReadModelData } from "./model-preview-access.js";
import { flagNames } from "./catalog-names.js";
import { lineageFlags } from "./lineage-untagged.js";
import { anyMasked, policyTagNotes, policyTagState } from "./policy-tags.js";
import { GROUPABLE_MASKS } from "./masking.js";
import { publishedRowPolicies } from "./row-scope.js";
import {
  invalidPolicyTagRefusal,
  TAG_POLICIES_STATEMENT,
} from "./query-masking.js";
import { catalogGraph, snapshotReader } from "./catalog-graph.js";
import type { PageCatalog } from "../access/page-catalog.js";
import {
  areaOfMetric,
  budgetOwnerOf,
  pagesNaming,
  sourceOwnerFor,
  technicalOwnerFor,
  treeEdgesOf,
  trustOf,
  type TreeEdge,
} from "./metric-facts.js";
import type { ModelTestsAnswer } from "./model-tests.js";
import { slots } from "./slots.js";
import {
  getLabel,
  type LabelDeps,
  listLabels,
  type LabelAnswer,
  type LabelsAnswer,
  validLabel,
} from "./labels.js";
import {
  getPolicyTag,
  KEPT_POLICY_TAG_STATEMENTS,
  listPolicyTags,
  type PolicyTagAnswer,
  type PolicyTagsAnswer,
  rolesThatUnmask,
  rolesToAsk,
  validPolicyTag,
} from "./policy-tag-catalog.js";

export const DEFAULT_DEPTH = 3;
export const MAX_DEPTH = 10;
/** Most items of one list in an answer; the answer says when it cut one. */
const LIST_LIMIT = 200;
/** Most fields one answer lists across all its models. */
const FIELD_LIMIT = 2000;
/** Most related terms, reports or metrics of one kind on a metric or term. */
const RELATED_LIMIT = 50;
/** Most candidates an ambiguous_name refusal lists. */
const CANDIDATES = 10;

/** find's test that a node's id is the name itself, which ranks it first. */
const exactFirst = (id: string, name: string) =>
  `(${id} = ${name} or ${id} = $4 || ':' || ${name} or ($4 = 'term' and ${id} = 'dimension:' || ${name}))`;

/** find's statement for the name in `name`: a parameter or a column. */
const findOne = (name: string) =>
  `select id, kind, layer, name, label, description, attrs, dataset, template
      from catalog_node
     where ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[]))
       and (kind = $4 or ($4 = 'term' and kind = 'dimension' and attrs @> '{"term": true}'::jsonb))
       and (${exactFirst("id", name)}
            or lower(name) = lower(${name})
            or exists (
              select 1 from jsonb_array_elements_text(
                coalesce($5::jsonb -> id, case when jsonb_typeof(attrs->'aliases') = 'array' then attrs->'aliases' else '[]'::jsonb end)
              ) as alias where lower(alias) = lower(${name})))
     order by ${exactFirst("id", name)} desc, id
     limit 12`;

/** Every statement that reads catalog_node holds VISIBLE (catalog_security_test.ts checks it). */
export const CATALOG_STATEMENTS = {
  // $1 allowed datasets, $3 the name, $4 'metric' or 'term'. An exact id wins
  // over a name or alias, which may match several visible nodes.
  find: findOne("$3"),
  // find for each of $3's names in one statement, each row with the name it
  // answers (`asked`), in find's own order within each name.
  findMany: `select q.asked, n.*
      from unnest($3::text[]) with ordinality as q(asked, pos)
      cross join lateral (${findOne("q.asked")}) n
     order by q.pos, ${exactFirst("n.id", "q.asked")} desc, n.id`,
  byId: `select id, kind, layer, name, label, description, attrs, dataset, template
      from catalog_node
     where ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[]))
       and id = $3`,
  pageMetrics: `select id, label, attrs, dataset, datasets
      from catalog_node
     where ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[]))
       and kind = 'metric' and id = any($3::text[])`,
  // $3 the metric ids a drawing names. The same visibility as pageMetrics, and
  // the metric's description for its first sentence.
  drawnMetrics: `select id, label, description, attrs, dataset, datasets
      from catalog_node
     where ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[]))
       and kind = 'metric' and id = any($3::text[])
     order by id`,
  pageDescriptions: `select id, kind, label, description, attrs
      from catalog_node
     where ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[]))
       and kind in ('metric', 'dimension') and id = any($3::text[])`,
  // $3 a node, $4 true for its children, $5 edge types, $6 kinds, $7 limit.
  neighbours: `select n.id, n.kind, n.layer, n.name, n.label, n.description, n.attrs, n.dataset, n.template
      from catalog_edge e
      join catalog_node n on n.id = case when $4::boolean then e.child_id else e.parent_id end
     where (case when $4::boolean then e.parent_id else e.child_id end) = $3
       and e.edge_type = any($5::text[]) and kind = any($6::text[])
       and ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[]))
     order by n.id
     limit $7`,
  // neighbours of one node $3 for several lanes in one statement: lane i reads
  // children when $4[i], over edge type $5[i] and kind $6[i], at most $7[i]
  // nodes, as neighbours does. Each row names its lane, from 1.
  neighbourLanes: `select l.lane, n.*
      from unnest($4::boolean[], $5::text[], $6::text[], $7::int[]) with ordinality
           as l(children, edge_type, node_kind, most, lane)
      cross join lateral (
        select n.id, n.kind, n.layer, n.name, n.label, n.description, n.attrs, n.dataset, n.template
          from catalog_edge e
          join catalog_node n on n.id = case when l.children then e.child_id else e.parent_id end
         where (case when l.children then e.parent_id else e.child_id end) = $3
           and e.edge_type = l.edge_type and kind = l.node_kind
           and ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
           and not (kind = 'report' and id <> all($2::text[]))
         order by n.id
         limit l.most) n
     order by l.lane, n.id`,
  // $3 a dataset, $4 a kind, $5 limit. A metric belongs to one dataset; a model
  // or dimension is listed in every dataset that reads it.
  ofDataset: `select id, kind, layer, name, label, description, attrs, dataset, template
      from catalog_node
     where ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[]))
       and kind = $4
       and (case when kind = 'metric' then dataset = $3 else $3 = any(datasets) end)
       and not (attrs @> '{"hidden": true}'::jsonb)
     order by id
     limit $5`,
  // $3 dimension ids: those the caller sees that AML hides neither by themselves
  // nor by their model. A Values block offers these as breakdowns, and no others.
  offeredFields: `select n.id
      from catalog_node n
     where ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[]))
       and n.id = any($3::text[]) and kind = 'dimension'
       and not (attrs @> '{"hidden": true}'::jsonb)
       and not exists (select 1 from catalog_edge e
                         join catalog_node m on m.id = e.parent_id
                        where e.child_id = n.id and e.edge_type = 'contains'
                          and m.kind = 'model' and m.attrs @> '{"hidden": true}'::jsonb)`,
  // $3 a dataset, $4 limit, $5 dimension ids: those of the dataset the caller
  // sees that AML hides neither by themselves nor by their model, as
  // offeredFields. The ids come from offeredValues, which already drops hidden
  // ones; the check stays here so this statement is safe on its own.
  splitBy: `select n.id, n.kind, n.label, n.description, n.attrs
      from catalog_node n
     where ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[]))
       and kind = 'dimension' and $3 = any(datasets) and n.id = any($5::text[])
       and not (attrs @> '{"hidden": true}'::jsonb)
       and not exists (select 1 from catalog_edge e
                         join catalog_node m on m.id = e.parent_id
                        where e.child_id = n.id and e.edge_type = 'contains'
                          and m.kind = 'model' and m.attrs @> '{"hidden": true}'::jsonb)
     order by n.id
     limit $4`,
  // $3 model ids: the marts they read.
  marts: `select distinct n.id, n.name
      from catalog_edge e join catalog_node n on n.id = e.parent_id
     where e.child_id = any($3::text[]) and e.edge_type = 'reads'
       and kind = 'dbt_model' and layer = 'mart'
       and ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[]))
     order by n.id`,
  // $3 model ids, $4 limit: the visible fields each holds, by its contains
  // edge, hidden in AML or not: a relationship may join a hidden field.
  fields: `select e.parent_id as model_id, n.id, n.kind, n.layer, n.name, n.label, n.description, n.attrs, n.dataset, n.template
      from catalog_edge e
      join catalog_node n on n.id = e.child_id
     where e.parent_id = any($3::text[]) and e.edge_type = 'contains' and kind = 'dimension'
       and ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[]))
     order by e.parent_id, n.id
     limit $4`,
  // $3 a dataset, $4 limit. A relationship is read whole or not at all: it
  // has exactly two joins edges, and each goes to a field the caller sees, in
  // a model of this dataset that the caller sees and AML does not hide. The
  // limit applies after that, so what is left out never counts toward it.
  relationships: `select n.id, n.kind, n.layer, n.name, n.label, n.description, n.attrs, n.dataset, n.template,
           (select coalesce(array_agg(e.parent_id), '{}') from catalog_edge e
             where e.child_id = n.id and e.edge_type = 'joins') as ends
      from catalog_node n
     where kind = 'relationship' and dataset = $3
       and ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[]))
       and 2 = (select count(*) from catalog_edge e
                 where e.child_id = n.id and e.edge_type = 'joins')
       and 2 = (select count(*) from catalog_edge e
                  join catalog_node on catalog_node.id = e.parent_id
                 where e.child_id = n.id and e.edge_type = 'joins'
                   and ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[]))
                   and exists (select 1 from catalog_edge c
                                 join catalog_node m on m.id = c.parent_id
                                where c.child_id = e.parent_id and c.edge_type = 'contains'
                                  and kind = 'model' and $3 = any(datasets)
                                  and not (attrs @> '{"hidden": true}'::jsonb)
                                  and ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[]))))
     order by n.id
     limit $4`,
};

/** $1 dataset. Every join in force, shown to the reader or not. */
const ACTIVE_JOINS_STATEMENT = `select id, jsonb_build_array(attrs->'from'->>'model', attrs->'to'->>'model') as pair
     from catalog_node where kind = 'relationship' and dataset = $1 and attrs->>'active' <> 'false'
    order by id`;
/** $1 dataset. The name of every metric, hidden or not. */
const METRIC_NAMES_STATEMENT = `select name from catalog_node where kind = 'metric' and dataset = $1 order by id`;

/**
 * The statements a snapshot answers from the kept catalog graph's rows: each
 * reads only catalog_node and catalog_edge, whose writes the catalog change
 * record follows, so its rows depend on the catalog and its parameters alone
 * (catalog-graph_security_test.ts checks the list).
 */
export const KEPT_STATEMENTS: ReadonlySet<string> = new Set([
  ...Object.values(CATALOG_STATEMENTS),
  TREE_STATEMENT,
  TREE_MODELS_STATEMENT,
  TAG_POLICIES_STATEMENT,
  MODELS_STATEMENT,
  ACTIVE_JOINS_STATEMENT,
  METRIC_NAMES_STATEMENT,
  SHOWN_COLUMNS_STATEMENT,
  ...KEPT_POLICY_TAG_STATEMENTS,
]);

/** Resolve a batch of inferred page labels in the page reader's catalog scope. */
export async function pageFigureNames(
  db: Queryable,
  datasets: string[],
  names: readonly string[],
): Promise<Map<string, string>> {
  const allowed: CatalogVisibility = [datasets, []];
  const reader = snapshotReader(db, KEPT_STATEMENTS);
  const { rows } = await reader.query<{ id: string; attrs: unknown }>(
    CATALOG_STATEMENTS.pageMetrics,
    [...allowed, names.map((name) => `metric:${name}`)],
  );
  const text = await metricText(reader, allowed);
  const labels = new Map<string, string>();
  for (const row of rows) {
    // AML's `hidden` keeps a metric out of the catalog's lists and search, not
    // off a page that draws it: a hidden metric's figure gets its short name
    // as a listed one's does, under this same visibility. A metric the reader
    // may not see has no row here, or a short name its words do not allow.
    const label = shortName(
      nodeAttrs.parse(row.attrs),
      row.id,
      text,
    ).short_name;
    if (label !== undefined) labels.set(row.id.slice("metric:".length), label);
  }
  return labels;
}

/** What the service reads through: a pg.Pool, or a test's one session. */
export interface ReadPool {
  connect(): Promise<Queryable & { release(error?: Error): void }>;
}

/**
 * Catalog snapshots holding a connection at once. The pool main hands the
 * catalog has pg's default 10 connections; six for snapshots leave four for the
 * statements a request runs beside them, so several goals reads at once queue
 * here instead of waiting out the pool's two-second connection timeout.
 */
export const SNAPSHOT_LIMIT = 6;
/** A snapshot waits this long for its turn, as long as a statement may run. */
export const SNAPSHOT_WAIT_MS = 5_000;

export type CatalogDeps = {
  /** The deadlined pool: a request waits on it, and a stalled database fails it with 503. */
  pool: ReadPool;
  authorizer: Authorizer;
  catalog: DatasetCatalog;
  audit: AuditLog;
  reports?: ReportVisibility;
  projectSource?: { repository: string; gitSha: string };
  allowAnonymousModelPaths?: boolean;
  reverseEtl?: ReverseEtlCatalog & { definitionDigest?: string };
  /** The pages, actions, record types and alert rules a label read counts, each decided by the rule that shows it. */
  pages?: PageCatalog;
  /** The deployed commit, which an alert rule's source is checked against. */
  commit: string;
  /**
   * A dataset as anfra shows it, kept while one catalog sync is in force: what
   * tells a page which of its numbers a row's menu may lead on from
   * (`rowFacts`). Without it no metric says so.
   */
  definitionOf?: (
    dataset: string,
    signal: AbortSignal,
  ) => Promise<ShowDataset | undefined>;
  /**
   * The roles people and service accounts hold now, which a policy tag's page
   * asks Cerbos about. Without it only the roles the shipped policy reads are.
   */
  heldRoles?: () => Promise<readonly string[]>;
  /** How many catalog snapshots hold a connection at once (SNAPSHOT_LIMIT). */
  snapshotLimit?: number;
  /** How long a snapshot waits for its turn before answering 503 (SNAPSHOT_WAIT_MS). */
  snapshotWaitMs?: number;
  /** The model tests service, for the trust a metric's page shows. */
  modelTests?: (
    principal: Principal,
    name: string,
    history: number,
    requestId?: string,
  ) => Promise<ModelTestsAnswer>;
};

/** A metric, `dataset.metric`, and every other its facts were read from, named so too. */
const readFrom = (name: string, { metrics }: RowFacts) => [
  name,
  ...metrics.map((each) => `${name.slice(0, name.indexOf("."))}.${each}`),
];

/** A page waits this long for definitions nobody has read yet; its row menus offer less without them. */
const ROW_FACTS_MS = 500;

/** A metric-tree term as one caller may see it: a hidden term carries nothing but that fact. */
export type MetricEdgeTerm =
  | {
      visible: true;
      dataset: string;
      metric: string;
      label: string | null;
      short_name?: string;
      /** The dataset date its values read on, else null. */
      date: string | null;
      sign: 1 | -1;
    }
  | { visible: false };
/** One visible metric and every metric-tree edge it is the parent of. */
export type MetricEdges = {
  dataset: string;
  metric: string;
  label: string | null;
  short_name?: string;
  date: string | null;
  edges: {
    operator: "sum" | "product" | "ratio" | "influences";
    children: MetricEdgeTerm[];
  }[];
};

/** A dimension's definition that is one column of its model's own table. */
const PLAIN_COLUMN = /^\s*\{\{\s*#SOURCE\.("?)\w+\1\s*\}\}\s*$/u;
/**
 * What a list of rows is planned from (metric-rows.ts): every model's fields,
 * the hidden ones too, since a row's key or the key of what it points at often
 * is. AML's `hidden` is a display flag, never an access rule; `tags` says what
 * this reader gets of each field.
 */
export type RowSchema = {
  models: {
    name: string;
    label: string | null;
    /** What each measure's definition names, as `reads` of a field. */
    measures: Record<string, string[] | null>;
    fields: {
      name: string;
      label: string | null;
      type: string | null;
      format: string | null;
      hidden: boolean;
      primary_key: boolean;
      /** Worked out by its definition, which may hold a total, and no plain column. */
      calculated: boolean;
      /**
       * The fields and measures its definition names, as model.field. Null where
       * one is not certain: a metric, a model named whole, a word nothing here
       * has, or a definition the catalog sync could not read (row_columns.py).
       */
      reads: string[] | null;
      tags: PolicyTagNote[];
      /** Locked for everyone until the project declares the tag in git. */
      locked: boolean;
    }[];
  }[];
  relationships: RelationshipAnswer[];
  /**
   * The two models of each join that `relationships` leaves out and anfra may
   * still take: one the catalog does not hold, or one this reader is not shown.
   * Null where the catalog does not say. It plans a list and is in no answer.
   */
  unsure_joins: [string, string][] | null;
  /**
   * The two models of each active interval join (many_to_many). anfra takes one
   * over no other way, but may in place of a join of the same two models.
   */
  interval_joins: [string, string][];
  /** Whether row rules narrow the dataset: only a declared false says they do not. */
  row_scoped: boolean;
  truncated: boolean;
};

export interface CatalogService {
  withReports(reports: ReportVisibility): CatalogService;
  /** Reuse visibility only within one read request; metric masking and audit remain per call. */
  forPrincipal(principal: Principal): CatalogService;
  /**
   * `options.include: ["trust"]` adds the latest test results of the marts the
   * metric reads, for the metric's own page; the other callers leave it out.
   */
  getMetric(
    principal: Principal,
    input: { name: string },
    options?: { include?: readonly "trust"[] },
  ): Promise<MetricAnswer>;
  /** The metric's own tree edges, each term resolved under the caller's visibility. */
  metricEdges(
    principal: Principal,
    input: { name: string },
  ): Promise<MetricEdges>;
  pageMetricDescriptors(
    principal: Principal,
    names: readonly string[],
    /** `row`: those of them a table's row menu may lead on from, which reads their definitions. */
    options?: { row?: readonly string[] },
  ): Promise<Record<string, PageMetricDescriptor>>;
  /**
   * What the named metrics and dimensions mean, a sentence each, for a page to
   * explain a name it shows: the text the catalog shows this principal, under
   * the catalog's own visibility. One they may not see is left out.
   */
  pageDescriptions(
    principal: Principal,
    names: PageNames,
  ): Promise<PageDescriptions>;
  /**
   * What a drawing is told of the metrics its block names: each as a table
   * column words it, `dataset.metric` to its name, short name, first sentence,
   * format and the tags that say what kind of number it is. One the principal
   * may not see, or that a policy tag masks for them, is left out. It is read
   * for every principal and place a page is read for in display: the screen,
   * an export, a stored preview, impersonation.
   */
  drawnMetrics(
    principal: Principal,
    /** `dataset.metric`, as each drawn block names them (`drawnRefsOf`). */
    metrics: readonly string[],
  ): Promise<DrawnMetrics>;
  /** The page's freshness over the named metrics, each only as far as the principal may see it. */
  pageDataFreshness(
    principal: Principal,
    names: readonly string[],
  ): Promise<PageDataFreshness | undefined>;
  /**
   * Which of the named metrics read an input that is behind, by the rule page
   * freshness judges by, each only as far as the principal may see it. One
   * statement and one audit row for all of them; a hidden metric is never
   * named.
   */
  metricsBehind(
    principal: Principal,
    names: readonly string[],
  ): Promise<string[]>;
  getDataset(
    principal: Principal,
    input: { name: string },
  ): Promise<DatasetAnswer>;
  /** Only the names and keys a table planner reads, in the same visibility and audit scope as getDataset. */
  tableSchema(
    principal: Principal,
    input: { name: string },
  ): Promise<TableSchema>;
  /** What a list of rows is planned from, in the same visibility and audit scope as getDataset. */
  rowSchema(principal: Principal, input: { name: string }): Promise<RowSchema>;
  /**
   * Whether getMetric would withhold the definition of any of these metrics of
   * a dataset from this reader, or not find it: definition_hidden, decided on
   * the same texts in the same visibility. Audited as a read of the dataset.
   */
  definitionHidden(
    principal: Principal,
    input: { dataset: string; metrics: readonly string[] },
  ): Promise<boolean>;
  getTerm(principal: Principal, input: { name: string }): Promise<TermAnswer>;
  traceLineage(
    principal: Principal,
    input: LineageInput,
  ): Promise<LineageAnswer>;
  /** The period defaults to today, in UTC unless `tz` names a zone. */
  catalogSources(
    principal: Principal,
    query?: SourcesPeriodQuery,
  ): Promise<SourceCatalog>;
  catalogSyncs(
    principal: Principal,
    liveSyncNames?: () => Promise<ReadonlySet<string>>,
  ): Promise<ReverseEtlCatalog>;
  /** `value_dates: true` adds each metric's values date for an internal reader; no route sets it. */
  catalogTree(
    principal: Principal,
    input?: {
      include_models?: boolean;
      model_offset?: number;
      value_dates?: boolean;
    },
  ): Promise<CatalogTreeWithDates>;
  /** One folder of the dbt project: its counts, child folders and a page of its own models. */
  modelFolder(
    principal: Principal,
    input: {
      path: string;
      offset: number;
      limit: number;
      descendants?: boolean;
    },
  ): Promise<ModelFolderAnswer>;
  /** A page of the dbt models at or below a folder that match a search and a filter. */
  listModels(
    principal: Principal,
    input: {
      q?: string;
      only?: ModelFilter;
      path?: string;
      offset: number;
      limit: number;
    },
  ): Promise<ModelListAnswer>;
  /** The pages the caller may see that show a metric the model feeds. */
  modelPages(
    principal: Principal,
    input: { name: string },
  ): Promise<ModelPagesAnswer>;
  /** Every declared label, with what the caller may see that carries it. */
  listLabels(
    principal: Principal,
    liveSyncNames?: () => Promise<ReadonlySet<string>>,
  ): Promise<LabelsAnswer>;
  /** One label and the resources the caller may see that carry it. */
  getLabel(
    principal: Principal,
    input: { name: string },
    liveSyncNames?: () => Promise<ReadonlySet<string>>,
  ): Promise<LabelAnswer>;
  /** Every declared policy tag, with what the caller may see that carries it. */
  listPolicyTags(principal: Principal): Promise<PolicyTagsAnswer>;
  /** One policy tag, where it sits and, for a signed-in caller, the roles that unmask it. */
  getPolicyTag(
    principal: Principal,
    input: { name: string },
  ): Promise<PolicyTagAnswer>;
}

/** What a request came to: an answer, or a refusal with the audit row to write for it. */
type Settled<T> =
  | { answer: T; id: string; dataset: string | null; rows: number }
  | { error: ServiceError; id: string; reason: string };

const PLAIN = /^[\w.@:/-]{1,300}$/;
/** What the audit log calls the thing a request named. */
const named = (kind: string, input: string) =>
  PLAIN.test(input)
    ? input.includes(":") && kind === "node"
      ? input
      : `${kind}:${input}`
    : invalidName(input);
/** Text a person typed: not empty, not long, well formed, and no control character. */
const validName = (name: string, longest: number) =>
  name.length > 0 &&
  name.length <= longest &&
  name.isWellFormed() &&
  !/\p{Cc}/u.test(name);

type RelationshipEnd = RelationshipAnswer["from"];
const sameEnd = (a: RelationshipEnd, b: RelationshipEnd) =>
  a.model === b.model && a.field === b.field;

const anchorOf = (
  row: NodeRow,
  text: Awaited<ReturnType<typeof metricText>>,
  short: Awaited<ReturnType<typeof shortTextFor>>,
): Anchor => {
  const attrs = nodeAttrs.parse(row.attrs);
  return anchor.parse({
    kind: row.kind,
    id: row.id,
    name: row.name,
    // A preview people and agents read as words: a link is its words, a [[key]] its name.
    // short redacts the stored text itself: never hand it redacted text.
    summary: short(summaryOf(row, attrs), row.id, "anchor"),
    aliases: attrs.aliases.map((alias) => text(alias, row.id)),
    labels: attrs.labels,
    from_template: row.template !== null || row.id.startsWith("template:"),
  });
};

/** What a dimension's description says after the summary its anchor carries. */
const detailsOf = (
  row: NodeRow,
  text: Awaited<ReturnType<typeof metricText>>,
): { details?: string } => {
  const attrs = nodeAttrs.parse(row.attrs);
  if (isOneDatasetsDimension(row, attrs)) return {};
  // The summary as stored, before its anchor named its references. Where the
  // anchor cut it, both read their links to metrics as words, as the anchor did.
  const stored = text(summaryOf(row, attrs), row.id) ?? "";
  const summary = cutToSummary(stored);
  const described = (text(row.description, row.id) ?? "").trim();
  const whole = summary === stored ? described : metricLinkWords(described);
  const details = whole.startsWith(summary)
    ? whole.slice(summary.length).trim()
    : whole;
  return details === "" ? {} : { details };
};

/**
 * A term's summary and definition. One dataset's dimension answers its summary
 * as both, cut where its anchor cuts it, and never its description.
 */
const termTexts = (
  row: NodeRow,
  attrs: NodeAttrs,
  text: Awaited<ReturnType<typeof metricText>>,
): Pick<TermAnswer, "summary" | "definition"> => {
  const summary = text(attrs.summary, row.id);
  if (!isOneDatasetsDimension(row, attrs))
    return { summary, definition: text(row.description, row.id) };
  const short = summary === null ? null : cutToSummary(summary);
  return { summary: short, definition: short };
};

type DescribedRow = {
  id: string;
  kind: "metric" | "dimension";
  label: string | null;
  description: string | null;
  attrs: unknown;
};

/** A name's label and one sentence, in this reader's words; undefined without one. */
const describe = (
  row: DescribedRow,
  short: Awaited<ReturnType<typeof shortTextFor>>,
): NameDescription | undefined => {
  const attrs = nodeAttrs.safeParse(row.attrs);
  if (!attrs.success) return undefined;
  const said = short(summaryOf(row, attrs.data), row.id);
  return said === "" ? undefined : { label: row.label, text: said };
};

export function createCatalogService(deps: CatalogDeps): CatalogService {
  // One limit for the process: every service forPrincipal and withReports
  // derive shares it, so concurrent goals reads queue on the same six slots.
  return catalogService(
    deps,
    undefined,
    slots(
      deps.snapshotLimit ?? SNAPSHOT_LIMIT,
      deps.snapshotWaitMs ?? SNAPSHOT_WAIT_MS,
    ),
  );
}

function catalogService(
  deps: CatalogDeps,
  scoped:
    | { principal: Principal; read: () => Promise<CatalogVisibility> }
    | undefined,
  snapshots: ReturnType<typeof slots>,
): CatalogService {
  const { pool, authorizer, catalog, audit } = deps;
  const labelDeps = (
    liveSyncNames?: () => Promise<ReadonlySet<string>>,
  ): LabelDeps => ({
    authorizer,
    datasets: catalog,
    ...(deps.pages !== undefined && { pages: deps.pages }),
    ...(deps.reverseEtl !== undefined && { syncs: deps.reverseEtl.syncs }),
    commit: deps.commit,
    ...(liveSyncNames !== undefined && { liveSyncNames }),
  });

  async function dataFreshnessFor(
    db: Queryable,
    principal: Principal,
    allowed: CatalogVisibility,
    roots: string[],
    served?: Freshness,
    hiddenMetrics = false,
  ): Promise<Map<string, DataFreshness>> {
    if (
      !roots.length ||
      !catalog.rowRules ||
      principal.page_export ||
      principal.observePreviewCatalog ||
      principal.impersonation ||
      (principal.kind === "anonymous" && deps.allowAnonymousModelPaths !== true)
    )
      return new Map();
    const publication = served === undefined ? await servedRun(db) : served;
    if (!publication) return new Map();
    const queryable = new Set(
      await visibleDatasets(authorizer, catalog, principal, "query"),
    );
    const unscoped = allowed[0].filter(
      (name) => queryable.has(name) && catalog.rowRules?.(name).length === 0,
    );
    return readDataFreshness(
      db,
      allowed,
      roots,
      unscoped,
      await recordedRun(db, publication.run_id),
      hiddenMetrics,
    );
  }

  /** One request's reads, all against one snapshot, so a sync between two of them cannot mix graphs. */
  async function snapshot<T>(work: (db: Queryable) => Promise<T>): Promise<T> {
    const guarded = (client: Queryable): Queryable => ({
      query: async (text, values) => {
        try {
          return await client.query(text, values);
        } catch (cause) {
          throw unavailable(cause);
        }
      },
    });
    // A snapshot holds its connection through its Cerbos calls, so only a
    // few run at once and the rest of the pool stays free for the request's
    // other statements; the others wait their turn rather than the pool's.
    let free: () => void;
    try {
      free = await snapshots.hold();
    } catch (cause) {
      throw unavailable(cause);
    }
    try {
      let client: Awaited<ReturnType<ReadPool["connect"]>>;
      try {
        client = await pool.connect();
      } catch (cause) {
        throw unavailable(cause);
      }
      try {
        const db = guarded(client);
        await db.query("begin isolation level repeatable read read only");
        return await work(snapshotReader(db, KEPT_STATEMENTS));
      } finally {
        // A client that cannot roll back is not given back to the pool.
        await client.query("rollback").then(
          () => {
            client.release();
          },
          (cause: unknown) => {
            client.release(
              cause instanceof Error ? cause : new Error(String(cause)),
            );
          },
        );
      }
    } finally {
      free();
    }
  }

  /**
   * Decides what the principal may see once, runs the reads, and writes the
   * request's one audit row (docs/decisions/catalog.md) before anything is
   * answered. fallbackId names the request in the row when no node was found.
   */
  async function serve<T>(
    principal: Principal,
    fallbackId: string,
    work: (
      allowed: CatalogVisibility,
      record: (decided: MaskingAudit) => void,
    ) => Promise<Settled<T>>,
    scope: "catalog" | "datasets" = "catalog",
  ): Promise<T> {
    const requestId = randomUUID();
    // The policy tags this request decided, for its audit row.
    let masking: MaskingAudit | undefined;
    const decided = (next: MaskingAudit) => {
      masking = {
        unmasked: [
          ...new Set([...(masking?.unmasked ?? []), ...next.unmasked]),
        ].sort(),
        masked: [
          ...new Set([...(masking?.masked ?? []), ...next.masked]),
        ].sort(),
      };
    };
    const record = async (
      event: Partial<Parameters<AuditLog["record"]>[0]> & {
        id: string;
        decision: "allow" | "deny";
        status: string;
      },
    ) => {
      try {
        await audit.record({
          principal,
          requestId,
          action: "describe",
          resource: { kind: "catalog", id: event.id },
          decision: event.decision,
          status: event.status,
          ...(event.reason !== undefined && { reason: event.reason }),
          ...(event.dataset !== undefined && { dataset: event.dataset }),
          ...(event.rows !== undefined && { rows: event.rows }),
          ...(masking !== undefined && { masking }),
        });
      } catch (error) {
        if (error instanceof AuditUnavailable) throw unavailable(error);
        throw error;
      }
    };
    let settled: Settled<T>;
    try {
      settled = await work(
        scope === "datasets"
          ? [await visibleDatasets(authorizer, catalog, principal), []]
          : scoped?.principal === principal
            ? await scoped.read()
            : await visibleCatalog(
                authorizer,
                catalog,
                deps.reports,
                principal,
              ),
        decided,
      );
    } catch (error) {
      // Whatever stopped the request is recorded and answered 503: a shape
      // that failed to parse or a bug is not a 500 with no row.
      const answer =
        error instanceof ServiceError
          ? error
          : error instanceof InvalidPolicyTag
            ? invalidPolicyTagRefusal(error)
            : unavailable(error);
      await record({
        id: fallbackId,
        decision: "deny",
        reason: error instanceof ServiceError ? error.code : "internal",
        status: answer.code,
      });
      throw answer;
    }
    if ("error" in settled) {
      await record({
        id: settled.id,
        decision: "deny",
        reason: settled.reason,
        status: settled.error.code,
      });
      throw settled.error;
    }
    await record({
      id: settled.id,
      decision: "allow",
      status: "ok",
      rows: settled.rows,
      ...(settled.dataset !== null && { dataset: settled.dataset }),
    });
    return settled.answer;
  }

  const related = async (
    db: Queryable,
    allowed: CatalogVisibility,
    id: string,
    children: boolean,
    edgeTypes: string[],
    kinds: string[],
    limit = RELATED_LIMIT,
  ) =>
    (
      await db.query<NodeRow>(CATALOG_STATEMENTS.neighbours, [
        ...allowed,
        id,
        children,
        edgeTypes,
        kinds,
        limit,
      ])
    ).rows;

  /** What the build wrote about a metric, when the project has such a page. */
  const generatedOf = ({ id, name, dataset }: NodeRow) =>
    dataset === null || id.startsWith("template:")
      ? null
      : deps.catalog.metricDocumentation?.(dataset, name);

  /** Which of these metrics, `dataset.metric`, have a definition that names what this reader may not see, or are not theirs to find. */
  async function hiddenDefinitions(
    db: Queryable,
    allowed: CatalogVisibility,
    metrics: readonly string[],
  ): Promise<ReadonlySet<string>> {
    if (metrics.length === 0) return new Set();
    const text = await metricText(db, allowed);
    const found = await resolveMany(db, allowed, metrics, "metric");
    return new Set(
      [...found].flatMap(([name, one]) => {
        // An alias or a like name is another metric, not this one.
        if (!("row" in one) || one.row.id !== `metric:${name}`) return [name];
        const { row } = one;
        const { formula, aql } = metricNodeAttrs.parse(row.attrs);
        return definitionTexts(
          text,
          row.id,
          formula,
          aql,
          generatedOf(row)?.documentation,
        ).definition_hidden === true
          ? [name]
          : [];
      }),
    );
  }

  /**
   * What a row's menu may lead to from each of these metrics, `dataset.metric`
   * (`rowFacts`): null for one whose definition anfra does not give in time. Read
   * before a snapshot takes its connection. The facts are every reader's, so the
   * caller asks what this one may be told of them (`hiddenDefinitions`).
   */
  async function rowsFacts(names: readonly string[]) {
    const facts = new Map<string, RowFacts | null>();
    const { definitionOf } = deps;
    if (definitionOf === undefined) return facts;
    const signal = AbortSignal.timeout(ROW_FACTS_MS);
    await Promise.all(
      [...Map.groupBy(names, (name) => name.slice(0, name.indexOf(".")))].map(
        async ([dataset, own]) => {
          const definition = await definitionOf(dataset, signal).catch(
            () => undefined,
          );
          for (const name of own)
            facts.set(
              name,
              definition === undefined
                ? null
                : rowFacts(definition, name.slice(dataset.length + 1)),
            );
        },
      ),
    );
    return facts;
  }

  /** A metric's Values block as this caller may use it: a breakdown not offered cannot be asked for. */
  async function offeredValues(
    db: Queryable,
    allowed: CatalogVisibility,
    values: MetricValues | null,
    dataset: string | null,
  ): Promise<MetricValues | null> {
    if (values === null) return null;
    const idOf = (field: string) =>
      `dimension:${field.includes(".") ? field : `${String(dataset)}.${field}`}`;
    const fields = Object.entries(values.breakdowns);
    const { rows } = await db.query<{ id: string }>(
      CATALOG_STATEMENTS.offeredFields,
      [...allowed, fields.map(([, field]) => idOf(field))],
    );
    const offered = new Set(rows.map((row) => row.id));
    const breakdowns = Object.fromEntries(
      fields.filter(([, field]) => offered.has(idOf(field))),
    );
    return {
      ...values,
      breakdowns,
      breakdown: Object.hasOwn(breakdowns, values.breakdown)
        ? values.breakdown
        : "none",
    };
  }

  /**
   * neighbours of one node for several lanes in one statement, each lane's
   * nodes in its place: [children, edge type, kind, limit].
   */
  const neighbourLanes = async (
    db: Queryable,
    allowed: CatalogVisibility,
    id: string,
    lanes: readonly (readonly [boolean, string, string, number])[],
  ) => {
    const { rows } = await db.query<NodeRow & { lane: string }>(
      CATALOG_STATEMENTS.neighbourLanes,
      [
        ...allowed,
        id,
        lanes.map(([children]) => children),
        lanes.map(([, edge]) => edge),
        lanes.map(([, , kind]) => kind),
        lanes.map(([, , , limit]) => limit),
      ],
    );
    const answer = lanes.map((): NodeRow[] => []);
    for (const { lane, ...row } of rows) answer[Number(lane) - 1]?.push(row);
    return answer;
  };

  /** The one visible node a name means, or why there is not exactly one. */
  async function resolve(
    db: Queryable,
    allowed: CatalogVisibility,
    name: string,
    kind: "metric" | "term",
  ): Promise<{ row: NodeRow } | { candidates: NodeRow[] }> {
    const { rows } = await db.query<NodeRow>(CATALOG_STATEMENTS.find, [
      ...allowed,
      name,
      kind,
      (await aliasLookup(db, allowed)).aliases,
    ]);
    return picked(rows, name, kind);
  }

  /** resolve for many names in one statement, by name. */
  async function resolveMany(
    db: Queryable,
    allowed: CatalogVisibility,
    names: readonly string[],
    kind: "metric" | "term",
  ): Promise<Map<string, { row: NodeRow } | { candidates: NodeRow[] }>> {
    const asked = [...new Set(names)];
    const found = new Map(asked.map((name): [string, NodeRow[]] => [name, []]));
    if (asked.length > 0) {
      const { rows } = await db.query<NodeRow & { asked: string }>(
        CATALOG_STATEMENTS.findMany,
        [...allowed, asked, kind, (await aliasLookup(db, allowed)).aliases],
      );
      for (const { asked: name, ...row } of rows) found.get(name)?.push(row);
    }
    return new Map(
      [...found].map(([name, rows]) => [name, picked(rows, name, kind)]),
    );
  }

  /** find's rows for one name as resolve answers them. */
  function picked(
    rows: NodeRow[],
    name: string,
    kind: "metric" | "term",
  ): { row: NodeRow } | { candidates: NodeRow[] } {
    const exact = rows.find(
      (row) =>
        row.id === name ||
        row.id === `${kind}:${name}` ||
        (kind === "term" && row.id === `dimension:${name}`),
    );
    const only = rows.length === 1 ? rows[0] : undefined;
    const row = exact ?? only;
    return row === undefined ? { candidates: rows } : { row };
  }

  /**
   * The terms of a metric's tree edges as one caller may see them. A tree
   * names a metric by its key alone; the built documentation says which
   * dataset that key lives in (without one, the root dataset's own). The
   * term is then looked up by exact id under the caller's visibility: one the
   * caller may not describe, or that AML marks hidden, answers only that it
   * is there, never as another visible metric of the same name or alias.
   * metricEdges and getMetric both read terms through this one function.
   */
  async function treeTerms(
    db: Queryable,
    allowed: CatalogVisibility,
    own: string,
    attrs: unknown,
    text: Awaited<ReturnType<typeof metricText>>,
  ): Promise<MetricEdges["edges"]> {
    const datasets = [own, ...deps.catalog.names()];
    const homeOf = (metric: string) =>
      datasets.find(
        (dataset) =>
          (deps.catalog.metricDocumentation?.(dataset, metric) ?? null) !==
          null,
      ) ?? own;
    const edges: MetricEdges["edges"] = [];
    const tree = treeAttrs.parse(attrs).tree;
    const keyOf = (metric: string) => `${homeOf(metric)}.${metric}`;
    // Every child of every edge in one statement.
    const resolved = await resolveMany(
      db,
      allowed,
      tree.flatMap((edge) => edge.children.map(({ metric }) => keyOf(metric))),
      "metric",
    );
    for (const edge of tree) {
      const children: MetricEdgeTerm[] = [];
      for (const child of edge.children) {
        const key = keyOf(child.metric);
        const found = resolved.get(key) ?? { candidates: [] };
        const term =
          "row" in found && found.row.id === `metric:${key}`
            ? found.row
            : undefined;
        children.push(
          term === undefined ||
            term.dataset === null ||
            nodeAttrs.parse(term.attrs).hidden
            ? { visible: false }
            : {
                visible: true,
                dataset: term.dataset,
                metric: term.name,
                label: term.label,
                ...shortName(nodeAttrs.parse(term.attrs), term.id, text),
                date: metricNodeAttrs.parse(term.attrs).values?.date ?? null,
                sign: child.sign,
              },
        );
      }
      edges.push({ operator: edge.operator, children });
    }
    return edges;
  }

  const ambiguous = (kind: string, candidates: NodeRow[]) =>
    new ServiceError(
      409,
      "ambiguous_name",
      `More than one ${kind} you can use answers to that name. Ask again with one of the ids in the suggestion.`,
      undefined,
      {
        field: "name",
        rule: `A name that more than one ${kind} answers to is refused; an id names exactly one.`,
        suggestion: `Use one of: ${candidates
          .slice(0, CANDIDATES)
          .map((row) => row.id)
          .join(", ")}${candidates.length > CANDIDATES ? ", ..." : ""}`,
      },
    );

  /** Settles a name that did not resolve to one node. */
  const unresolved = <T>(
    found: { candidates: NodeRow[] },
    kind: "metric" | "term",
    id: string,
  ): Settled<T> =>
    found.candidates.length === 0
      ? { error: notFound(`${kind}_not_found`), id, reason: "not_found" }
      : { error: ambiguous(kind, found.candidates), id, reason: "ambiguous" };

  /**
   * Every dbt model the caller sees, placed in its folder when the caller may
   * see its file, as the catalog tree decides it: a person, or an anonymous
   * visitor where the deployment shows model paths, and only a model whose
   * every dataset the caller may describe.
   */
  async function placedModels(
    db: Queryable,
    principal: Principal,
    allowed: CatalogVisibility,
  ) {
    const canReadPaths =
      !principal.impersonation &&
      !principal.observePreviewCatalog &&
      !principal.page_export &&
      (principal.kind === "person" ||
        (principal.kind === "anonymous" &&
          deps.allowAnonymousModelPaths === true));
    const { rows } = await db.query<ModelNodeRow>(MODELS_STATEMENT, [
      allowed[0],
    ]);
    // Builds and tests are read per request; the two catalog reads are kept.
    const builds =
      rows.length > 0 &&
      mayReadModelData(principal, deps.allowAnonymousModelPaths === true)
        ? (
            await db.query<ModelBuildRow>(MODEL_BUILDS_STATEMENT, [
              rows.map((row) => row.id),
              rows.map((row) => row.name),
              rows.map((row) => row.unique_id),
              (
                await db.query<{ folded: string }>(SHOWN_COLUMNS_STATEMENT, [
                  allowed[0],
                ])
              ).rows.map((row) => row.folded),
            ])
          ).rows
        : [];
    return placeModels(rows, {
      builds: new Map(builds.map((row) => [row.id, row])),
      // The repository wraps the dbt project in transform/; folders start at dbt_project.yml.
      fileOf: (row) =>
        canReadPaths && row.can_describe_all
          ? modelProjectPath(row.path)?.replace(/^transform\//u, "")
          : undefined,
      text: await metricText(db, allowed),
      // Its first sentence, with each link read as a name.
      summary: await shortTextFor(db, allowed),
      metrics: metricsByModel(await catalogGraph(db), allowed),
    });
  }

  /**
   * Each model folder's summary the catalog job stored, by path, and the
   * whole README of `own` alone: a card shows only the summary, and only the
   * asked folder's first page shows its README.
   */
  async function modelFolderReadmes(db: Queryable, own: string | null) {
    const { rows } = await db.query<{
      path: string;
      readme: string | null;
      summary: string | null;
    }>(
      "select path, case when path = $1 then readme end as readme, summary from catalog_model_folder",
      [own],
    );
    return new Map<string, FolderReadme>(
      rows.map((row) => [
        row.path,
        { readme: row.readme, summary: row.summary },
      ]),
    );
  }

  /** Dates the custom drawing would get from its listed metrics' exact detail reads. */
  async function datasetPeriodDimensions(
    db: Queryable,
    allowed: CatalogVisibility,
    name: string,
    metrics: NodeRow[],
    dimensions: NodeRow[],
  ): Promise<string[] | undefined> {
    const dates = new Set<string>();
    for (const metric of metrics) {
      if (
        metric.id !== `metric:${name}.${metric.name}` ||
        metric.id.length > 200 ||
        !/^metric:[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/u.test(metric.id)
      )
        return undefined;
      const attrs = metricNodeAttrs.safeParse(metric.attrs);
      if (!attrs.success) return undefined;
      // offeredValues filters breakdowns only. Its date is the declared value.
      const date = attrs.data.values?.date;
      if (date) dates.add(date);
    }
    if (dates.size === 0) return [];

    // A visible metric may refer to a field its dataset does not list for this
    // reader. Its date must also be visible, including its containing model.
    const ids = new Set(
      [...dates].map(
        (date) => `dimension:${date.includes(".") ? date : `${name}.${date}`}`,
      ),
    );
    const listed = new Set(dimensions.map((field) => field.id));
    if (![...ids].every((id) => listed.has(id))) return undefined;
    const { rows } = await db.query<{ id: string }>(
      CATALOG_STATEMENTS.offeredFields,
      [...allowed, [...ids]],
    );
    return rows.length === ids.size ? [...dates] : undefined;
  }

  function readDataset(
    principal: Principal,
    name: string,
    mode: "detail",
  ): Promise<DatasetAnswer>;
  function readDataset(
    principal: Principal,
    name: string,
    mode: "table",
  ): Promise<TableSchema>;
  function readDataset(
    principal: Principal,
    name: string,
    mode: "rows",
  ): Promise<RowSchema>;
  function readDataset(
    principal: Principal,
    name: string,
    mode: "detail" | "table" | "rows",
  ): Promise<DatasetAnswer | TableSchema | RowSchema> {
    const fallback = named("dataset", name);
    return serve<DatasetAnswer | TableSchema | RowSchema>(
      principal,
      fallback,
      async (allowed, record) => {
        if (!validName(name, 128))
          return {
            error: notFound("dataset_not_found"),
            id: fallback,
            reason: "invalid_name",
          };
        return snapshot(async (db) => {
          const { rows } = await db.query<NodeRow>(CATALOG_STATEMENTS.byId, [
            ...allowed,
            `dataset:${name}`,
          ]);
          const [row] = rows;
          if (row === undefined)
            return {
              error: notFound("dataset_not_found"),
              id: fallback,
              reason: "not_found",
            };
          const listed = (kind: string) =>
            db
              .query<NodeRow>(CATALOG_STATEMENTS.ofDataset, [
                ...allowed,
                name,
                kind,
                LIST_LIMIT + 1,
              ])
              .then((result) => result.rows);
          const models = await listed("model");
          const dimensions = await listed("dimension");
          const metrics = await listed("metric");
          const shown = models.slice(0, LIST_LIMIT).map((model) => ({
            ...model,
            attrs: nodeAttrs.parse(model.attrs),
          }));
          const fields = await db.query<NodeRow & { model_id: string }>(
            CATALOG_STATEMENTS.fields,
            [...allowed, shown.map((model) => model.id), FIELD_LIMIT + 1],
          );
          const joins = await db.query<NodeRow & { ends: string[] }>(
            CATALOG_STATEMENTS.relationships,
            [...allowed, name, LIST_LIMIT + 1],
          );
          const attrs = nodeAttrs.parse(row.attrs);
          const caller = { authorizer, principal, record };
          const fieldsShown = fields.rows
            .slice(0, FIELD_LIMIT)
            .map((field) => ({
              ...field,
              attrs: nodeAttrs.parse(field.attrs),
            }));
          const notes = await policyTagNotes(
            db,
            [
              // Only the tags the answer shows: a hidden field is left out of
              // every answer but a list of rows' plan.
              ...fieldsShown.flatMap((field) => {
                return field.attrs.hidden && mode !== "rows"
                  ? []
                  : field.attrs.policy_tags;
              }),
              ...shown.flatMap((model) =>
                Object.values(model.attrs.measure_policy_tags).flat(),
              ),
            ],
            caller,
          );
          const located = new Map<string, RelationshipEnd>();
          const byModel = Map.groupBy(fieldsShown, (field) => field.model_id);
          for (const model of shown)
            for (const field of byModel.get(model.id) ?? [])
              located.set(field.id, { model: model.name, field: field.name });
          const relationships = joins.rows
            .slice(0, LIST_LIMIT)
            .flatMap((joined): RelationshipAnswer[] => {
              const [first, second] = joined.ends.map((end) =>
                located.get(end),
              );
              // The statement kept the relationship for fields the caller
              // sees; one the answer cut at its limit is left out, never
              // shown half.
              if (first === undefined || second === undefined) return [];
              const declared = relationshipAnswer.parse(joined.attrs);
              // The edges and the attrs come from one relationship in the
              // graph; a disagreement is a broken graph, not a hidden field.
              if (!(
                (sameEnd(declared.from, first) &&
                  sameEnd(declared.to, second)) ||
                (sameEnd(declared.from, second) && sameEnd(declared.to, first))
              ))
                throw new Error(
                  `relationship ${joined.id} names fields it does not join`,
                );
              return [declared];
            });
          const truncated =
            [models, dimensions, metrics, joins.rows].some(
              (list) => list.length > LIST_LIMIT,
            ) || fields.rows.length > FIELD_LIMIT;
          if (mode === "table") {
            const names = (nodes: NodeRow[]) =>
              nodes.slice(0, LIST_LIMIT).map((node) => {
                // Both projections refuse malformed catalog attributes.
                nodeAttrs.parse(node.attrs);
                return { name: node.name };
              });
            const answer = {
              models: shown.map((model) => ({
                name: model.name,
                fields: (byModel.get(model.id) ?? [])
                  .filter((field) => !field.attrs.hidden)
                  .map((field) => ({
                    name: field.name,
                    primary_key: field.attrs.primary_key,
                  })),
              })),
              dimensions: names(dimensions),
              metrics: names(metrics),
              truncated,
            };
            return { answer, id: row.id, dataset: name, rows: 1 };
          }
          if (mode === "rows") {
            const inForce = await db.query<{ id: string; pair: unknown }>(
              ACTIVE_JOINS_STATEMENT,
              [name],
            );
            const told = new Set(
              joins.rows
                .slice(0, LIST_LIMIT)
                .flatMap(({ id, ends }) =>
                  ends.every((end) => located.has(end)) ? [id] : [],
                ),
            );
            const { uncatalogued_joins: uncatalogued, interval_joins } =
              uncataloguedJoins.parse(row.attrs);
            const intervals = new Set(
              interval_joins.map(([a, b]) => JSON.stringify([a, b])),
            );
            const { rows: metricNames } = await db.query<{ name: string }>(
              METRIC_NAMES_STATEMENT,
              [name],
            );
            // A bare word may be one of these, also where a field has its name.
            const taken = new Set(
              [...metricNames, ...shown].map((each) => each.name.toLowerCase()),
            );
            const named = new Map(
              [
                ...shown.flatMap((model) =>
                  Object.keys(model.attrs.measure_reads).map(
                    (measure) => `${model.name}.${measure}`,
                  ),
                ),
                ...[...located.values()].map(
                  ({ model, field }) => `${model}.${field}`,
                ),
              ].map((each) => [each.toLowerCase(), each]),
            );
            /** The names the sync found in a definition, or null if not certain. */
            const readsOf = (model: string, names: string[] | null) => {
              const found = names?.map((name) =>
                taken.has(name.toLowerCase())
                  ? undefined
                  : named.get(
                      (name.includes(".")
                        ? name
                        : `${model}.${name}`
                      ).toLowerCase(),
                    ),
              );
              return found?.every((at) => at !== undefined) ? found : null;
            };
            const answer: RowSchema = {
              models: shown.map((model) => ({
                name: model.name,
                label: model.label,
                measures: Object.fromEntries(
                  Object.entries(model.attrs.measure_reads).map(
                    ([measure, names]) => [measure, readsOf(model.name, names)],
                  ),
                ),
                fields: (byModel.get(model.id) ?? []).map(
                  ({ name, label, attrs }) => ({
                    name,
                    label,
                    type: attrs.type,
                    format: attrs.format,
                    hidden: attrs.hidden,
                    primary_key: attrs.primary_key,
                    // Without a definition anfra reads the column of its name.
                    calculated:
                      attrs.aql !== null && !PLAIN_COLUMN.test(attrs.aql),
                    // An older runner's catalog tells of a plain column alone.
                    reads: readsOf(
                      model.name,
                      attrs.reads ??
                        (attrs.reads === undefined &&
                        (attrs.aql === null || PLAIN_COLUMN.test(attrs.aql))
                          ? []
                          : null),
                    ),
                    tags:
                      notes(attrs.policy_tags, attrs.policy_tags_unfit) ?? [],
                    locked:
                      lineageFlags(
                        "",
                        attrs.policy_tags_lineage_untagged,
                        attrs.policy_tags_lineage,
                      ).length > 0,
                  }),
                ),
              })),
              relationships,
              unsure_joins:
                uncatalogued === null
                  ? null
                  : [
                      ...uncatalogued.filter(
                        (pair) => !intervals.has(JSON.stringify(pair)),
                      ),
                      ...inForce.rows
                        .filter(({ id }) => !told.has(id))
                        .map(({ pair }) => modelPair.parse(pair)),
                    ],
              interval_joins: interval_joins.flatMap(([a, b, active]) =>
                active ? [[a, b]] : [],
              ),
              row_scoped: !(
                typeof row.attrs === "object" &&
                row.attrs !== null &&
                "row_scoped" in row.attrs &&
                row.attrs.row_scoped === false
              ),
              truncated,
            };
            return { answer, id: row.id, dataset: name, rows: 1 };
          }
          // Descriptions, policy annotations, marts and source freshness belong to the catalog detail.
          const text = await metricText(db, allowed);
          const short = await shortTextFor(db, allowed);
          const anchor = (node: NodeRow) => anchorOf(node, text, short);
          const stamp = await catalogSync(db);
          const served = await servedRun(db);
          const marts = await db.query<{ id: string; name: string }>(
            CATALOG_STATEMENTS.marts,
            [...allowed, shown.map((model) => model.id)],
          );
          const names = await flagNames(db, allowed, fieldsShown);
          // The descriptions come from git, so they go only where the reader
          // may read every value already: a dataset without row rules.
          const describedValues = (field: string, dataset: string) => {
            const held = readableDescriptions(
              deps.pages?.value_names?.find(
                (each) =>
                  each.field === field && each.datasets.includes(dataset),
              )?.descriptions,
              new Set(allowed[0]),
            );
            return held !== undefined &&
              deps.catalog.rowRules?.(dataset).length === 0
              ? { value_descriptions: held }
              : {};
          };
          const modelAnswers = shown.map((model) => {
            const own = byModel.get(model.id) ?? [];
            const attrs = model.attrs;
            const measures = Object.entries(attrs.measure_policy_tags).filter(
              ([, tags]) => tags.length > 0,
            );
            const unfit = Object.entries(
              attrs.measure_policy_tags_unfit,
            ).filter(([, tags]) => tags.length > 0);
            return {
              ...anchor(model),
              label: model.label,
              fields: own
                .filter((field) => !field.attrs.hidden)
                .map((field): ModelField => {
                  const attrs = field.attrs;
                  return {
                    name: field.name,
                    type: attrs.type,
                    label: field.label,
                    hidden: attrs.hidden,
                    primary_key: attrs.primary_key,
                    policy_tags: notes(
                      attrs.policy_tags,
                      attrs.policy_tags_unfit,
                    ),
                    ...(attrs.policy_tags.length > 0 && {
                      masked: anyMasked(
                        notes(attrs.policy_tags, attrs.policy_tags_unfit),
                      ),
                    }),
                    // A column the catalog locks by lineage shows no text either.
                    ...(attrs.policy_tags.length === 0 &&
                      lineageFlags(
                        "",
                        attrs.policy_tags_lineage_untagged,
                        attrs.policy_tags_lineage,
                      ).length === 0 &&
                      describedValues(`${model.name}.${field.name}`, name)),
                    ...policyTagState(attrs, names),
                  };
                }),
              ...(measures.length > 0 && {
                measure_policy_tags: Object.fromEntries(
                  measures.map(([measure, tags]) => [
                    measure,
                    notes(tags, attrs.measure_policy_tags_unfit[measure]) ?? [],
                  ]),
                ),
              }),
              ...(unfit.length > 0 && {
                measure_policy_tags_unfit: Object.fromEntries(unfit),
              }),
            };
          });
          const refresh = await dataFreshnessFor(
            db,
            principal,
            allowed,
            [row.id],
            served,
          );
          const dates = truncated
            ? undefined
            : await datasetPeriodDimensions(
                db,
                allowed,
                name,
                metrics,
                dimensions,
              );
          const answer = datasetAnswer.parse({
            ...(dates !== undefined && { period_dimensions: dates }),
            id: row.id,
            name: row.name,
            label: row.label,
            description: text(row.description, row.id),
            tags: attrs.tags,
            labels: attrs.labels,
            models: modelAnswers,
            relationships,
            dimensions: dimensions.slice(0, LIST_LIMIT).map((node) => ({
              ...anchor(node),
              ...detailsOf(node, text),
            })),
            metrics: metrics.slice(0, LIST_LIMIT).map((node) => ({
              ...anchor(node),
              ...distinctionOf(nodeAttrs.parse(node.attrs), node.id, text),
            })),
            marts: marts.rows.map((mart) => ({ ...mart, freshness: served })),
            ...(refresh.has(row.id) && {
              data_freshness: refresh.get(row.id),
            }),
            truncated,
            from_template:
              row.template !== null || row.id.startsWith("template:"),
            catalog: stamp,
          });
          return { answer, id: row.id, dataset: name, rows: 1 };
        });
      },
    );
  }

  const service: CatalogService = {
    forPrincipal(principal) {
      let allowed: Promise<CatalogVisibility> | undefined;
      return catalogService(
        deps,
        {
          principal,
          read: () =>
            (allowed ??= visibleCatalog(
              authorizer,
              catalog,
              deps.reports,
              principal,
            )),
        },
        snapshots,
      );
    },
    withReports: (reports) =>
      deps.reports === reports
        ? service
        : catalogService({ ...deps, reports }, undefined, snapshots),
    pageMetricDescriptors(principal, names, options = {}) {
      return serve(
        principal,
        "page-metrics",
        async (visible) => {
          const [allowed] = visible;
          const queryable = new Set(
            await visibleDatasets(authorizer, catalog, principal, "query"),
          );
          const shared = allowed.filter((name) => queryable.has(name));
          const asked = new Set(options.row);
          const facts = await rowsFacts(
            names.filter(
              (name) =>
                asked.has(name) &&
                shared.includes(name.slice(0, name.indexOf("."))),
            ),
          );
          return snapshot(async (db) => {
            const policies = await publishedRowPolicies(db, catalog, shared);
            const ordinary = new Set(
              shared.filter((name) => policies.get(name)?.protected === false),
            );
            // A definition withheld from this reader tells them nothing here
            // either, nor does one on the way to it: as its rows do.
            const hidden = await hiddenDefinitions(db, visible, [
              ...new Set(
                [...facts].flatMap(([name, known]) =>
                  known === null ? [] : readFrom(name, known),
                ),
              ),
            ]);
            const { rows } = await db.query<{
              id: string;
              label: string | null;
              attrs: unknown;
              dataset: string | null;
              datasets: string[];
            }>(CATALOG_STATEMENTS.pageMetrics, [
              allowed,
              [],
              names.slice(0, 64).map((name) => `metric:${name}`),
            ]);
            const answer: Record<string, PageMetricDescriptor> = {};
            for (const row of rows) {
              if (
                row.dataset === null ||
                !ordinary.has(row.dataset) ||
                row.datasets.length === 0 ||
                row.datasets.some((dataset) => !ordinary.has(dataset))
              )
                continue;
              const parsed = metricNodeAttrs.safeParse(row.attrs);
              if (!parsed.success) continue;
              const attrs = parsed.data;
              const name = row.id.slice("metric:".length);
              const known = facts.get(name);
              answer[name] = {
                label: row.label,
                format: attrs.format,
                // How a tile reads its number: verdict, size, and the form of
                // its breakdown.
                tags: attrs.tags.filter((tag) =>
                  /^(?:direction|tier|unit|rollup):/u.test(tag),
                ),
                values:
                  attrs.values === null ? null : { date: attrs.values.date },
                ...(known === null
                  ? { row_unread: true as const }
                  : known !== undefined &&
                    readFrom(name, known).every(
                      (each) => !hidden.has(each),
                    ) && {
                      row: { own: known.own, listed: known.listed },
                    }),
              };
            }
            return {
              answer,
              id: "page-metrics",
              dataset: null,
              rows: Object.keys(answer).length,
            };
          });
        },
        "datasets",
      );
    },
    drawnMetrics(principal, metrics) {
      return serve(
        principal,
        "drawn-metrics",
        async (visible, record) => {
          // The decision comes before the snapshot, as for the page's own
          // descriptors: nothing is read before it is made.
          const queryable = new Set(
            await visibleDatasets(authorizer, catalog, principal, "query"),
          );
          const shared = visible[0].filter((name) => queryable.has(name));
          return snapshot(async (db) => {
            // A dataset with row rules gives a page's own descriptors none, and
            // a drawing none either.
            const policies = await publishedRowPolicies(db, catalog, shared);
            const ordinary = new Set(
              shared.filter((name) => policies.get(name)?.protected === false),
            );
            const short = await shortTextFor(db, visible);
            const { rows } = await db.query<
              DescribedRow & { dataset: string | null; datasets: string[] }
            >(CATALOG_STATEMENTS.drawnMetrics, [
              shared,
              [],
              metrics.map((name) => `metric:${name}`),
            ]);
            const parsed = rows.flatMap((row) => {
              const attrs = metricNodeAttrs.safeParse(row.attrs);
              // Every dataset the metric reads from is one this reader may
              // query without row rules, as for a page's descriptors.
              return attrs.success &&
                row.dataset !== null &&
                ordinary.has(row.dataset) &&
                row.datasets.length > 0 &&
                row.datasets.every((dataset) => ordinary.has(dataset))
                ? [{ row, attrs: attrs.data }]
                : [];
            });
            const notesOf = await policyTagNotes(
              db,
              parsed.flatMap(({ attrs }) => attrs.policy_tags),
              { authorizer, principal, record },
            );
            const answer: DrawnMetrics = {};
            for (const { row, attrs } of parsed) {
              // A metric a policy tag masks for this reader has no entry. A
              // metric whose column the catalog locks by lineage is still
              // described, as in the catalog: only its numbers stay refused.
              if (
                anyMasked(notesOf(attrs.policy_tags, attrs.policy_tags_unfit))
              )
                continue;
              const said = describe(row, short);
              const brief = shortName(attrs, row.id, (value, id) =>
                value === null ? null : short(value, id, "whole"),
              );
              answer[row.id.slice("metric:".length)] = {
                label: row.label,
                ...brief,
                text: said?.text ?? "",
                format: attrs.format,
                tags: attrs.tags.filter((tag) =>
                  /^(?:direction|unit|rollup):/u.test(tag),
                ),
              };
            }
            return {
              answer,
              id: "drawn-metrics",
              dataset: null,
              rows: Object.keys(answer).length,
            };
          });
        },
        "datasets",
      );
    },
    pageDescriptions(principal, names) {
      return serve(
        principal,
        "page-descriptions",
        (allowed) =>
          snapshot(async (db) => {
            const short = await shortTextFor(db, allowed);
            const { rows } = await db.query<DescribedRow>(
              CATALOG_STATEMENTS.pageDescriptions,
              [
                ...allowed,
                [
                  ...names.metrics.slice(0, 64).map((name) => `metric:${name}`),
                  ...names.dimensions
                    .slice(0, 64)
                    .map((name) => `dimension:${name}`),
                ],
              ],
            );
            const answer: PageDescriptions = { metrics: {}, dimensions: {} };
            let shown = 0;
            for (const row of rows) {
              const described = describe(row, short);
              if (described === undefined) continue;
              const list =
                row.kind === "metric" ? answer.metrics : answer.dimensions;
              list[row.id.slice(row.kind.length + 1)] = described;
              shown += 1;
            }
            return {
              answer,
              id: "page-descriptions",
              dataset: null,
              rows: shown,
            };
          }),
        "datasets",
      );
    },
    pageDataFreshness(principal, names) {
      return serve(
        principal,
        "page-freshness",
        (allowed) =>
          snapshot(async (db) => {
            const roots = names.slice(0, 64).map((name) => `metric:${name}`);
            // The read keeps only the metrics and inputs this principal may
            // see. A page may draw a metric the catalog does not list, and
            // the answer names inputs alone, so its evidence counts.
            const found = await dataFreshnessFor(
              db,
              principal,
              allowed,
              roots,
              undefined,
              true,
            );
            const answer = mergePageFreshness(roots, found, Date.now());
            return {
              answer,
              id: "page-freshness",
              dataset: null,
              rows: answer?.inputs.length ?? 0,
            };
          }),
        "datasets",
      );
    },
    metricsBehind(principal, names) {
      return serve(
        principal,
        "metrics-behind",
        (allowed) =>
          snapshot(async (db) => {
            const roots = names.slice(0, 64).map((name) => `metric:${name}`);
            const found = await dataFreshnessFor(db, principal, allowed, roots);
            const now = Date.now();
            const answer = roots.flatMap((root) =>
              mergePageFreshness([root], found, now)?.inputs.some(
                (input) => input.behind,
              ) === true
                ? [root.slice("metric:".length)]
                : [],
            );
            return {
              answer,
              id: "metrics-behind",
              dataset: null,
              rows: answer.length,
            };
          }),
        "datasets",
      );
    },
    metricEdges: (principal, { name }) => {
      const fallback = named("metric", name);
      return serve<MetricEdges>(principal, fallback, async (allowed) => {
        if (!validName(name, 200))
          return {
            error: notFound("metric_not_found"),
            id: fallback,
            reason: "invalid_name",
          };
        return snapshot(async (db) => {
          const found = await resolve(db, allowed, name, "metric");
          if (!("row" in found)) return unresolved(found, "metric", fallback);
          const { row } = found;
          if (row.dataset === null || row.id.startsWith("template:"))
            return {
              error: notFound("metric_not_found"),
              id: fallback,
              reason: "not_found",
            };
          const dateOf = (attrs: unknown) =>
            metricNodeAttrs.parse(attrs).values?.date ?? null;
          const own = row.dataset;
          const text = await metricText(db, allowed);
          const edges = await treeTerms(db, allowed, own, row.attrs, text);
          return {
            answer: {
              dataset: row.dataset,
              metric: row.name,
              label: row.label,
              ...shortName(nodeAttrs.parse(row.attrs), row.id, text),
              date: dateOf(row.attrs),
              edges,
            },
            id: row.id,
            dataset: row.dataset,
            rows: 1,
          };
        });
      });
    },
    getMetric: async (principal, { name }, options) => {
      const fallback = named("metric", name);
      const answer = await serve<MetricAnswer>(
        principal,
        fallback,
        async (allowed, record) => {
          if (!validName(name, 200))
            return {
              error: notFound("metric_not_found"),
              id: fallback,
              reason: "invalid_name",
            };
          return snapshot(async (db) => {
            const text = await metricText(db, allowed);
            const short = await shortTextFor(db, allowed);
            const anchor = (node: NodeRow) => anchorOf(node, text, short);
            const found = await resolve(db, allowed, name, "metric");
            if (!("row" in found)) return unresolved(found, "metric", fallback);
            const { row } = found;
            const attrs = metricNodeAttrs.parse(row.attrs);
            // One after another: a connection runs one statement at a time,
            // so reads that need nothing from each other share a statement.
            const [
              terms = [],
              dimensions = [],
              reports = [],
              builtFrom = [],
              usedBy = [],
              mentions = [],
              mentionedBy = [],
            ] = await neighbourLanes(db, allowed, row.id, [
              [true, "related", "term", RELATED_LIMIT],
              [false, "uses", "dimension", RELATED_LIMIT],
              [true, "uses", "report", RELATED_LIMIT],
              [false, "built_from", "metric", RELATED_LIMIT + 1],
              [true, "built_from", "metric", RELATED_LIMIT + 1],
              [false, "mentions", "metric", RELATED_LIMIT + 1],
              [true, "mentions", "metric", RELATED_LIMIT + 1],
            ]);
            const summary = await lineageSummary(db, allowed, row.id);
            const served = await servedRun(db);
            const stamp = await catalogSync(db);
            const values = await offeredValues(
              db,
              allowed,
              attrs.values,
              row.dataset,
            );
            const relatedTerms = [
              ...terms,
              ...dimensions.filter(
                (dimension) => nodeAttrs.parse(dimension.attrs).term,
              ),
            ].sort((a, b) => a.id.localeCompare(b.id));
            const metricAnchors = (nodes: NodeRow[]) => {
              return {
                anchors: nodes
                  .slice(0, RELATED_LIMIT)
                  .map((node) => ({ ...anchor(node), label: node.label })),
                truncated: nodes.length > RELATED_LIMIT,
              };
            };
            const sources =
              row.dataset === null
                ? []
                : (
                    await db.query<NodeRow>(CATALOG_STATEMENTS.byId, [
                      ...allowed,
                      row.dataset.startsWith("template:")
                        ? row.dataset
                        : `dataset:${row.dataset}`,
                    ])
                  ).rows;
            const generated = generatedOf(row);
            const technicalOwner = technicalOwnerFor(
              principal,
              generated?.technical_owner,
            );
            // Resolve references under the same visibility as the metric
            // itself, all the documentation names in one statement.
            let position = generated?.where_it_sits ?? null;
            const childKey = (child: { dataset?: string; metric: string }) =>
              child.dataset ? `${child.dataset}.${child.metric}` : child.metric;
            const moveKey = (move: { dataset: string; metric: string }) =>
              `${move.dataset}.${move.metric}`;
            const named = await resolveMany(
              db,
              allowed,
              [
                ...(position === null
                  ? []
                  : [
                      ...position.children.map(childKey),
                      ...position.siblings,
                      ...(position.parent === null ? [] : [position.parent]),
                    ]),
                ...(generated?.moves_with ?? []).map(moveKey),
                ...(generated?.use_instead ?? []).map(moveKey),
              ],
              "metric",
            );
            const visible = (key: string) => {
              const found = named.get(key);
              return found !== undefined && "row" in found;
            };
            if (position !== null) {
              const children = position.children.filter((child) =>
                visible(childKey(child)),
              );
              const siblings = position.siblings.filter(visible);
              position =
                children.length === position.children.length
                  ? {
                      parent:
                        position.parent !== null && visible(position.parent)
                          ? position.parent
                          : null,
                      siblings,
                      children,
                    }
                  : {
                      parent: null,
                      siblings: [],
                      children: [],
                      incomplete: true,
                    };
            }
            // The metric's own sum, product and ratio edges, each child
            // decided by treeTerms, as metricEdges decides it.
            const treeEdges: TreeEdge[] =
              row.dataset !== null && !row.id.startsWith("template:")
                ? treeEdgesOf(
                    await treeTerms(db, allowed, row.dataset, row.attrs, text),
                  )
                : [];
            let explainedIn:
              | {
                  guides: { path: string; title: string }[];
                  area: { name: string; label: string } | null;
                }
              | undefined;
            // How many pages this reader may see name the metric.
            let pagesNamed: number | undefined;
            let appsNamed: { name: string; label: string }[] = [];
            if (deps.pages !== undefined && row.dataset !== null) {
              try {
                // Named to who the shell shows an app: a person's own
                // browser session, for an app they may open (openApps).
                appsNamed = (
                  await openApps(
                    authorizer,
                    principal,
                    appsReading(servedApps(deps.pages), row.dataset, row.name),
                  )
                ).map(({ app }) => ({ name: app.name, label: app.label }));
                const naming = await pagesNaming(
                  { pages: deps.pages, authorizer, catalog: deps.catalog },
                  principal,
                  [{ dataset: row.dataset, metric: row.name }],
                );
                pagesNamed = naming.length;
                explainedIn = {
                  guides: naming.flatMap(({ path, title, kind }) =>
                    kind === "guide" ? [{ path, title }] : [],
                  ),
                  // An area the book hides from this reader is not named.
                  area: await areaOfMetric(
                    deps.pages.areas,
                    row.attrs,
                    async (refs) => {
                      const keys = refs.map(moveKey);
                      const found = await resolveMany(
                        db,
                        allowed,
                        keys,
                        "metric",
                      );
                      return keys.filter((key) => {
                        const one = found.get(key);
                        return one !== undefined && "row" in one;
                      }).length;
                    },
                  ),
                };
              } catch (cause) {
                throw unavailable(cause);
              }
            }
            // As in the sections they are read from: an entry whose reason
            // names a hidden metric goes, not only the name.
            const ownWords = ({ reason }: { reason: string }) =>
              text(reason, row.id) === reason;
            const moves = (generated?.moves_with ?? []).filter(
              (move) => visible(moveKey(move)) && ownWords(move),
            );
            const instead = (generated?.use_instead ?? []).filter(
              (other) => visible(moveKey(other)) && ownWords(other),
            );
            // Public demo documentation may name a seeded example person. Ordinary
            // assignments and account profile fields stay behind the owner service.
            const demoOwner =
              principal.kind === "anonymous" && row.template === "ecommerce@1"
                ? (
                    await db.query<{ label: string }>(
                      `
                select sample.label from metric_owner o
                join "user" u on u.email=o.email and u.provider='demo_fixture'
                join (values
                  ('demo-business-owner-maya','maya.chen@example.com','Maya Chen'),
                  ('demo-business-owner-sam','sam.rivera@example.com','Sam Rivera'),
                  ('demo-business-owner-alex','alex.morgan@example.com','Alex Morgan')
                ) as sample(id,email,label) on (sample.id,sample.email)=(u.id,u.email)
                where o.metric_key=$1`,
                      [row.id.slice("metric:".length)],
                    )
                  ).rows[0]?.label
                : undefined;
            const refresh = await dataFreshnessFor(
              db,
              principal,
              allowed,
              [row.id],
              served,
            );
            const caller = { authorizer, principal, record };
            // The breakdowns the metric's Values block offers this reader,
            // each once: the dimensions it is meant to be read by.
            const breakdownIds = [
              ...new Set(
                Object.values(values?.breakdowns ?? {}).map(
                  (field) =>
                    `dimension:${field.includes(".") ? field : `${String(row.dataset)}.${field}`}`,
                ),
              ),
            ];
            const dimensionRows =
              values !== null &&
              row.dataset !== null &&
              !row.id.startsWith("template:")
                ? (
                    await db.query<DescribedRow>(CATALOG_STATEMENTS.splitBy, [
                      ...allowed,
                      row.dataset,
                      FIELD_LIMIT,
                      breakdownIds,
                    ])
                  ).rows.map((dimension) => ({
                    name: dimension.id.slice("dimension:".length),
                    attrs: nodeAttrs.parse(dimension.attrs),
                    described: describe(dimension, short),
                  }))
                : undefined;
            // One decision for the metric's tags and its dimensions' tags.
            const notesOf = await policyTagNotes(
              db,
              [
                ...attrs.policy_tags,
                ...(dimensionRows ?? []).flatMap((d) => d.attrs.policy_tags),
              ],
              caller,
            );
            const names = await flagNames(db, allowed, [
              { attrs },
              ...(dimensionRows ?? []),
            ]);
            const metricNotes = notesOf(
              attrs.policy_tags,
              attrs.policy_tags_unfit,
            );
            // A breakdown the query service would refuse this reader is not
            // offered: a mask that merges values, or a lineage lock.
            const splitFields = dimensionRows?.filter(
              ({ attrs: own }) =>
                policyTagState(own, names).policy_tags_lineage_untagged ===
                  undefined &&
                (notesOf(own.policy_tags, own.policy_tags_unfit) ?? []).every(
                  (note) => !note.masked || GROUPABLE_MASKS.has(note.mask),
                ),
            );
            const splitBy = splitFields?.map(({ name }) => name);
            const splitDescriptions = Object.fromEntries(
              (splitFields ?? []).flatMap(({ name, described }) =>
                described === undefined ? [] : [[name, described]],
              ),
            );
            const changes = generated?.changes;
            const answer = metricAnswer.parse({
              who_may_see: generated?.who_may_see ?? null,
              where_it_sits: position,
              moves_with: moves,
              use_instead: instead,
              built_from: metricAnchors(builtFrom),
              used_by: metricAnchors(usedBy),
              mentions: metricAnchors(mentions),
              mentioned_by: metricAnchors(mentionedBy),
              id: row.id,
              name: row.name,
              label: row.label,
              summary: text(attrs.summary, row.id),
              definition: text(attrs.definition_text, row.id),
              question: text(attrs.question, row.id),
              // documentation's Formula section is withheld with them.
              ...definitionTexts(
                text,
                row.id,
                attrs.formula,
                attrs.aql,
                generated?.documentation,
              ),
              defined_in: sources[0]
                ? nodeAttrs.parse(sources[0].attrs).path
                : null,
              dataset: row.dataset,
              format: attrs.format,
              owner: null,
              ...(demoOwner && { demo_business_owner: demoOwner }),
              tags: attrs.tags,
              labels: attrs.labels,
              ...(attrs.policy_tags.length > 0 && {
                policy_tags: metricNotes,
                masked: anyMasked(metricNotes),
              }),
              ...policyTagState(attrs, names),
              values,
              tree_edges: treeEdges,
              ...(explainedIn !== undefined && { explained_in: explainedIn }),
              budget_owner: budgetOwnerOf(attrs.tags),
              // An email crosses only the person's own sign-in or mb.
              ...(technicalOwner !== undefined && {
                technical_owner: technicalOwner,
              }),
              // `auto` follows the period the reader picks, so it is no grain.
              ...(values !== null && {
                ...(values.grain !== "auto" && { time_grain: values.grain }),
                time_column: values.date,
              }),
              ...(splitBy !== undefined && { split_by: splitBy }),
              ...(Object.keys(splitDescriptions).length > 0 && {
                split_by_descriptions: splitDescriptions,
              }),
              // Commit subjects are prose people wrote: a hidden metric or
              // field they name is withheld as in the documentation.
              ...(changes !== undefined && {
                changes: {
                  count: changes.count,
                  latest:
                    changes.latest === null
                      ? null
                      : {
                          subject: text(changes.latest.subject, row.id) ?? "",
                          at: changes.latest.at,
                        },
                },
              }),
              ...(pagesNamed !== undefined && {
                used_on: {
                  pages: pagesNamed,
                  reports: reports.length,
                  ...(appsNamed.length > 0 && { apps: appsNamed }),
                },
              }),
              related_terms: relatedTerms.map(anchor),
              reports: reports.map((node) => ({
                ...anchor(node),
                label: node.label,
              })),
              lineage_summary: {
                marts: summary.marts.map(anchor),
                root_columns: summary.root_columns.map(anchor),
                truncated: summary.truncated,
              },
              freshness: served,
              ...(refresh.has(row.id) && {
                data_freshness: refresh.get(row.id),
                freshness_target_hours: INPUT_BEHIND_HOURS,
              }),
              from_template:
                row.template !== null || row.id.startsWith("template:"),
              catalog: stamp,
            });
            return { answer, id: row.id, dataset: row.dataset, rows: 1 };
          });
        },
      );
      // The latest test results on the marts the metric reads, only where the
      // caller asks for them: each is a read of its own, written to the audit.
      // They are read after the snapshot closes: the tests service takes its
      // own connection.
      const marts = answer.lineage_summary.marts;
      if (
        options?.include?.includes("trust") !== true ||
        deps.modelTests === undefined ||
        marts.length === 0
      )
        return answer;
      const results: ModelTestsAnswer[] = [];
      for (const mart of marts)
        try {
          results.push(
            await deps.modelTests(
              principal,
              mart.id.replace(/^dbt_model:/u, ""),
              1,
            ),
          );
        } catch (error) {
          // A mart this reader may not describe (403, 404) adds nothing. Any
          // other failure leaves a mart's results unknown, so the answer
          // carries no trust at all: a partial one could read all passing.
          if (
            !(error instanceof ServiceError) ||
            (error.status !== 403 && error.status !== 404)
          )
            return answer;
        }
      // Every call refused: say nothing rather than zero tests.
      return results.length === 0
        ? answer
        : { ...answer, trust: trustOf(results) };
    },

    getDataset: (principal, { name }) => readDataset(principal, name, "detail"),
    tableSchema: (principal, { name }) => readDataset(principal, name, "table"),
    rowSchema: (principal, { name }) => readDataset(principal, name, "rows"),
    definitionHidden: (principal, { dataset, metrics }) => {
      const id = named("dataset", dataset);
      return serve<boolean>(principal, id, (allowed) =>
        snapshot(async (db) => {
          const hidden = await hiddenDefinitions(
            db,
            allowed,
            metrics.map((metric) => `${dataset}.${metric}`),
          );
          const answer = hidden.size > 0;
          return { answer, id, dataset, rows: metrics.length };
        }),
      );
    },

    listLabels: (principal, liveSyncNames) =>
      serve<LabelsAnswer>(principal, "labels", (allowed) =>
        snapshot(async (db) => {
          const answer = await listLabels(
            db,
            allowed,
            labelDeps(liveSyncNames),
            principal,
          );
          return {
            answer,
            id: "labels",
            dataset: null,
            rows: answer.labels.length,
          };
        }),
      ),

    getLabel: (principal, { name }, liveSyncNames) => {
      const fallback = named("label", name);
      return serve<LabelAnswer>(principal, fallback, async (allowed) => {
        if (!validLabel(name))
          return {
            error: notFound("label_not_found"),
            id: fallback,
            reason: "invalid_name",
          };
        return snapshot(async (db) => {
          const answer = await getLabel(
            db,
            allowed,
            labelDeps(liveSyncNames),
            principal,
            name,
          );
          if (answer === null)
            return {
              error: notFound("label_not_found"),
              id: fallback,
              reason: "not_found",
            };
          return {
            answer,
            id: fallback,
            dataset: null,
            rows: answer.resources.length,
          };
        });
      });
    },

    listPolicyTags: (principal) =>
      serve<PolicyTagsAnswer>(principal, "policy_tags", (allowed, record) =>
        snapshot(async (db) => {
          const answer = await listPolicyTags(db, allowed, {
            authorizer,
            principal,
            record,
          });
          return {
            answer,
            id: "policy_tags",
            dataset: null,
            rows: answer.policy_tags.length,
          };
        }),
      ),

    getPolicyTag: (principal, { name }) => {
      const fallback = named("policy_tag", name);
      return serve<PolicyTagAnswer>(
        principal,
        fallback,
        async (allowed, record) => {
          if (!validPolicyTag(name))
            return {
              error: notFound("policy_tag_not_found"),
              id: fallback,
              reason: "invalid_name",
            };
          const answer = await snapshot((db) =>
            getPolicyTag(db, allowed, { authorizer, principal, record }, name),
          );
          if (answer === null)
            return {
              error: notFound("policy_tag_not_found"),
              id: fallback,
              reason: "not_found",
            };
          // Roles are people's access, so an anonymous reader gets none. They
          // are decided after the snapshot gave its connection back.
          const readers =
            principal.kind === "anonymous"
              ? null
              : await rolesThatUnmask(
                  authorizer,
                  name,
                  rolesToAsk(name, (await deps.heldRoles?.()) ?? []),
                );
          return {
            answer: { ...answer, readers },
            id: fallback,
            dataset: null,
            rows: answer.carriers.length,
          };
        },
      );
    },

    getTerm: (principal, { name }) => {
      const fallback = named("term", name);
      return serve<TermAnswer>(principal, fallback, async (allowed) => {
        if (!validName(name, 200))
          return {
            error: notFound("term_not_found"),
            id: fallback,
            reason: "invalid_name",
          };
        return snapshot(async (db) => {
          const text = await metricText(db, allowed);
          const short = await shortTextFor(db, allowed);
          const anchor = (node: NodeRow) => anchorOf(node, text, short);
          const found = await resolve(db, allowed, name, "term");
          if (!("row" in found)) return unresolved(found, "term", fallback);
          const { row } = found;
          const attrs = nodeAttrs.parse(row.attrs);
          const metrics =
            row.kind === "term"
              ? await related(
                  db,
                  allowed,
                  row.id,
                  false,
                  ["related"],
                  ["metric"],
                )
              : await related(db, allowed, row.id, true, ["uses"], ["metric"]);
          const stamp = await catalogSync(db);
          const answer = termAnswer.parse({
            id: row.id,
            kind: row.kind,
            name: row.name,
            label: row.label,
            ...termTexts(row, attrs, text),
            aliases: attrs.aliases.map((alias) => text(alias, row.id)),
            domain: attrs.domain,
            labels: attrs.labels,
            related_metrics: metrics.map(anchor),
            from_template:
              row.template !== null || row.id.startsWith("template:"),
            catalog: stamp,
          });
          return { answer, id: row.id, dataset: row.dataset, rows: 1 };
        });
      });
    },

    traceLineage: (principal, input) => {
      const fallback = named("node", input.node);
      const refuse = (
        code: "invalid_depth" | "invalid_direction" | "invalid_level",
        detail: {
          field: string;
          value: string | number;
          rule: string;
          suggestion: string;
        },
      ): Settled<LineageAnswer> => ({
        error: new ServiceError(
          400,
          code,
          `The ${detail.field} was refused: ${detail.rule}.`,
          undefined,
          detail,
        ),
        id: fallback,
        reason: code,
      });
      return serve<LineageAnswer>(
        principal,
        fallback,
        async (allowed, record) => {
          // The input is checked before the graph is, so a refusal for it says
          // nothing about whether the node exists.
          const direction = DIRECTIONS.find((each) => each === input.direction);
          if (direction === undefined)
            return refuse("invalid_direction", {
              field: "direction",
              value: input.direction.slice(0, 40),
              rule: "direction is one of up, down or both",
              suggestion:
                "Use up for what a node comes from, down for what uses it, or both.",
            });
          const level = LEVELS.find((each) => each === input.level);
          if (level === undefined)
            return refuse("invalid_level", {
              field: "level",
              value: input.level.slice(0, 40),
              rule: "level is table or column",
              suggestion:
                "Use table for models and tables, column for columns and fields.",
            });
          const depth = input.depth ?? DEFAULT_DEPTH;
          if (!Number.isInteger(depth) || depth < 1 || depth > MAX_DEPTH)
            return refuse("invalid_depth", {
              field: "depth",
              value: Number.isFinite(depth) ? depth : String(depth),
              rule: `depth is a whole number from 1 to ${String(MAX_DEPTH)}`,
              suggestion: `Use a depth of ${String(MAX_DEPTH)} or less; the default is ${String(DEFAULT_DEPTH)}.`,
            });
          for (const [field, value] of [
            ["up_depth", input.up_depth],
            ["down_depth", input.down_depth],
          ] as const) {
            if (
              input.expanded &&
              value !== undefined &&
              (!Number.isInteger(value) || value < 0 || value > MAX_DEPTH)
            )
              return refuse("invalid_depth", {
                field,
                value: Number.isFinite(value) ? value : String(value),
                rule: `depth is a whole number from 0 to ${String(MAX_DEPTH)}`,
                suggestion:
                  "Use 0 to omit a direction, or a depth of 10 or less.",
              });
          }
          if (!validName(input.node, 300))
            return {
              error: notFound("node_not_found"),
              id: fallback,
              reason: "invalid_name",
            };
          return snapshot(async (db) => {
            const request = {
              node: input.node,
              direction,
              level,
              depth:
                input.expanded && input.compare !== undefined
                  ? MAX_DEPTH
                  : depth,
              include_metrics: input.include_metrics,
              up_depth:
                input.compare === undefined ? input.up_depth : MAX_DEPTH,
              down_depth:
                input.compare === undefined ? input.down_depth : MAX_DEPTH,
            };
            const caller = { authorizer, principal, record };
            const walked = input.expanded
              ? await expandedWalk(db, allowed, request, caller)
              : await walk(db, allowed, request, caller);
            if (walked === null)
              return {
                error: notFound("node_not_found"),
                id: fallback,
                reason: "not_found",
              };
            const catalog = await catalogSync(db);
            const root =
              walked.root ?? walked.nodes.find(({ id }) => id === input.node);
            const refreshNodes = root ? [...walked.nodes, root] : walked.nodes;
            const refresh = await dataFreshnessFor(db, principal, allowed, [
              ...new Set(
                refreshNodes
                  .filter((node) => hasDataFreshness(node.node_kind))
                  .map((node) => node.id),
              ),
            ]);
            for (const node of refreshNodes) {
              const evidence = refresh.get(node.id);
              if (evidence) node.data_freshness = evidence;
            }
            const shown = input.expanded
              ? walked
              : collapse(walked.nodes, walked.edges, input.node);
            const projectSource = deps.projectSource;
            if (
              projectSource !== undefined &&
              catalog.git_sha === projectSource.gitSha &&
              principal.kind === "person" &&
              !principal.impersonation &&
              !principal.observePreviewCatalog &&
              !principal.page_export &&
              (root?.node_kind === "dbt_model" ||
                root?.node_kind === "dbt_column")
            ) {
              const { rows } = await db.query<{ path: string | null }>(
                LINEAGE_STATEMENTS.sourceModel,
                [...allowed, root.id, root.node_kind === "dbt_column"],
              );
              const path = rows.length === 1 ? rows[0]?.path : null;
              if (path) {
                const url = modelSourceUrl(
                  projectSource.repository,
                  catalog.git_sha,
                  path,
                );
                if (url !== undefined) {
                  root.source_url = url;
                  const shownRoot = walked.nodes.find(
                    ({ id }) => id === root.id,
                  );
                  if (shownRoot !== undefined) shownRoot.source_url = url;
                }
              }
            }
            const answer = lineageAnswer.parse({
              node: input.node,
              direction,
              level,
              depth: request.depth,
              nodes: shown.nodes,
              edges: shown.edges,
              hidden_count: walked.hidden_count,
              truncated: walked.truncated,
              ...(walked.root !== undefined
                ? { root: walked.root, depth_limited: walked.depth_limited }
                : {}),
              catalog,
            });
            return {
              answer,
              id: input.node,
              dataset: null,
              rows: walked.nodes.length,
            };
          });
        },
      );
    },

    catalogSources: (principal, query = {}) =>
      serve(
        principal,
        "sources",
        (allowed) =>
          snapshot(async (db) => {
            const { rows } = await db.query<SourceRow>(SOURCES_STATEMENT, [
              ...allowed,
              SOURCE_LIMIT + 1,
            ]);
            const demo = principal.kind === "anonymous";
            const canReadHistory =
              !principal.impersonation &&
              (demo
                ? rows.length > 0 && deps.allowAnonymousModelPaths === true
                : (
                    await authorizer.authorize(principal, "read", [
                      { kind: "ops", id: "source_history", attr: {} },
                    ])
                  )[0] === true);
            // No dataset says who may see a source that never loaded: a person
            // who may read load history is told of it, and nobody else is.
            if (canReadHistory && principal.kind === "person") {
              const waiting = await db.query<SourceRow>(
                NEVER_LOADED_STATEMENT,
                [SOURCE_LIMIT + 1],
              );
              rows.push(...waiting.rows);
            }
            const hasDescription = rows.some(
              (row) =>
                row.source.description ||
                row.resource?.description ||
                row.raw_table?.description,
            );
            const text = hasDescription
              ? await shortTextFor(db, allowed)
              : () => "";
            const answer = groupSources(rows, text);
            for (const source of answer.sources)
              source.owner = sourceOwnerFor(principal, source.owner);
            const now = Date.now();
            const period = resolvePeriod(query, now);
            describeSchedules(answer, period.tz, now);
            if (canReadHistory)
              await addLoadHistory(
                db,
                answer,
                allowed[0].filter(
                  (name) => catalog.rowRules?.(name).length === 0,
                ),
                demo,
              );
            const countsSince = canReadHistory
              ? await addSourceActivity(
                  db,
                  answer,
                  allowed[0].filter(
                    (name) => catalog.rowRules?.(name).length === 0,
                  ),
                  demo,
                  period,
                  now,
                )
              : null;
            if (!demo)
              answer.can_start_run = await canStartRun(
                authorizer,
                principal,
                db,
              );
            if (answer.sources.length)
              answer.period = {
                since: new Date(period.since).toISOString(),
                until: new Date(period.until).toISOString(),
                tz: period.tz,
                generated_at: new Date(now).toISOString(),
                counts_since:
                  countsSince === null
                    ? null
                    : new Date(countsSince).toISOString(),
                days: period.days.map((day) => ({
                  date: day.date,
                  start: new Date(day.start).toISOString(),
                  end: new Date(day.end).toISOString(),
                })),
              };
            return {
              answer,
              id: "sources",
              dataset: null,
              rows: Math.min(rows.length, SOURCE_LIMIT),
            };
          }),
        "datasets",
      ),

    catalogSyncs: (principal, liveSyncNames) =>
      serve(
        principal,
        "syncs",
        async ([allowed]) => {
          const datasets = new Set(allowed);
          const entries = (deps.reverseEtl?.syncs ?? []).filter(
            (entry) =>
              entry.datasets.length > 0 &&
              entry.datasets.every((dataset) => datasets.has(dataset)),
          );
          let live: ReadonlySet<string> | undefined;
          if (
            principal.kind !== "anonymous" &&
            liveSyncNames !== undefined &&
            entries.some((entry) => !entry.example)
          ) {
            try {
              live = await liveSyncNames();
            } catch (error) {
              // No ops read permission: return only the catalog examples.
              if (!(
                error instanceof ServiceError &&
                error.status === 403 &&
                error.code === "forbidden"
              ))
                throw error;
            }
          }
          const syncs = entries
            .filter((entry) => entry.example || live?.has(entry.name))
            .map((entry) => ({
              ...entry,
              history: [...(entry.history ?? [])],
            }));
          const digest = deps.reverseEtl?.definitionDigest;
          if (digest && live?.size)
            await snapshot((db) => addDeliveryHistory(db, syncs, digest));
          return {
            answer: { syncs },
            id: "syncs",
            dataset: null,
            rows: syncs.length,
          };
        },
        "datasets",
      ),

    modelFolder: (principal, input) =>
      serve<ModelFolderAnswer>(
        principal,
        "models",
        (allowed) =>
          snapshot(async (db) => {
            const placed = await placedModels(db, principal, allowed);
            // modelFolder keeps a folder's README only where it shows the folder.
            const readmes =
              placed.models.length === 0
                ? new Map<string, FolderReadme>()
                : await modelFolderReadmes(
                    db,
                    input.offset === 0 ? input.path : null,
                  );
            const answer = modelFolder(
              placed.models,
              {
                ...input,
                unplaced: placed.unplaced,
                lastRunAt: placed.lastRunAt,
                readmes,
              },
              await catalogSync(db),
            );
            return {
              answer,
              id: "models",
              dataset: null,
              rows: answer.models.length,
            };
          }),
        "datasets",
      ),

    listModels: (principal, input) =>
      serve<ModelListAnswer>(
        principal,
        "models",
        (allowed) =>
          snapshot(async (db) => {
            const placed = await placedModels(db, principal, allowed);
            const answer = modelList(
              placed.models,
              input,
              await catalogSync(db),
            );
            return {
              answer,
              id: "models",
              dataset: null,
              rows: answer.models.length,
            };
          }),
        "datasets",
      ),

    modelPages: (principal, { name }) =>
      serve<ModelPagesAnswer>(
        principal,
        `dbt_model:${name}`,
        (allowed) =>
          snapshot(async (db) => {
            const id = `dbt_model:${name}`;
            const graph = await catalogGraph(db);
            const model = graph.visible(allowed).find((node) => node.id === id);
            if (model === undefined || model.hidden)
              return {
                error: notFound("node_not_found"),
                id,
                reason: "not_found",
              };
            const metrics = [
              ...(modelMetrics(graph, allowed).get(id) ?? []),
            ].flatMap((metric) =>
              metric.dataset === null
                ? []
                : [{ dataset: metric.dataset, metric: metric.name }],
            );
            const pages =
              deps.pages === undefined || metrics.length === 0
                ? []
                : await pagesNaming(
                    { pages: deps.pages, authorizer, catalog: deps.catalog },
                    principal,
                    metrics,
                  );
            return {
              answer: { pages },
              id,
              dataset: null,
              rows: pages.length,
            };
          }),
        "datasets",
      ),

    catalogTree: (principal, input) =>
      // The tree lists no reports, so report visibility must not gate this read.
      serve<CatalogTreeWithDates>(
        principal,
        "tree",
        (allowed) =>
          snapshot(async (db) => {
            const { rows } = await db.query<TreeRow>(TREE_STATEMENT, [
              ...allowed,
              TREE_LIMIT + 1,
            ]);
            const text = await metricText(db, allowed);
            const short = await shortTextFor(db, allowed);
            const answer: CatalogTreeWithDates = catalogTreeAnswer(
              rows,
              await catalogSync(db),
              text,
            );
            if (input?.value_dates) answer.value_dates = treeValueDates(rows);
            let shown = Math.min(rows.length, TREE_LIMIT);
            if (input?.include_models) {
              const offset = input.model_offset ?? 0;
              const { rows: models } = await db.query<TreeModelRow>(
                TREE_MODELS_STATEMENT,
                [...allowed, MODEL_PAGE_SIZE + 1, offset],
              );
              const canReadModelPaths =
                !principal.impersonation &&
                !principal.observePreviewCatalog &&
                !principal.page_export &&
                (principal.kind === "person" ||
                  (principal.kind === "anonymous" &&
                    deps.allowAnonymousModelPaths === true));
              answer.models = models.slice(0, MODEL_PAGE_SIZE).map((model) => {
                const attrs = nodeAttrs.parse(model.attrs);
                const projectPath =
                  canReadModelPaths && model.can_describe_all
                    ? modelProjectPath(attrs.path)
                    : undefined;
                return {
                  id: model.id,
                  name: model.name,
                  label: model.label,
                  layer: model.layer,
                  description: short(model.description, model.id) || null,
                  materialization: attrs.materialization,
                  from_template: model.template !== null,
                  ...(projectPath === undefined
                    ? {}
                    : { project_path: projectPath }),
                };
              });
              answer.next_model_offset =
                models.length > MODEL_PAGE_SIZE
                  ? offset + MODEL_PAGE_SIZE
                  : null;
              shown += answer.models.length;
            }
            return { answer, id: "tree", dataset: null, rows: shown };
          }),
        "datasets",
      ),
  };
  return service;
}
