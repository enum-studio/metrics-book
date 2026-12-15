import { z } from "zod";
import type { Authorizer } from "../access/authorize.js";
import {
  decideTags,
  maskingAudit,
  POLICY_TAG_PATTERN,
  type MaskingAudit,
} from "../access/policy-tags.js";
import type { Principal } from "../access/principal.js";
import {
  catalogStamp,
  nodeAttrs,
  type NodeAttrs,
  NODE_KINDS,
} from "./catalog-shapes.js";
import { catalogSync, type Queryable } from "./freshness.js";
import { lineageFlags } from "./lineage-untagged.js";
import { AGGREGATES, MASKS, tagPolicy, type TagPolicy } from "./masking.js";
import { catalogNames, type CatalogNames } from "./catalog-names.js";
import { technicalOwnerFor } from "./metric-facts.js";
import { metricText } from "./metric-text.js";
import type { CatalogVisibility } from "./visibility.js";

/**
 * The project's policy tags as a reader looks them up: what each one hides,
 * where it sits and who sees through it. Every tag is declared in git
 * (access/policy_tags.yml) and published as a `policy_tag` node; this only
 * reads. A tag's own words are governance text, shown to whoever reads the
 * catalog, as they are beside every field that carries it. What carries a
 * tag follows the catalog's own visibility: a hidden column, field, model or
 * dataset is neither counted nor named, in the list or on a tag's page.
 */

/** Most tagged nodes one read counts; past it the answer says it was cut. */
export const CARRIER_READ_LIMIT = 5000;
/** Most carriers, declassified columns and problems one answer lists, each. */
export const CARRIER_LIST_LIMIT = 500;
/** Most roles one answer asks Cerbos about. */
export const ROLE_LIMIT = 100;
/** Roles asked at once: Cerbos keeps a few checks in flight and queues the rest. */
const ROLE_BATCH = 4;

/** Every statement that reads a carrier or its parent holds the catalog's VISIBLE rule. */
export const POLICY_TAG_STATEMENTS = {
  // The declared tags. A tag's words are shown to whoever reads the catalog,
  // as TAG_POLICIES_STATEMENT already shows them beside a field.
  declared:
    "select name, description, attrs from catalog_node where kind = 'policy_tag' order by name",
  // $3 limit. Every visible node a tag says something about, with only the
  // attrs that say it: a column, a field or a metric, and a semantic model
  // for its measures, which have no node.
  carriers: `select id, kind, layer, name, label, dataset, datasets,
        jsonb_strip_nulls(jsonb_build_object(
          'policy_tags', attrs->'policy_tags',
          'declassified', attrs->'declassified',
          'policy_tags_fallback', attrs->'policy_tags_fallback',
          'policy_tags_unfit', attrs->'policy_tags_unfit',
          'policy_tags_lineage_untagged', attrs->'policy_tags_lineage_untagged',
          'policy_tags_lineage', attrs->'policy_tags_lineage',
          'measure_policy_tags', attrs->'measure_policy_tags',
          'measure_policy_tags_unfit', attrs->'measure_policy_tags_unfit')) as attrs
      from catalog_node
     where ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[]))
       and id not like 'template:%'
       and not (attrs @> '{"hidden": true}'::jsonb)
       and ((kind in ('raw_column', 'dbt_column', 'dimension', 'metric')
             and attrs ?| array['policy_tags', 'declassified', 'policy_tags_lineage_untagged'])
            or (kind = 'model' and attrs ? 'measure_policy_tags'))
     order by id
     limit $3`,
  // $3 column and field ids: the visible table or model that holds each.
  parents: `select e.child_id, n.id, n.kind, n.layer, n.name, n.label
      from catalog_edge e
      join catalog_node n on n.id = e.parent_id
     where e.child_id = any($3::text[]) and e.edge_type = 'contains'
       and kind in ('raw_table', 'dbt_model', 'model')
       and ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[]))
       and not (attrs @> '{"hidden": true}'::jsonb)
     order by e.child_id, n.id`,
  // The visible datasets a metric is grouped under.
  datasets: `select id, layer, name, label
      from catalog_node
     where ((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
       and not (kind = 'report' and id <> all($2::text[]))
       and kind = 'dataset' and id not like 'template:%'
     order by id`,
};

