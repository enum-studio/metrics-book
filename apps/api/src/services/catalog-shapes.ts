import { z } from "zod";
import { shownFlag } from "./lineage-untagged.js";
import { MASKS } from "./masking.js";
import { metricNotes } from "./record-shapes.js";

/**
 * Every kind of catalog node an anchor, a search hit or a lineage trace names:
 * the list catalog_node_kind_check holds, less `policy_tag`. A policy tag node
 * no dataset sees is never indexed or traced; callers read it only as a field's
 * tag note.
 */
export const NODE_KINDS = [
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
  "relationship",
  "term",
  "report",
] as const;

export const DIRECTIONS = ["up", "down", "both"] as const;
export const LEVELS = ["table", "column"] as const;
export const EDGE_LEVELS = LEVELS;

const valuesField = z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)?$/u);

/** A metric's resolved block of semantic/metric_values.yml; its fields reach AQL. */
export const metricValues = z.object({
  matures_after_days: z.number().int().min(0).max(730).default(0),
  date: valuesField.nullable(),
  freshness_date: valuesField.optional(),
  periods: z.array(z.string().regex(/^[1-9][0-9]*(d|m)$/u)),
  period: z.string(),
  compare: z.enum(["last_year", "previous_period", "none"]),
  grain: z.enum(["auto", "day", "week", "month"]),
  breakdowns: z.record(z.string(), valuesField),
  breakdown: z.string(),
});
export type MetricValues = z.infer<typeof metricValues>;

export const pageMetricDescriptor = z.object({
  label: z.string().nullable(),
  format: z.string().nullable(),
  tags: z.array(z.string()),
  values: metricValues.pick({ date: true }).nullable(),
  /**
   * What a table's row menu may lead to, read from the metric's definition.
   * `own`: one row's number is the metric filtered to that row, so its trend and
   * its split are of that number; false for a share of a total, a running total
   * and whatever the api cannot tell. `listed`: the number has rows to list.
   * Left out for a metric of no table, and where the definition is withheld from
   * the reader or could not be read: then neither is offered.
   */
  row: z.object({ own: z.boolean(), listed: z.boolean() }).optional(),
  /**
   * `row` is left out because the definition did not come in time. Reading the
   * page again asks again.
   */
  row_unread: z.literal(true).optional(),
});
export type PageMetricDescriptor = z.infer<typeof pageMetricDescriptor>;

/**
 * What a drawing is told of a metric, as a table column is: its name in full,
 * the short name where there is one, its first sentence in this reader's
 * words, its number format and the tags that say what kind of number it is.
 * Never the formula, the AQL, owners or policy tags.
 */
export const drawnMetric = z.object({
  label: z.string().nullable(),
  short_name: z.string().optional(),
  text: z.string(),
  format: z.string().nullable(),
  tags: z.array(z.string()),
});
export type DrawnMetric = z.infer<typeof drawnMetric>;
/** By `dataset.metric`. */
export type DrawnMetrics = Record<string, DrawnMetric>;

/** A name a page shows, explained: its governed label and one sentence. */
const nameDescription = z.object({
  label: z.string().nullable(),
  text: z.string(),
});
export type NameDescription = z.infer<typeof nameDescription>;
/** By `dataset.metric` and by `model.field`; a name without a text is left out. */
export const pageDescriptions = z.object({
  metrics: z.record(z.string(), nameDescription),
  dimensions: z.record(z.string(), nameDescription),
});
export type PageDescriptions = z.infer<typeof pageDescriptions>;

/**
 * What the catalog job writes into catalog_node.attrs (docs/decisions/catalog.md).
 * A key it leaves out reads as empty; a key of the wrong type is a broken
 * graph and fails the request loudly.
 */
/**
 * What a dbt model's manifest says about its contract with readers, recorded
 * by the catalog job. A catalog built before it leaves it out.
 */
