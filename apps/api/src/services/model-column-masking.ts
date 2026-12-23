import type { Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import {
  decideTags,
  maskingAudit,
  type MaskingAudit,
} from "../access/policy-tags.js";
import type { QueryColumn } from "../semantic/types.js";
import type { CatalogNames } from "./catalog-names.js";
import { carried } from "./column-tags-sql.js";
import type { Queryable } from "./freshness.js";
import {
  type Mask,
  maskCell,
  strictest,
  tagPolicy,
  type TagPolicy,
} from "./masking.js";
import { servedLineageFlags } from "./lineage-flags.js";
import {
  type LineageFlag,
  type WithheldField,
  withheldEntries,
} from "./lineage-untagged.js";
import { catalogTagPolicies } from "./query-masking.js";

/**
 * How the catalog's column policy tags decide what a model's stored data
 * (preview rows, profile statistics, dbt test details) shows one reader
 * (spec 2026-11-28, decision 5). The stored data is never masked: each
 * request decides the tags of the columns it would show, once, through
 * Cerbos, and computes the mask on the server with the query service's mask
 * functions and key.
 */

type SemanticType = QueryColumn["semantic_type"];

/** What a column's catalog node says about its tags. */
export type ColumnNode = {
  hidden: boolean;
  /**
   * `meta: {pii: true}` where no `pii` tag stands for it: a project that
   * declares no `pii` tag, so the flag keeps withholding the column.
   */
  legacyPii: boolean;
  tags: string[];
  unfit: string[];
  /** The lineage check's flags: the column is withheld from everyone. */
  lineage: LineageFlag[];
  dataType: string | null;
};

const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? [...new Set(value.filter((item) => typeof item === "string"))]
    : [];

/**
 * Reads a column node's tag state. `pii: true` is shorthand for the `pii` tag
 * only in a project that declares it, and then the catalog sync already lists
 * `pii` under `policy_tags`. A flag with no such tag withholds the column,
 * unless the column declassified `pii` with a reason.
 */
export function columnNode(
  attrs: unknown,
  lineage: LineageFlag[] = [],
  /** The column's own tags with those of the dimensions that read it. */
  carriedTags?: { tags: unknown; unfit: unknown },
): ColumnNode {
  const record =
    attrs !== null && typeof attrs === "object"
      ? (attrs as Record<string, unknown>)
      : {};
  // The flag is about the column's own YAML: a dimension's `pii` never lifts it.
  const own = strings(record.policy_tags);
  const declassified =
    record.declassified !== null && typeof record.declassified === "object"
      ? Object.keys(record.declassified)
      : [];
  const type = record.data_type ?? record.dlt_type;
  return {
    hidden: record.hidden === true,
    legacyPii:
      record.pii === true &&
      !own.includes("pii") &&
      !declassified.includes("pii"),
    tags: carriedTags ? strings(carriedTags.tags) : own,
    unfit: strings(carriedTags ? carriedTags.unfit : record.policy_tags_unfit),
    lineage,
    dataType: typeof type === "string" ? type : null,
  };
}

/**
 * The nodes of a model's columns, by column name, each with the tags of the
 * dimensions that read it beside its own (column-tags-sql.ts). A column with no node is
 * absent, unless the served run's lineage step flags it: the flags come from
 * that step's table (lineage-flags.ts), never the catalog's copy, so a column
 * flagged in a generation the catalog has not caught up with is withheld and
 * listed. A served run with no lineage record, in a project that declares a
 * policy tag, throws (catalog_unavailable).
 */
export async function readColumnNodes(
  db: Queryable,
  kind: "dbt_model" | "raw_table",
  model: string,
  columns: readonly string[],
): Promise<Map<string, ColumnNode>> {
  const columnKind = kind === "dbt_model" ? "dbt_column" : "raw_column";
  const { rows } = await db.query<{
    name: string;
    attrs: unknown;
    tags: unknown;
    unfit: unknown;
  }>(
    `select name, attrs, ${carried("policy_tags")} as tags,
            ${carried("policy_tags_unfit")} as unfit
       from catalog_node where kind=$1 and id=any($2::text[])`,
    [columnKind, columns.map((column) => `${columnKind}:${model}.${column}`)],
  );
  const flagged = new Map(
    (await servedLineageFlags(db))
      .filter((flag) => flag.nodeId.startsWith(`${columnKind}:`))
      .map((flag) => [flag.column, flag.flags]),
  );
  const flags = (name: string) =>
    flagged.get(`${model}.${name}`.toLowerCase()) ?? [];
  const nodes = new Map(
    rows.map((row) => [row.name, columnNode(row.attrs, flags(row.name), row)]),
  );
  for (const column of columns)
    if (!nodes.has(column) && flags(column).length > 0)
      nodes.set(column, columnNode({ hidden: true }, flags(column)));
  return nodes;
}

export type ColumnView =
  | { access: "clear" }
  | {
      access: "withheld";
      /** The lineage check's flags, when that is why it is withheld. */
      lineage?: LineageFlag[];
    }
  | {
      access: "masked";
      policy: TagPolicy;
      /** Every tag of the column that is masked for the reader. */
      tags: string[];
      type: SemanticType;
    };

/** The semantic type a stored cell is masked as: the column's physical type, else the cell's own. */
export function semanticTypeOf(
  dataType: string | null,
  sample?: unknown,
): SemanticType {
  const physical = dataType?.trim().toLowerCase() ?? "";
  if (/timestamp|datetime/u.test(physical)) return "datetime";
  if (/^date\b/u.test(physical)) return "date";
  if (/bool/u.test(physical)) return "truefalse";
  if (
    /^(?:u?(?:tiny|small|big|huge)?int|integer|numeric|decimal|number|float|double|real|hugeint)/u.test(
      physical,
    )
  )
    return "number";
  if (physical !== "") return "text";
  if (typeof sample === "number") return "number";
  if (typeof sample === "boolean") return "truefalse";
  return "text";
}

/**
 * Decides every column of `columns` for the reader. A column the catalog holds
 * no node for, a hidden column, one the lineage check flags (for every reader,
 * admins included), one with a `pii` flag no `pii` tag stands for, and one with a tag masked for the
 * reader whose mask is `deny` (or does not fit the column, or has no
 * `policy_tag` node) are withheld. A column with other masked tags is masked
 * by the strictest of them. Only the tags of columns not already withheld are
 * decided, once, in one Cerbos request; Cerbos failing throws, so nothing
 * shows unmasked. `masking` is the audit record, absent when no tag was asked.
 */
export async function decideColumns(
  deps: { authorizer: Authorizer },
  db: Queryable,
  principal: Principal,
  columns: readonly string[],
  nodes: ReadonlyMap<string, ColumnNode>,
): Promise<{
  views: Map<string, ColumnView>;
  masking: MaskingAudit | undefined;
}> {
  const views = new Map<string, ColumnView>();
  const pending: string[] = [];
  for (const column of columns) {
    const node = nodes.get(column);
    // A column the catalog holds no node for cannot be decided: withheld.
    if (node === undefined) views.set(column, { access: "withheld" });
    else if (node.lineage.length > 0)
      views.set(column, { access: "withheld", lineage: node.lineage });
    else if (node.hidden || node.legacyPii)
      views.set(column, { access: "withheld" });
    else if (node.tags.length === 0) views.set(column, { access: "clear" });
    else pending.push(column);
  }
  const asked = [
    ...new Set(pending.flatMap((column) => nodes.get(column)?.tags ?? [])),
  ];
  const decision = await decideTags(deps.authorizer, principal, asked);
  const policies =
    decision.masked.size === 0
      ? new Map<string, TagPolicy>()
      : await catalogTagPolicies(db)([...decision.masked]);
  for (const column of pending) {
    const node = nodes.get(column);
    if (node === undefined) continue;
    const masked = node.tags.filter((tag) => decision.masked.has(tag));
    if (masked.length === 0) {
      views.set(column, { access: "clear" });
      continue;
    }
    // A tag with no node, or whose mask does not fit the column, reads deny.
    const applied = masked.map((tag) =>
      node.unfit.includes(tag)
        ? tagPolicy(tag, null, null)
        : (policies.get(tag) ?? tagPolicy(tag, null, null)),
    );
    const policy = strictest(applied);
    views.set(
      column,
      policy.mask === "deny"
        ? { access: "withheld" }
        : {
            access: "masked",
            policy,
            tags: masked,
            type: semanticTypeOf(node.dataType),
          },
    );
  }
  return {
    views,
    masking: asked.length > 0 ? maskingAudit(decision) : undefined,
  };
}

/** One entry per masked tag of a masked column, with the mask applied, as a query answer lists them. */
export type ColumnMaskedField = {
  field: string;
  tag: string;
  mask: Exclude<Mask, "deny">;
};

/**
 * The columns withheld because the lineage check flags them, listed with what
 * the reader may see of each flag; `names` is read only when there is one.
 */
export async function withheldLineageFields(
  views: ReadonlyMap<string, ColumnView>,
  names: () => Promise<CatalogNames>,
): Promise<WithheldField[]> {
  const flagged = new Map(
    [...views].flatMap(([field, view]) =>
      view.access === "withheld" && view.lineage !== undefined
        ? [[field, view.lineage] as const]
        : [],
    ),
  );
  return flagged.size === 0 ? [] : withheldEntries(flagged, await names());
}

export function maskedFields(
  views: ReadonlyMap<string, ColumnView>,
): ColumnMaskedField[] {
  return [...views].flatMap(([field, view]) =>
    view.access !== "masked" || view.policy.mask === "deny"
      ? []
      : view.tags.map((tag) => ({
          field,
          tag,
          mask: view.policy.mask as Exclude<Mask, "deny">,
        })),
  );
}

/** The masked value of one stored preview cell. A keyed mask without its key throws. */
export function maskStoredCell(
  cell: string | number | boolean | null,
  view: Extract<ColumnView, { access: "masked" }>,
  key: Buffer | undefined,
): string | boolean | null {
  const type =
    view.type === "text" && typeof cell === "number" ? "number" : view.type;
  return maskCell(
    typeof cell === "number" ? String(cell) : cell,
    view.policy,
    typeof cell === "boolean" ? "truefalse" : type,
    key,
  );
}
