/**
 * What a reader sees of an action's kept result: only the columns the action
 * declares today, and a column a policy tag masks for them as a query shows it
 * (masking.ts). A tag that denies, or whose mask cannot read the value, leaves
 * the cell empty.
 */
import type { Authorizer } from "../access/authorize.js";
import type { CatalogAction } from "../access/page-catalog.js";
import {
  decideTags,
  maskingAudit,
  type MaskingAudit,
} from "../access/policy-tags.js";
import type { Principal } from "../access/principal.js";
import type { QueryColumn } from "../semantic/types.js";
import { maskCell, strictest, tagPolicy, type TagPolicy } from "./masking.js";
import type { TagPolicies } from "./query-masking.js";

type Declared = NonNullable<CatalogAction["result"]>;

const SEMANTIC: Record<string, QueryColumn["semantic_type"]> = {
  integer: "number",
  decimal: "number",
  date: "date",
  timestamp: "datetime",
  bool: "truefalse",
};

export async function maskResult(
  deps: {
    authorizer: Authorizer;
    policies: TagPolicies;
    key: Buffer | undefined;
  },
  principal: Principal,
  declared: Declared,
  stored: Readonly<Record<string, unknown>>,
) {
  const tags = declared.flatMap((each) =>
    each.type === "table"
      ? each.columns.flatMap((column) => column.policy_tags ?? [])
      : [],
  );
  const decision = await decideTags(deps.authorizer, principal, tags);
  const policies =
    decision.masked.size === 0
      ? new Map<string, TagPolicy>()
      : await deps.policies([...decision.masked]);
  const result: Record<string, unknown> = {};
  const masked: {
    result: string;
    column: string;
    tag: string;
    mask: string;
  }[] = [];
  for (const each of declared) {
    const value = stored[each.name];
    if (value === undefined) continue;
    if (each.type !== "table") {
      result[each.name] = value;
      continue;
    }
    const columns = each.columns.map((column) => {
      const applied = (column.policy_tags ?? [])
        .filter((tag) => decision.masked.has(tag))
        .map((tag) => policies.get(tag) ?? tagPolicy(tag, null, null));
      const policy = applied.length === 0 ? undefined : strictest(applied);
      if (policy)
        masked.push({
          result: each.name,
          column: column.name,
          tag: policy.tag,
          mask: policy.mask,
        });
      return { ...column, policy };
    });
    const rows: Record<string, unknown>[] = Array.isArray(value)
      ? (value as Record<string, unknown>[])
      : [];
    result[each.name] = rows.map((row) =>
      Object.fromEntries(
        columns.map(({ name, type, policy }) => {
          const cell = row[name] ?? null;
          if (policy === undefined || cell === null) return [name, cell];
          if (policy.mask === "deny") return [name, null];
          // A cell is text, a number or a boolean, as the sender read it.
          const text =
            typeof cell === "boolean" || typeof cell === "string"
              ? cell
              : typeof cell === "number"
                ? String(cell)
                : null;
          return [
            name,
            maskCell(text, policy, SEMANTIC[type] ?? "text", deps.key),
          ];
        }),
      ),
    );
  }
  const audit: MaskingAudit | undefined =
    tags.length === 0 ? undefined : maskingAudit(decision);
  return { result, masked, audit };
}