export const modelManifest = z.object({
  access: z.enum(["public", "protected", "private"]).nullable(),
  contract_enforced: z.boolean(),
  version: z.string().nullable(),
  deprecation_date: z.string().nullable(),
  grain: z.string().nullable(),
  /**
   * The key the tests prove (G6): a primary_key constraint's columns, else the
   * one unique and not_null column, else a unique combination's columns.
   * Null without one, for a catalog built before it, or when the reader may
   * not see one of its columns.
   */
  primary_key: z.array(z.string()).nullable().default(null),
});
export type ModelManifest = z.infer<typeof modelManifest>;

export const nodeAttrs = z.object({
  manifest: modelManifest.nullable().default(null),
  path: z.string().nullable().default(null),
  /** The metric Definition line, or the first sentence for other nodes. */
  summary: z.string().nullable().default(null),
  aliases: z.array(z.string()).default([]),
  /** The name a metric has on tiles, chart labels and table headings. */
  short_name: z.string().nullable().default(null),
  group: z.string().nullable().default(null),
  /** On a term: the catalog folder it is listed in, never an access decision. */
  domain: z.string().nullable().default(null),
  definition_text: z.string().nullable().default(null),
  formula: z.string().nullable().default(null),
  /** The executable definition of a semantic field. */
  aql: z.string().nullable().default(null),
  /**
   * The names a dimension's definition reads, null where the sync cannot be
   * certain of them, and absent in an older runner's catalog (row_columns.py).
   */
  reads: z.array(z.string()).nullable().optional(),
  format: z.string().nullable().default(null),
  type: z.string().nullable().default(null),
  data_type: z.string().nullable().default(null),
  dlt_type: z.string().nullable().default(null),
  tags: z.array(z.string()).default([]),
  /** Labels organize and never decide access (docs/decisions/labels.md). */
  labels: z.array(z.string()).default([]),
  /** On a metric: the question it answers. */
  question: z.string().nullable().default(null),
  /** On a metric: the metrics to read instead, each with what it shows. */
  use_instead: z.string().nullable().default(null),
  /** The look-alikes a term is told apart from. */
  not_the_same_as: z.string().nullable().default(null),
  /** A dimension that is also a glossary term. */
  term: z.boolean().default(false),
  /**
   * On a dimension: whether a dataset's file declares it, not its model's. Read
   * as it is, so only an explicit false says the model's readers all own it.
   */
  defined_in_dataset: z.unknown().default(null),
  /** AML's display flag: kept out of lists of dimensions and models, not an access rule. */
  hidden: z.boolean().default(false),
  materialization: z.string().nullable().default(null),
  primary_key: z.boolean().default(false),
  /** The policy tags the node carries, sorted: a column's declared tags, or a
   * semantic field's own and those of the columns it references. */
  policy_tags: z.array(z.string()).default([]),
  /** Each tag the column declassifies, with the reason it gives. */
  declassified: z.record(z.string(), z.string()).default({}),
  /** True when a semantic field's references could not be resolved, so it
   * took every tag of its model's mart. */
  policy_tags_fallback: z.boolean().default(false),
  /** The tags whose mask cannot apply to the node's type; masking denies them. */
  policy_tags_unfit: z.array(z.string()).default([]),
  /**
   * The tags the catalog sync's lineage check says the node must carry and
   * does not declare, read as lineage-untagged.ts reads them: any shape is a
   * flag, so a malformed value still denies.
   */
  policy_tags_lineage_untagged: z.unknown().default(null),
  policy_tags_lineage: z.unknown().default(null),
  /** On a semantic model: each measure's policy tags, which have no node. */
  measure_policy_tags: z.record(z.string(), z.array(z.string())).default({}),
  /** On a semantic model: the names each measure's definition reads, as `reads`. */
  measure_reads: z
    .record(z.string(), z.array(z.string()).nullable())
    .default({}),
  /** On a semantic model: each measure's tags whose mask cannot apply to it. */
  measure_policy_tags_unfit: z
    .record(z.string(), z.array(z.string()))
    .default({}),
});
export type NodeAttrs = z.infer<typeof nodeAttrs>;
/** A short name is usable only when the reader can see its entire text. */
export const shortName = (
  { short_name }: Pick<NodeAttrs, "short_name">,
  id: string,
  text: (value: string | null, id: string) => string | null,
): { short_name?: string } =>
  short_name !== null && short_name === text(short_name, id)
    ? { short_name }
    : {};