/** The statements the kept catalog graph answers: they read the catalog alone. */
export const KEPT_POLICY_TAG_STATEMENTS: readonly string[] = Object.values(
  POLICY_TAG_STATEMENTS,
);

export const CARRIER_KINDS = [
  "raw_column",
  "dbt_column",
  "dimension",
  "measure",
  "metric",
] as const;

const carrier = z.object({
  kind: z.enum(CARRIER_KINDS),
  /** The catalog node, for its lineage; null for a measure, which has none. */
  id: z.string().nullable(),
  name: z.string(),
  label: z.string().nullable(),
  /** What holds it: a raw table, a dbt model, a semantic model or a metric's dataset. */
  parent: z.object({
    id: z.string(),
    kind: z.enum(NODE_KINDS),
    layer: z.string(),
    name: z.string(),
    label: z.string().nullable(),
  }),
  /** The datasets you may describe that read it. */
  datasets: z.array(z.string()),
});
export type PolicyTagCarrier = z.infer<typeof carrier>;

export const PROBLEM_CODES = [
  "policy_tags.lineage_untagged",
  "policy_tags_fallback",
  "policy_tags_unfit",
] as const;
const problem = carrier.extend({
  /**
   * The catalog flag: an upstream column's tag this one does not declare
   * (denied for everyone), a field that took every tag of its model because
   * its references could not be read, or a mask that does not fit the type
   * (denied for whoever does not see the real value).
   */
  code: z.enum(PROBLEM_CODES),
  tags: z.array(z.string()),
  /** The upstream column that carries the tag, when you may see it. */
  origin: z.string().nullable(),
  suggestion: z.string(),
});
export type PolicyTagProblem = z.infer<typeof problem>;

const counts = z.object({
  columns: z.number().int().nonnegative(),
  fields: z.number().int().nonnegative(),
  metrics: z.number().int().nonnegative(),
});
const summary = z.object({
  name: z.string().regex(POLICY_TAG_PATTERN),
  description: z.string().nullable(),
  /** What a reader who does not see the real value gets instead. */
  mask: z.enum(MASKS),
  /** The step the `round` mask rounds down to, else null. */
  round_step: z.string().nullable(),
  /** What a total over a masked column may still do. */
  aggregates: z.enum(AGGREGATES),
  /** True when you get the mask; false when you see the real value. */
  masked: z.boolean(),
  /** The columns, dataset fields and metrics you may see that carry it. */
  counts,
  declassified_count: z.number().int().nonnegative(),
  problem_count: z.number().int().nonnegative(),
});
export const policyTagsAnswer = z.object({
  policy_tags: z.array(summary),
  problems: z.array(problem),
  /** True when a list or a count was cut at its limit. */
  truncated: z.boolean(),
  catalog: catalogStamp,
});
export type PolicyTagsAnswer = z.infer<typeof policyTagsAnswer>;

export const policyTagAnswer = summary.extend({
  applies_when: z.string().nullable(),
  examples: z.array(z.string()),
  not_examples: z.array(z.string()),
  /**
   * Who looks after the tag; null without one and for an anonymous reader. An
   * email crosses only a person's own browser session and mb.
   */
  owner: z.string().nullable(),
  carriers: z.array(carrier),
  declassified: z.array(carrier.extend({ reason: z.string() })),
  problems: z.array(problem),
  /**
   * The roles that see the real value by themselves, each decided by Cerbos;
   * null for an anonymous reader.
   */
  readers: z
    .object({ roles: z.array(z.string()), truncated: z.boolean() })
    .nullable(),
  truncated: z.boolean(),
  catalog: catalogStamp,
});
export type PolicyTagAnswer = z.infer<typeof policyTagAnswer>;

export const validPolicyTag = (name: string) => POLICY_TAG_PATTERN.test(name);

type DeclaredRow = { name: string; description: string | null; attrs: unknown };
type CarrierRow = {
  id: string;
  kind: string;
  layer: string;
  name: string;
  label: string | null;
  dataset: string | null;
  datasets: string[];
  attrs: unknown;
};
type ParentRow = Omit<PolicyTagCarrier["parent"], "kind"> & {
  child_id: string;
  kind: string;
};

/** One column, field, measure or metric and all its tags say about it. */
type Tagged = {
  carrier: PolicyTagCarrier;
  tags: readonly string[];
  declassified: Readonly<Record<string, string>>;
  problems: PolicyTagProblem[];
};

