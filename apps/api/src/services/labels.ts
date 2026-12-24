import type pg from "pg";
import { z } from "zod";
import type { Authorizer } from "../access/authorize.js";
import { LABEL_NAME } from "../access/labels.js";
import {
  pageResourcesOf,
  recordTypeResource,
  type PageCatalog,
} from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { authorizedAlertSource } from "./alert-source.js";
import {
  catalogStamp,
  isOneDatasetsDimension,
  NODE_KINDS,
  nodeAttrs,
} from "./catalog-shapes.js";
import { catalogSync, type Queryable } from "./freshness.js";
import { shortTextFor } from "./metric-text.js";
import type { ReverseEtlCatalog } from "./pipeline-catalog.js";
import { type DatasetCatalog } from "./query.js";
import { ServiceError } from "./service-error.js";
import { recordDatasets } from "./records.js";
import {
  authorizeEach,
  authorizeInChunks,
  visibleDatasets,
  entitiesOf,
  mayRunEach,
} from "./visibility.js";

/**
 * Labels organize and never decide access (docs/decisions/labels.md). These
 * reads count and name only what the caller may already see: catalog nodes
 * through the catalog's own visibility, pages through Cerbos's view decision,
 * and syncs, alerts, actions and record types each through the rule that
 * already shows them, so a hidden resource is neither counted nor named.
 */

/** Most resources one label answer lists; the answer says when it cut. */
export const LABEL_RESOURCE_LIMIT = 200;

const VISIBLE_LABELLED = `((datasets && $1::text[] or (kind = 'term' and datasets = '{}') or id like 'template:%') and (kind not in ('metric', 'dataset', 'relationship') or dataset = any($1::text[]) or id like 'template:%'))
            and not (kind = 'report' and id <> all($2::text[]))
            and id not like 'template:%' and attrs->>'searchable' is distinct from 'false'
            and jsonb_typeof(attrs->'labels') = 'array'`;

/** Every statement that reads catalog_node holds the catalog's VISIBLE rule. */
export const LABEL_STATEMENTS = {
  declared: `select name, description, applies_when, color, template
  from catalog_label order by name`,
  // Each visible node is read once and counted under each label it carries.
  // A node whose labels are not a list is skipped before the set-returning
  // function sees it.
  list: `select each.label_name as name, kind, count(distinct id)::int as n
  from catalog_node,
       jsonb_array_elements_text(
         case when jsonb_typeof(attrs->'labels') = 'array' then attrs->'labels' else '[]'::jsonb end
       ) as each(label_name)
 where ${VISIBLE_LABELLED}
 group by each.label_name, kind`,
  one: `select name, description, applies_when, color, template
  from catalog_label where name = $1`,
  // $3 the label, $4 limit.
  resources: `select id, kind, name, label, description, attrs
  from catalog_node
 where ${VISIBLE_LABELLED} and attrs->'labels' ? $3
 order by kind, id
 limit $4`,
};

/** The kinds that are not catalog nodes: each is decided by its own existing rule. */
const OTHER_KINDS = ["page", "sync", "alert", "action", "record_type"] as const;
const RESOURCE_KINDS = [...NODE_KINDS, ...OTHER_KINDS] as const;
const declared = z.object({
  name: z.string().regex(LABEL_NAME),
  description: z.string(),
  applies_when: z.string(),
  color: z.string().nullable(),
  template: z.string().nullable(),
});
type DeclaredRow = z.input<typeof declared>;
export const labelSummary = declared.extend({
  /** Resources the caller may see that carry the label, by kind. */
  counts: z.partialRecord(z.enum(RESOURCE_KINDS), z.number().int()),
});
export const labelsAnswer = z.object({
  labels: z.array(labelSummary),
  catalog: catalogStamp,
});
export const labelResource = z.object({
  kind: z.enum(RESOURCE_KINDS),
  id: z.string(),
  name: z.string(),
  label: z.string().nullable(),
  summary: z.string().max(240).nullable(),
});
export const labelAnswer = declared.extend({
  resources: z.array(labelResource),
  /** True when more than LABEL_RESOURCE_LIMIT resources carry the label. */
  truncated: z.boolean(),
  catalog: catalogStamp,
});
export type LabelsAnswer = z.infer<typeof labelsAnswer>;
export type LabelAnswer = z.infer<typeof labelAnswer>;
export const validLabel = (name: string) => LABEL_NAME.test(name);