/**
 * Whether one dataset's file declares this dimension. Every dataset that lists
 * the model sees it, and its description was written for that one dataset's
 * readers, so they get its summary alone. Only an explicit false says the
 * model declares it; anything else counts as declared by a dataset.
 */
export const isOneDatasetsDimension = (
  row: { kind: string },
  attrs: NodeAttrs,
): boolean => row.kind === "dimension" && attrs.defined_in_dataset !== false;

/**
 * The text a list shows a node by, before redaction: its summary, or its
 * description when it has none. One dataset's dimension has no such fallback.
 */
export const summaryOf = (
  row: { kind: string; description: string | null },
  attrs: NodeAttrs,
): string | null =>
  attrs.summary ??
  (isOneDatasetsDimension(row, attrs) ? null : row.description);

/**
 * What a field or column says beside its policy tags: whether they came from
 * the fallback for references that could not be resolved, which tags' masks
 * cannot apply to its type, which masking denies, and which tags the catalog
 * sync's lineage check says it must carry and does not declare, which every
 * data exit denies for everyone. Each is left out when it says nothing.
 */
export const policyTagState = {
  policy_tags_fallback: z.literal(true).optional(),
  policy_tags_unfit: z.array(z.string()).optional(),
  /** Locked for everyone until the project declares the tag in git. */
  policy_tags_lineage_untagged: z.array(shownFlag).optional(),
};

/** Dimensions may keep glossary prose in values; only metrics carry this block. */
export const metricNodeAttrs = nodeAttrs.extend({
  values: metricValues.nullable().default(null),
});

const timestamp = z.iso.datetime();

/**
 * A column policy tag a field or column carries, with the tag's description
 * from access/policy_tags.yml (null when the catalog has no such tag).
 */
const policyTagNoteBase = {
  name: z.string(),
  description: z.string().nullable(),
};
export const policyTagNote = z.discriminatedUnion("masked", [
  /** The caller sees the tag's real values. */
  z.object({ ...policyTagNoteBase, masked: z.literal(false) }).strict(),
  /** The caller gets `mask` instead of the value. */
  z
    .object({
      ...policyTagNoteBase,
      masked: z.literal(true),
      mask: z.enum(MASKS),
    })
    .strict(),
]);
export type PolicyTagNote = z.infer<typeof policyTagNote>;

export const catalogStamp = z.object({
  git_sha: z.string(),
  synced_at: timestamp,
});
export type CatalogStamp = z.infer<typeof catalogStamp>;

/** The run the marts were last published from, or null before the first publish. */
export const freshness = z
  .object({ run_id: z.uuid(), published_at: timestamp })
  .nullable();
export type Freshness = z.infer<typeof freshness>;

/** Evidence from the published build and the raw inputs it used. */
export const dataFreshness = z.object({
  transformed_at: timestamp.nullable(),
  inputs: z.array(
    z.object({
      node_id: z.string(),
      label: z.string(),
      loaded_at: timestamp.nullable(),
      source_updated_at: timestamp.nullable(),
      /**
       * When its source was last asked, given only where that brought no new
       * rows: later than `loaded_at`, or the only time. The input is up to
       * date as of then. Never on a frozen input.
       */
      checked_at: timestamp.optional(),
      /** Its source's pipeline.yml says it brings no new rows, such as a one-time copy: its age is no fault. */
      frozen: z.literal(true).optional(),
    }),
  ),
  complete: z.boolean(),
  /** At least one live input is left out of `inputs`, because the caller may not see it or the catalog hides it: never which, nor its date. */
  live_input_withheld: z.literal(true).optional(),
});
export type DataFreshness = z.infer<typeof dataFreshness>;

/** A small pointer to a node: enough to choose one, never the whole node. */
export const anchor = z.object({
  kind: z.enum(NODE_KINDS),
  id: z.string(),
  name: z.string(),
  summary: z.string().max(240),
  aliases: z.array(z.string()),
  /** The project's labels (labels.yml): they organize, never decide access. */
  labels: z.array(z.string()).optional(),
  from_template: z.boolean(),
});
export type Anchor = z.infer<typeof anchor>;