const FALLBACK_SUGGESTION =
  "Write the field's definition so that every reference names a column of its model or a field, then run mb check. Until then it carries every tag of its model.";
const unfitSuggestion = (tags: readonly string[]) =>
  `Give ${tags.join(", ")} a mask that fits any type (sha256, null, constant or deny), or change the column's type. Until then the value is blocked for anyone who does not see it in the clear.`;
/** Given in place of a suggestion that would name something the caller may not see. */
const hiddenOrigin = (tag: string) =>
  `This column is built from one that carries ${tag} and is not shown to you here. The project's own check names it: declare the tag on this column, or declassify it with a reason.`;
/** Given in place of a reason that would. */
const HIDDEN_REASON =
  "The reason names something you may not see, so it is left out.";

type Text = Awaited<ReturnType<typeof metricText>>;

/** What the catalog flagged on one node, each with the suggestion it carries. */
function problemsOf(
  at: PolicyTagCarrier,
  attrs: Pick<
    NodeAttrs,
    | "policy_tags"
    | "policy_tags_fallback"
    | "policy_tags_unfit"
    | "policy_tags_lineage_untagged"
    | "policy_tags_lineage"
  >,
  names: CatalogNames,
): PolicyTagProblem[] {
  const found: PolicyTagProblem[] = lineageFlags(
    "",
    attrs.policy_tags_lineage_untagged,
    attrs.policy_tags_lineage,
  ).map((flag) => {
    // A column may be visible while what it reads is not, or is a relation the
    // catalog does not know: the flag then keeps its tag and drops the names.
    const origin = names.shows(flag.origin) ? flag.origin : null;
    const suggestion =
      (origin !== null || !flag.suggestion.includes(flag.origin)) &&
      !names.namesHidden(flag.suggestion);
    return {
      ...at,
      code: "policy_tags.lineage_untagged",
      tags: [flag.tag],
      origin,
      suggestion: suggestion ? flag.suggestion : hiddenOrigin(flag.tag),
    };
  });
  if (attrs.policy_tags_fallback && attrs.policy_tags.length > 0)
    found.push({
      ...at,
      code: "policy_tags_fallback",
      tags: [...attrs.policy_tags],
      origin: null,
      suggestion: FALLBACK_SUGGESTION,
    });
  if (attrs.policy_tags_unfit.length > 0)
    found.push({
      ...at,
      code: "policy_tags_unfit",
      tags: [...attrs.policy_tags_unfit],
      origin: null,
      suggestion: unfitSuggestion(attrs.policy_tags_unfit),
    });
  return found;
}

/**
 * Everything the caller may see that a policy tag says something about. The
 * list, a tag's page and every count come from this one read, so they agree.
 * A column or field whose table or model the caller may not see is left out.
 */