/** What decides the resources that are not catalog nodes. */
export type LabelDeps = {
  authorizer: Authorizer;
  /** The dataset catalog, for the datasets an action, alert or record type reads. */
  datasets: DatasetCatalog;
  pages?: PageCatalog;
  /** The reverse ETL syncs, as the catalog's syncs read lists them. */
  syncs?: ReverseEtlCatalog["syncs"];
  /** The deployed commit the alert sources are checked against. */
  commit?: string;
  /** The names of the syncs that are running, when the caller may read ops. */
  liveSyncNames?: () => Promise<ReadonlySet<string>>;
};

type Visibility = readonly [string[], string[]];

export type Labelled = {
  kind: (typeof OTHER_KINDS)[number];
  id: string;
  name: string;
  label: string | null;
  summary: string | null;
  labels: string[];
};

/**
 * The pages, syncs, alerts, actions and record types the caller may see that
 * carry a label (any label, or `only`). Each is decided as the screen or route
 * that lists it decides it:
 * - a page by Cerbos's `view`;
 * - a sync as the catalog's syncs read does (every dataset it reads is
 *   describable; a running sync only when the caller may read ops);
 * - an alert rule by its authorized source (describe and query on its metric's
 *   datasets);
 * - an action by Cerbos's `run` and by the queryable datasets of its entity;
 * - a record type by Cerbos's `read`, and by its entity's datasets unless it
 *   attaches to a metric.
 */
export async function visibleLabelled(
  db: Queryable,
  allowed: Visibility,
  deps: LabelDeps,
  principal: Principal,
  only?: string,
): Promise<Labelled[]> {
  const carries = (labels: readonly string[] | undefined) =>
    (labels ?? []).length > 0 &&
    (only === undefined || (labels ?? []).includes(only));
  const found: Labelled[] = [];
  const pages = deps.pages;
  if (pages !== undefined) {
    const labelled = pages.pages.filter((page) => carries(page.labels));
    if (labelled.length > 0) {
      // A sub page is listed only when its parent is visible too.
      const decisions = await authorizeEach(
        deps.authorizer,
        principal,
        "view",
        labelled.map(pageResourcesOf(pages)),
      );
      for (const [index, page] of labelled.entries())
        if (decisions[index])
          found.push({
            kind: "page",
            id: `page:${page.path}`,
            name: page.path,
            label: page.title,
            summary: page.subtitle.slice(0, 240) || null,
            labels: page.labels ?? [],
          });
    }
    const actions = pages.actions.filter((action) => carries(action.labels));
    const types = pages.record_types.filter((type) => carries(type.labels));
    const rules = pages.alert_rules.filter((rule) => carries(rule.labels));
    const needsEntities =
      actions.length > 0 || types.some((type) => type.entity !== undefined);
    const queryable = needsEntities
      ? new Set(
          await visibleDatasets(
            deps.authorizer,
            deps.datasets,
            principal,
            "query",
          ),
        )
      : new Set<string>();
    const entityVisible = new Map<string, boolean>();
    const visibleEntity = async (entity: string) => {
      const known = entityVisible.get(entity);
      if (known !== undefined) return known;
      const datasets = await recordDatasets(db as Pick<pg.Pool, "query">, {
        name: entity,
        entity,
      });
      const answer =
        datasets.length > 0 && datasets.every((name) => queryable.has(name));
      entityVisible.set(entity, answer);
      return answer;
    };
    if (actions.length > 0) {
      const decisions = await mayRunEach(
        deps.authorizer,
        principal,
        actions,
        pages.actions,
      );
      for (const [index, action] of actions.entries()) {
        // One about nothing the warehouse holds has no entity to see.
        let shown = decisions[index] === true;
        for (const entity of shown ? entitiesOf(action) : [])
          shown &&= await visibleEntity(entity);
        if (shown)
          found.push({
            kind: "action",
            id: `action:${action.name}`,
            name: action.name,
            label: action.label,
            summary: null,
            labels: action.labels ?? [],
          });
      }
    }
    if (types.length > 0) {
      const decisions = await authorizeInChunks(
        deps.authorizer,
        principal,
        "read",
        types.map((type) => recordTypeResource(type)),
      );
      for (const [index, type] of types.entries())
        if (
          decisions[index] &&
          (type.attach !== undefined ||
            (type.entity !== undefined && (await visibleEntity(type.entity))))
        )
          found.push({
            kind: "record_type",
            id: `record_type:${type.name}`,
            name: type.name,
            label: null,
            summary: null,
            labels: type.labels ?? [],
          });
    }
    // With no deployed commit there is no source to check an alert against,
    // so none is shown.
    if (deps.commit !== undefined)
      for (const rule of rules)
        if (
          (await authorizedAlertSource(
            db,
            deps.datasets,
            deps.commit,
            rule,
            deps.authorizer,
            principal,
          )) !== null
        )
          found.push({
            kind: "alert",
            id: `alert:${rule.name}`,
            name: rule.name,
            label: null,
            summary: `Alert on ${rule.metric.dataset}.${rule.metric.metric}`,
            labels: rule.labels ?? [],
          });
  }
  const syncs = (deps.syncs ?? []).filter((entry) => carries(entry.labels));
  if (syncs.length > 0) {
    const describable = new Set(allowed[0]);
    const seen = syncs.filter(
      (entry) =>
        entry.datasets.length > 0 &&
        entry.datasets.every((dataset) => describable.has(dataset)),
    );
    let live: ReadonlySet<string> | undefined;
    if (
      principal.kind !== "anonymous" &&
      deps.liveSyncNames !== undefined &&
      seen.some((entry) => !entry.example)
    ) {
      try {
        live = await deps.liveSyncNames();
      } catch (error) {
        // No ops read permission: only the catalog examples, as the syncs read does.
        if (!(
          error instanceof ServiceError &&
          error.status === 403 &&
          error.code === "forbidden"
        ))
          throw error;
      }
    }
    for (const entry of seen)
      if (entry.example || live?.has(entry.name))
        found.push({
          kind: "sync",
          id: `sync:${entry.name}`,
          name: entry.name,
          label: null,
          summary: entry.purpose?.slice(0, 240) ?? null,
          labels: entry.labels ?? [],
        });
  }
  return found;
}