/**
 * What tells a metric or a term from its look-alikes, where an agent chooses
 * between them: a metric's "Use instead" section and a term's "Not the same as",
 * each left out when it has none.
 */
export const useInstead = z.string().optional();
export const notTheSameAs = z.string().optional();

const metricAnchor = anchor.extend({ label: z.string().nullable() });
const metricList = z.object({
  anchors: z.array(metricAnchor),
  truncated: z.boolean(),
});

export const metricPosition = z.object({
  incomplete: z.boolean().optional(),
  parent: z.string().nullable(),
  siblings: z.array(z.string()),
  children: z.array(
    z.object({
      dataset: z.string().optional(),
      metric: z.string(),
      sign: z.union([z.literal(1), z.literal(-1)]),
    }),
  ),
});
/**
 * How often the file defining a metric changed, and the latest change: a
 * commit subject people wrote, and its committer date.
 */
export const metricChanges = z.object({
  count: z.number().int().min(0),
  latest: z.object({ subject: z.string(), at: timestamp }).nullable(),
});
export type MetricChanges = z.infer<typeof metricChanges>;

export const metricDocumentation = z.object({
  dataset: z.string(),
  who_may_see: z.string(),
  where_it_sits: metricPosition.nullable(),
  documentation: z.record(z.string(), z.string()),
  moves_with: z.array(
    z.object({
      metric: z.string(),
      dataset: z.string(),
      label: z.string().nullable(),
      importance: z.enum(["critical", "high", "medium", "low"]),
      direction: z.enum(["same way", "opposite way", "either way"]),
      reason: z.string(),
    }),
  ),
  /**
   * The metrics its "Use instead" names, in the order written, each with what
   * that one shows. A catalog built before it leaves it out.
   */
  use_instead: z
    .array(
      z.object({
        metric: z.string(),
        dataset: z.string(),
        label: z.string().nullable(),
        reason: z.string(),
      }),
    )
    .optional(),
  /**
   * The owner access/domains.yml gives the dataset's domain, by the quality
   * score's rule for dataset ownership. A catalog built before it leaves it out.
   */
  technical_owner: z.string().nullable().optional(),
  /**
   * The git history of the AML file defining the metric, as mb build read it:
   * left out when git could not say (no repository, or a shallow clone).
   */
  changes: metricChanges.optional(),
});
export type MetricDocumentation = z.infer<typeof metricDocumentation>;