async function visibleTagged(
  db: Queryable,
  allowed: CatalogVisibility,
  text: Text,
  names: CatalogNames,
): Promise<{ tagged: Tagged[]; truncated: boolean }> {
  const { rows } = await db.query<CarrierRow>(POLICY_TAG_STATEMENTS.carriers, [
    ...allowed,
    CARRIER_READ_LIMIT + 1,
  ]);
  const nodes = rows.slice(0, CARRIER_READ_LIMIT);
  if (nodes.length === 0) return { tagged: [], truncated: false };
  const held = nodes.filter(
    (node) => node.kind !== "metric" && node.kind !== "model",
  );
  const parents = new Map<string, PolicyTagCarrier["parent"]>();
  if (held.length > 0)
    for (const { child_id, ...parent } of (
      await db.query<ParentRow>(POLICY_TAG_STATEMENTS.parents, [
        ...allowed,
        held.map((node) => node.id),
      ])
    ).rows)
      if (!parents.has(child_id))
        parents.set(child_id, parent as PolicyTagCarrier["parent"]);
  if (nodes.some((node) => node.kind === "metric"))
    for (const dataset of (
      await db.query<Omit<ParentRow, "child_id" | "kind">>(
        POLICY_TAG_STATEMENTS.datasets,
        [...allowed],
      )
    ).rows)
      parents.set(`dataset:${dataset.name}`, { ...dataset, kind: "dataset" });
  const describable = new Set(allowed[0]);
  const tagged: Tagged[] = [];
  for (const node of nodes) {
    const attrs = nodeAttrs.parse(node.attrs);
    const datasets = node.datasets
      .filter((name) => describable.has(name))
      .sort();
    if (node.kind === "model") {
      const { id, kind, layer, name, label } = node;
      for (const [measure, tags] of Object.entries(attrs.measure_policy_tags)) {
        const unfit = attrs.measure_policy_tags_unfit[measure] ?? [];
        if (tags.length === 0 && unfit.length === 0) continue;
        const at: PolicyTagCarrier = {
          kind: "measure",
          id: null,
          name: measure,
          label: null,
          parent: { id, kind, layer, name, label },
          datasets,
        };
        tagged.push({
          carrier: at,
          tags,
          declassified: {},
          problems: problemsOf(
            at,
            {
              policy_tags: tags,
              policy_tags_fallback: false,
              policy_tags_unfit: unfit,
              policy_tags_lineage_untagged: null,
              policy_tags_lineage: null,
            },
            names,
          ),
        });
      }
      continue;
    }
    const parent = parents.get(
      node.kind === "metric" ? `dataset:${node.dataset ?? ""}` : node.id,
    );
    if (parent === undefined) continue;
    const at: PolicyTagCarrier = {
      kind: node.kind as PolicyTagCarrier["kind"],
      id: node.id,
      name: node.name,
      label: node.label,
      parent,
      datasets,
    };
    tagged.push({
      carrier: at,
      tags: attrs.policy_tags,
      declassified: Object.fromEntries(
        Object.entries(attrs.declassified).map(([tag, reason]) => [
          tag,
          names.namesHidden(reason)
            ? HIDDEN_REASON
            : (text(reason, node.id) ?? ""),
        ]),
      ),
      problems: problemsOf(at, attrs, names),
    });
  }
  const order = (one: Tagged) =>
    CARRIER_KINDS.indexOf(one.carrier.kind).toString();
  const key = (one: Tagged) =>
    [order(one), one.carrier.parent.name, one.carrier.name].join("\u0000");
  tagged.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  return { tagged, truncated: rows.length > CARRIER_READ_LIMIT };
}

const COUNTED = {
  raw_column: "columns",
  dbt_column: "columns",
  dimension: "fields",
  measure: "fields",
  metric: "metrics",
} as const satisfies Record<
  PolicyTagCarrier["kind"],
  keyof z.infer<typeof counts>
>;

function summaryOf(
  policy: TagPolicy,
  masked: boolean,
  tagged: readonly Tagged[],
) {
  const total = { columns: 0, fields: 0, metrics: 0 };
  let declassified = 0;
  let problems = 0;
  for (const one of tagged) {
    if (one.tags.includes(policy.tag)) total[COUNTED[one.carrier.kind]]++;
    if (Object.hasOwn(one.declassified, policy.tag)) declassified++;
    problems += one.problems.filter((each) =>
      each.tags.includes(policy.tag),
    ).length;
  }
  return {
    name: policy.tag,
    description: policy.description,
    mask: policy.mask,
    round_step: policy.roundStep?.toString() ?? null,
    aggregates: policy.aggregates,
    masked,
    counts: total,
    declassified_count: declassified,
    problem_count: problems,
  };
}

/** Who is asking; `record` gets the decided tags for the request's audit row. */
type Caller = {
  authorizer: Authorizer;
  principal: Principal;
  record: (masking: MaskingAudit) => void;
};

const policyOf = (row: DeclaredRow) =>
  tagPolicy(row.name, row.description, row.attrs);

export async function listPolicyTags(
  db: Queryable,
  allowed: CatalogVisibility,
  caller: Caller,
): Promise<PolicyTagsAnswer> {
  const { rows } = await db.query<DeclaredRow>(POLICY_TAG_STATEMENTS.declared);
  const names = rows.map((row) => row.name);
  const decision = await decideTags(caller.authorizer, caller.principal, names);
  if (names.length > 0) caller.record(maskingAudit(decision));
  const { tagged, truncated } = await visibleTagged(
    db,
    allowed,
    await metricText(db, allowed),
    await catalogNames(db, allowed),
  );
  const problems = tagged.flatMap((one) => one.problems);
  return policyTagsAnswer.parse({
    policy_tags: rows.map((row) =>
      summaryOf(policyOf(row), !decision.unmasked.has(row.name), tagged),
    ),
    problems: problems.slice(0, CARRIER_LIST_LIMIT),
    truncated: truncated || problems.length > CARRIER_LIST_LIMIT,
    catalog: await catalogSync(db),
  });
}

