import {
  catalogGraph,
  visibilityKey,
  type CatalogGraph,
} from "./catalog-graph.js";
import type { Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import type { ReadPool } from "./catalog.js";
import type { Queryable } from "./freshness.js";
import { NO_NAMES } from "./lineage-untagged.js";
import type { DatasetCatalog } from "./query.js";
import { readSnapshot } from "./read-snapshot.js";
import { type CatalogVisibility, visibleDatasets } from "./visibility.js";

/**
 * Which models, tables and columns a text may name for one reader. The lineage
 * check names an upstream in several forms: `model.column`, a bare model, a
 * whole relation, a relation no catalog node stands for. metricText redacts
 * dotted names and metrics in prose and passes a bare model name, so a text
 * the check wrote, or one a person wrote about lineage, is decided here.
 */
export type CatalogNames = {
  /** Whether `reference` is exactly a model, table or column the reader sees. */
  shows: (reference: string) => boolean;
  /** Whether a text holds the name of something the reader does not see. */
  namesHidden: (text: string) => boolean;
};

const REFERABLE = new Set([
  "dbt_model",
  "dbt_column",
  "raw_table",
  "raw_column",
]);
/** What is hidden by its bare name; a column's own name is an everyday word. */
const NAMED = new Set([
  "dbt_model",
  "raw_table",
  "model",
  "dataset",
  "metric",
  "source",
  "resource",
]);
const WORD = /\w+/gu;

const localName = (id: string) =>
  id
    .replace(/^template:[^/]*\//u, "")
    .replace(/^[a-z_]+:/u, "")
    .toLowerCase();
/** A name as a text holds it: any case, and inside Markdown's underscores. */
const bare = (name: string) => name.toLowerCase().replace(/^_+|_+$/gu, "");
/**
 * dbt names a raw column by its source, `shop.customers.email`, and the
 * catalog by its schema, `raw_shop.customers.email`. Only a raw name loses
 * the prefix: a seed `raw_customers` is not the model `customers`.
 */
const rawReference = (name: string) => name.toLowerCase().replace(/^raw_/u, "");

/** The names one visibility may read, built once per kept graph. */
export async function catalogNames(
  db: Queryable,
  allowed: CatalogVisibility,
): Promise<CatalogNames> {
  const graph = await catalogGraph(db);
  return graph.kept(`catalog names\u0000${visibilityKey(allowed)}`, () =>
    namesOf(graph, allowed),
  );
}

/**
 * The names for the lineage flags of `nodes`. Few catalogs hold a flag, so the
 * names are read only where a node carries one; without one nothing is shown.
 */
export async function flagNames(
  db: Queryable,
  allowed: CatalogVisibility,
  nodes: readonly { attrs: unknown }[],
): Promise<CatalogNames> {
  return nodes.some(
    ({ attrs }) =>
      typeof attrs === "object" &&
      attrs !== null &&
      (attrs as Record<string, unknown>).policy_tags_lineage_untagged != null,
  )
    ? catalogNames(db, allowed)
    : NO_NAMES;
}

/**
 * The names a principal may read, for a service that holds no visibility yet:
 * the datasets Cerbos lets them describe, over one snapshot of the catalog.
 */
export async function namesFor(
  deps: { pool: ReadPool; authorizer: Authorizer; catalog: DatasetCatalog },
  principal: Principal,
): Promise<CatalogNames> {
  const datasets = await visibleDatasets(
    deps.authorizer,
    deps.catalog,
    principal,
  );
  return readSnapshot(deps.pool, (db) => catalogNames(db, [datasets, []]));
}

function namesOf(graph: CatalogGraph, allowed: CatalogVisibility) {
  const seen = new Set(
    graph.visible(allowed).flatMap((node) => (node.hidden ? [] : [node.id])),
  );
  const dbt = { shown: new Set<string>(), unseen: new Set<string>() };
  const raw = { shown: new Set<string>(), unseen: new Set<string>() };
  const shownNames = new Set<string>();
  const hiddenNames = new Set<string>();
  for (const node of graph.nodes) {
    const visible = seen.has(node.id);
    if (REFERABLE.has(node.kind)) {
      const isRaw = node.kind.startsWith("raw_");
      const reference = localName(node.id);
      (isRaw ? raw : dbt)[visible ? "shown" : "unseen"].add(
        isRaw ? rawReference(reference) : reference,
      );
    }
    const names = visible ? shownNames : hiddenNames;
    if (visible || NAMED.has(node.kind)) names.add(bare(node.name));
    // A source's tables sit in a schema of its name.
    if (node.kind === "source") names.add(`raw_${bare(node.name)}`);
  }
  // A name two nodes share says nothing about which of them is meant, so a
  // reference both could be is not shown, and a bare name the reader already
  // sees elsewhere is no secret.
  for (const name of shownNames) hiddenNames.delete(name);
  // A name that is not one word, such as a hyphenated dataset's.
  const phrases = [...hiddenNames].filter((name) => /\W/u.test(name));
  return {
    shows: (reference: string) => {
      const asDbt = reference.toLowerCase();
      const asRaw = rawReference(reference);
      return (
        (dbt.shown.has(asDbt) || raw.shown.has(asRaw)) &&
        !dbt.unseen.has(asDbt) &&
        !raw.unseen.has(asRaw)
      );
    },
    namesHidden: (text: string) => {
      const lower = text.toLowerCase();
      return (
        (lower.match(WORD) ?? []).some((word) => hiddenNames.has(bare(word))) ||
        phrases.some((phrase) => lower.includes(phrase))
      );
    },
  };
}