export const metricAnswer = z.object({
  who_may_see: z.string().nullable().optional(),
  where_it_sits: metricPosition.nullable().optional(),
  documentation: metricDocumentation.shape.documentation.optional(),
  moves_with: metricDocumentation.shape.moves_with.optional(),
  use_instead: metricDocumentation.shape.use_instead,
  built_from: metricList,
  used_by: metricList,
  mentions: metricList,
  mentioned_by: metricList,
  id: z.string(),
  name: z.string(),
  label: z.string().nullable(),
  summary: z.string().nullable(),
  definition: z.string().nullable(),
  /** The question it answers. */
  question: z.string().nullable(),
  formula: z.string().nullable(),
  /** The AML file recorded on the containing dataset. */
  defined_in: z.string().nullable().optional(),
  /** The AQL definition. */
  aql: z.string().nullable(),
  /**
   * Present, and true, only when the formula and AQL are withheld because
   * they name a metric, field or model this reader may not see.
   */
  definition_hidden: z.literal(true).optional(),
  dataset: z.string().nullable(),
  format: z.string().nullable(),
  /** AML has no owner field (docs/decisions/catalog.md). */
  owner: z.null(),
  demo_business_owner: z.string().optional(),
  tags: z.array(z.string()),
  /** The project's labels (labels.yml): they organize, never decide access. */
  labels: z.array(z.string()).optional(),
  /** The column policy tags the metric carries from every field it uses. */
  policy_tags: z.array(policyTagNote).optional(),
  /** True when this caller gets a mask for at least one of those tags. */
  masked: z.boolean().optional(),
  ...policyTagState,
  /** Optional on the wire: a deployment older than the Values page leaves it out. */
  values: metricValues.nullable().optional(),
  /**
   * The metric's own sum, product and ratio edges. An edge with a child this
   * reader may not see is one hidden child. Optional on the wire like values.
   */
  tree_edges: z
    .array(
      z.object({
        operator: z.enum(["sum", "product", "ratio"]),
        children: z.array(
          z.discriminatedUnion("visible", [
            z.object({
              visible: z.literal(true),
              dataset: z.string(),
              metric: z.string(),
              label: z.string().nullable(),
              date: z.string().nullable(),
              sign: z.union([z.literal(1), z.literal(-1)]),
            }),
            z.object({ visible: z.literal(false) }),
          ]),
        ),
      }),
    )
    .optional(),
  /** The guide pages naming the metric this reader may see, and its book area. */
  explained_in: z
    .object({
      guides: z.array(z.object({ path: z.string(), title: z.string() })),
      area: z.object({ name: z.string(), label: z.string() }).nullable(),
    })
    .optional(),
  /** The team of a `budget:<team>` tag. */
  budget_owner: z.string().nullable().optional(),
  /**
   * The hours an input may go without loading before the metric reads as
   * behind: the one rule page freshness judges by. Left out without
   * data_freshness.
   */
  freshness_target_hours: z.number().int().positive().optional(),
  /** The owner of the metric's dataset's domain in access/domains.yml. */
  technical_owner: z.string().nullable().optional(),
  /** The grain the metric's Values read at (metric_values.yml); left out for `auto`, which follows the period. */
  time_grain: z.enum(["day", "week", "month"]).optional(),
  /** The dataset date field the metric's Values read on (metric_values.yml). */
  time_column: z.string().nullable().optional(),
  /**
   * The breakdowns of the metric's Values block (metric_values.yml) this
   * reader may break it down by, each once, as `model.field`: none AML hides,
   * alone or by its model, and none whose mask for this reader would refuse
   * the breakdown. Left out without a Values block.
   */
  split_by: z.array(z.string()).optional(),
  /** What those fields are, by `model.field`; one without a description is left out. */
  split_by_descriptions: z.record(z.string(), nameDescription).optional(),
  /** The definition file's git history, subject and date only. */
  changes: metricChanges.optional(),
  /**
   * How many pages this reader may see name the metric, and how many reports
   * use it. The reports count stops at 50, as the reports list does. `apps`
   * names the apps whose file reads it, to a person's own browser session that
   * may open them, and is left out without one.
   */
  used_on: z
    .object({
      pages: z.number().int().min(0),
      reports: z.number().int().min(0),
      apps: z
        .array(z.object({ name: z.string(), label: z.string() }))
        .optional(),
    })
    .optional(),
  /** The latest results of the dbt tests on the marts the metric reads. */
  trust: z
    .object({
      tests: z.object({
        passing: z.number().int(),
        failing: z.number().int(),
        total: z.number().int(),
        last_run_at: z.string().nullable(),
      }),
    })
    .optional(),
  related_terms: z.array(anchor),
  reports: z.array(anchor.extend({ label: z.string().nullable().optional() })),
  lineage_summary: z.object({
    marts: z.array(anchor),
    root_columns: z.array(anchor),
    /** True when there were more than 10 of either. */
    truncated: z.boolean(),
  }),
  freshness,
  data_freshness: dataFreshness.optional(),
  from_template: z.boolean(),
  catalog: catalogStamp,
  ...metricNotes,
});
export type MetricAnswer = z.infer<typeof metricAnswer>;

const relationshipEnd = z.object({ model: z.string(), field: z.string() });

/**
 * One join of a dataset, as the ERD draws it and as an agent reads it before
 * it writes a query that joins. It is also what the catalog job writes into a
 * relationship node's attrs: the two ends in the order AML writes them.
 */
export const relationshipAnswer = z.object({
  from: relationshipEnd,
  to: relationshipEnd,
  cardinality: z.enum(["many_to_one", "one_to_one"]),
  active: z.boolean(),
  direction: z.enum(["two_way", "one_way"]),
});
export type RelationshipAnswer = z.infer<typeof relationshipAnswer>;