const words = z.array(z.string()).catch([]);
const optionalText = z.string().min(1).nullable().catch(null);

/**
 * One tag and where it sits, or null when the project declares no such tag.
 * Its `readers` are the catalog service's to add, outside the snapshot.
 */
export async function getPolicyTag(
  db: Queryable,
  allowed: CatalogVisibility,
  caller: Caller,
  name: string,
): Promise<PolicyTagAnswer | null> {
  const row = (
    await db.query<DeclaredRow>(POLICY_TAG_STATEMENTS.declared)
  ).rows.find((each) => each.name === name);
  if (row === undefined) return null;
  const decision = await decideTags(caller.authorizer, caller.principal, [
    name,
  ]);
  caller.record(maskingAudit(decision));
  const { tagged, truncated } = await visibleTagged(
    db,
    allowed,
    await metricText(db, allowed),
    await catalogNames(db, allowed),
  );
  const attrs =
    row.attrs !== null && typeof row.attrs === "object"
      ? (row.attrs as Record<string, unknown>)
      : {};
  const carriers = tagged.filter((one) => one.tags.includes(name));
  const declassified = tagged.filter((one) =>
    Object.hasOwn(one.declassified, name),
  );
  const problems = tagged.flatMap((one) =>
    one.problems.filter((each) => each.tags.includes(name)),
  );
  const anonymous = caller.principal.kind === "anonymous";
  return policyTagAnswer.parse({
    ...summaryOf(policyOf(row), !decision.unmasked.has(name), tagged),
    applies_when: optionalText.parse(attrs.applies_when),
    examples: words.parse(attrs.examples),
    not_examples: words.parse(attrs.not_examples),
    owner: anonymous
      ? null
      : (technicalOwnerFor(caller.principal, optionalText.parse(attrs.owner)) ??
        null),
    carriers: carriers.slice(0, CARRIER_LIST_LIMIT).map((one) => one.carrier),
    declassified: declassified.slice(0, CARRIER_LIST_LIMIT).map((one) => ({
      ...one.carrier,
      reason: one.declassified[name] ?? "",
    })),
    problems: problems.slice(0, CARRIER_LIST_LIMIT),
    readers: null,
    truncated:
      truncated ||
      [carriers, declassified, problems].some(
        (list) => list.length > CARRIER_LIST_LIMIT,
      ),
    catalog: await catalogSync(db),
  });
}

/**
 * Which of `roles` sees a tag's real value by itself: Cerbos decides each as a
 * person who holds that role, no other and no attribute. So the policy stays
 * the only answer to who unmasks, and a rule that grants a tag by an attribute
 * names no role here; the people read (services/admin-people.ts) covers it.
 */
export async function rolesThatUnmask(
  authorizer: Authorizer,
  tag: string,
  roles: readonly string[],
): Promise<{ roles: string[]; truncated: boolean }> {
  const all = [...new Set(roles)].sort();
  const asked = all.slice(0, ROLE_LIMIT);
  const found: string[] = [];
  for (let start = 0; start < asked.length; start += ROLE_BATCH) {
    const batch = asked.slice(start, start + ROLE_BATCH);
    const allowed = await Promise.all(
      batch.map((role) => unmasks(authorizer, tag, { roles: [role] })),
    );
    found.push(...batch.filter((_, index) => allowed[index] === true));
  }
  return { roles: found, truncated: all.length > ROLE_LIMIT };
}

/** Whether someone with these roles and attributes sees the tag's real value. */
export async function unmasks(
  authorizer: Authorizer,
  tag: string,
  grant: {
    kind?: "person" | "service_account";
    roles: string[];
    attributes?: Record<string, string[]>;
  },
): Promise<boolean> {
  if (grant.roles.length === 0) return false;
  const decision = await decideTags(
    authorizer,
    {
      kind: grant.kind ?? "person",
      id: "policy-tag-readers",
      roles: grant.roles,
      attributes: grant.attributes ?? {},
      via: "api",
      client_id: null,
    },
    [tag],
  );
  return decision.unmasked.has(tag);
}

/** The roles a tag's page asks about: every role someone holds now, and the ones the shipped policy reads. */
export const rolesToAsk = (tag: string, held: readonly string[]) => [
  "admin",
  `${tag}_reader`,
  ...held,
];