export async function listLabels(
  db: Queryable,
  allowed: Visibility,
  deps: LabelDeps,
  principal: Principal,
): Promise<LabelsAnswer> {
  const declaredRows = (await db.query<DeclaredRow>(LABEL_STATEMENTS.declared))
    .rows;
  const nodeRows = (
    await db.query<{ name: string; kind: string; n: number }>(
      LABEL_STATEMENTS.list,
      [...allowed],
    )
  ).rows;
  const others = await visibleLabelled(db, allowed, deps, principal);
  const stamp = await catalogSync(db);
  return labelsAnswer.parse({
    labels: declaredRows.map((row) => {
      const counts: Record<string, number> = {};
      for (const each of nodeRows)
        if (each.name === row.name) counts[each.kind] = each.n;
      for (const each of others)
        if (each.labels.includes(row.name))
          counts[each.kind] = (counts[each.kind] ?? 0) + 1;
      return { ...row, counts };
    }),
    catalog: stamp,
  });
}

/** The label and what carries it, or null when no such label is declared. */
export async function getLabel(
  db: Queryable,
  allowed: Visibility,
  deps: LabelDeps,
  principal: Principal,
  name: string,
): Promise<LabelAnswer | null> {
  const found = (await db.query<DeclaredRow>(LABEL_STATEMENTS.one, [name]))
    .rows[0];
  if (found === undefined) return null;
  const { rows } = await db.query<{
    id: string;
    kind: string;
    name: string;
    label: string | null;
    description: string | null;
    attrs: unknown;
  }>(LABEL_STATEMENTS.resources, [...allowed, name, LABEL_RESOURCE_LIMIT + 1]);
  const shown = await visibleLabelled(db, allowed, deps, principal, name);
  // A description's metric links are rewritten as the catalog's anchors are,
  // so a summary never names a metric the caller may not see.
  const short = await shortTextFor(db, allowed);
  const resources = [
    ...rows.map((row) => {
      const attrs = nodeAttrs.parse(row.attrs);
      const prose = isOneDatasetsDimension(row, attrs)
        ? attrs.summary
        : row.description;
      return {
        kind: row.kind,
        id: row.id,
        name: row.name,
        label: row.label,
        summary: short(prose, row.id) || null,
      };
    }),
    ...shown.map(({ kind, id, name, label, summary }) => ({
      kind,
      id,
      name,
      label,
      summary,
    })),
  ];
  return labelAnswer.parse({
    ...found,
    resources: resources.slice(0, LABEL_RESOURCE_LIMIT),
    truncated: resources.length > LABEL_RESOURCE_LIMIT,
    catalog: await catalogSync(db),
  });
}