export const modelPair = z.tuple([z.string(), z.string()]);
/** What the catalog job says of a dataset's joins it keeps no relationship for. */
export const uncataloguedJoins = z.object({
  uncatalogued_joins: z.array(modelPair).nullable().default(null),
  /**
   * The pairs among them that interval joins (many_to_many) alone join, and
   * whether one is active. An older runner's catalog names none.
   */
  interval_joins: z
    .array(z.tuple([z.string(), z.string(), z.boolean()]))
    .default([]),
});
/**
 * Each of those joins on its own: the name of its Relationship block, by which
 * a metric switches it, null for an inline join, its models from and to, as AML
 * writes them, and whether it is active.
 */
const uncataloguedJoinState = z.object({
  name: z.string().nullable(),
  models: modelPair,
  active: z.boolean(),
});
export type UncataloguedJoinState = z.infer<typeof uncataloguedJoinState>;
/** Both markers, as the query service reads them: pairs missing is unread. */
export const uncataloguedMarkers = z.object({
  pairs: z
    .array(modelPair)
    .nullish()
    .transform((pairs) => pairs ?? undefined),
  states: z
    .array(uncataloguedJoinState)
    .nullish()
    .transform((states) => states ?? []),
});

/**
 * A field of a model, as the ERD lists it. `hidden` is AML's display flag: a
 * join key often has it, and a relationship may still join the field.
 */
export const modelField = z.object({
  primary_key: z.boolean(),
  name: z.string(),
  type: z.string().nullable(),
  label: z.string().nullable(),
  hidden: z.boolean(),
  policy_tags: z.array(policyTagNote).optional(),
  /** True when this caller gets a mask for at least one of the field's tags. */
  masked: z.boolean().optional(),
  /** What each stored value means (value_descriptions), for a field with none masked or row-ruled away. */
  value_descriptions: z.record(z.string(), z.string()).optional(),
  ...policyTagState,
});
export type ModelField = z.infer<typeof modelField>;

/** A model of a dataset with its fields: a table of the ERD. */
export const modelAnswer = anchor.extend({
  label: z.string().nullable(),
  fields: z.array(modelField),
  /** Each measure's policy tags; measures have no field of their own. */
  measure_policy_tags: z.record(z.string(), z.array(policyTagNote)).optional(),
  /** Each measure's tags whose mask cannot apply to it; masking denies them. */
  measure_policy_tags_unfit: z
    .record(z.string(), z.array(z.string()))
    .optional(),
});
export type ModelAnswer = z.infer<typeof modelAnswer>;

export const datasetAnswer = z.object({
  id: z.string(),
  name: z.string(),
  label: z.string().nullable(),
  description: z.string().nullable(),
  tags: z.array(z.string()),
  /** The project's labels (labels.yml): they organize, never decide access. */
  labels: z.array(z.string()).optional(),
  models: z.array(modelAnswer),
  relationships: z.array(relationshipAnswer),
  dimensions: z.array(
    anchor.extend({
      /** The description after `summary`, left out when that is all of it. */
      details: z.string().optional(),
    }),
  ),
  metrics: z.array(anchor.extend({ use_instead: useInstead })),
  /** Distinct dates from the complete visible metric list. Omitted when a detail read is needed. */
  period_dimensions: z.array(valuesField).optional(),
  marts: z.array(z.object({ id: z.string(), name: z.string(), freshness })),
  data_freshness: dataFreshness.optional(),
  /** True when a list was cut at its limit. */
  truncated: z.boolean(),
  from_template: z.boolean(),
  catalog: catalogStamp,
});
export type DatasetAnswer = z.infer<typeof datasetAnswer>;

export const termAnswer = z.object({
  id: z.string(),
  kind: z.enum(["term", "dimension"]),
  name: z.string(),
  label: z.string().nullable(),
  summary: z.string().nullable(),
  definition: z.string().nullable(),
  aliases: z.array(z.string()),
  /**
   * The catalog folder the term is listed in, spelled as a metric's domain: tag
   * (`sales.orders`), or null. It organizes and never decides access.
   */
  domain: z.string().nullable().optional(),
  /** The project's labels (labels.yml): they organize, never decide access. */
  labels: z.array(z.string()).optional(),
  related_metrics: z.array(anchor),
  from_template: z.boolean(),
  catalog: catalogStamp,
});
export type TermAnswer = z.infer<typeof termAnswer>;

export const lineageColumn = anchor
  .pick({ id: true, name: true, kind: true })
  .extend({
    description: z.string().nullable().optional(),
    data_type: z.string().nullable().optional(),
    primary_key: z.boolean().optional(),
    policy_tags: z.array(policyTagNote).optional(),
    /** True when this caller gets a mask for at least one of the column's tags. */
    masked: z.boolean().optional(),
    ...policyTagState,
  });

export const lineageNode = z.object({
  kind: z.literal("node"),
  id: z.string(),
  node_kind: z.enum(NODE_KINDS),
  layer: z.string(),
  name: z.string(),
  label: z.string().nullable(),
  description: z.string().nullable().optional(),
  materialization: z.string().nullable().optional(),
  /** The project's labels (labels.yml): they organize, never decide access. */
  labels: z.array(z.string()).optional(),
  /** An authorized link to the requested model's exact committed SQL source. */
  source_url: z.url().optional(),
  dataset: z.string().nullable().optional(),
  datasets: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        label: z.string().nullable(),
      }),
    )
    .optional(),
  /** The requested dbt model's access, contract, version, deprecation and grain. */
  manifest: modelManifest.optional(),
  /** Full published documentation of the requested dbt model. */
  documentation: z.string().nullable().optional(),
  /** Visible, non-hidden fields of the requested model only. */
  columns: z.array(lineageColumn).optional(),
  columns_truncated: z.boolean().optional(),
  data_freshness: dataFreshness.optional(),
  /** The tags of a column node, shown to whoever may see the node. */
  policy_tags: z.array(policyTagNote).optional(),
  /** True when this caller gets a mask for at least one of the node's tags. */
  masked: z.boolean().optional(),
  ...policyTagState,
  /** Steps from the node asked for. */
  depth: z.number().int(),
  from_template: z.boolean(),
  /** What the node is in, named by its `contains` edge; null when it is in nothing. */
  table: z.object({ id: z.string(), name: z.string() }).nullable(),
});
export type LineageNode = z.infer<typeof lineageNode>;

/** Nodes on one path, each with one parent and one child, shown as one. `first` is the upstream end. */
export const lineageGroup = z.object({
  kind: z.literal("group"),
  id: z.string(),
  members: z.array(lineageNode),
  first: z.string(),
  last: z.string(),
});
export type LineageGroup = z.infer<typeof lineageGroup>;

export const lineageEdge = z.object({
  child_id: z.string(),
  parent_id: z.string(),
  level: z.enum(EDGE_LEVELS),
  edge_type: z.string(),
});
export type LineageEdge = z.infer<typeof lineageEdge>;

export const lineageAnswer = z.object({
  node: z.string(),
  direction: z.enum(DIRECTIONS),
  level: z.enum(LEVELS),
  depth: z.number().int(),
  nodes: z.array(z.union([lineageNode, lineageGroup])),
  edges: z.array(lineageEdge),
  /** Nodes next to the walk that the caller may not see; the only count of them. */
  hidden_count: z.number().int().nonnegative(),
  /** True when the walk reached more nodes than the limit. */
  truncated: z.boolean(),
  /** Expanded views retain the model metadata when the plotted roots are its columns. */
  root: lineageNode.optional(),
  depth_limited: z.boolean().optional(),
  catalog: catalogStamp,
});
export type LineageAnswer = z.infer<typeof lineageAnswer>;

export const lineageInput = z.object({
  node: z.string(),
  direction: z.string(),
  level: z.string(),
  depth: z.number().optional(),
  up_depth: z.number().optional(),
  down_depth: z.number().optional(),
  expanded: z.boolean().optional(),
  include_metrics: z.boolean().optional(),
  compare: z.string().optional(),
});
export type LineageInput = z.infer<typeof lineageInput>;
