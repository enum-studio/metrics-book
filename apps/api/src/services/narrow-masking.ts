import type { Authorizer } from "../access/authorize.js";
import {
  decideTags,
  InvalidPolicyTag,
  maskingAudit,
  type MaskingAudit,
} from "../access/policy-tags.js";
import type { Principal } from "../access/principal.js";
import type { ReadPool } from "./catalog.js";
import type { Queryable } from "./freshness.js";
import { maskCell, strictest, tagPolicy, type TagPolicy } from "./masking.js";
import {
  type DimensionTags,
  dimensionTags,
  invalidPolicyTagRefusal,
  type MaskedField,
  type TagPolicies,
} from "./query-masking.js";
import { readSnapshot } from "./read-snapshot.js";
import { splitBindings } from "./row-scope.js";
import { ServiceError, unavailable } from "./service-error.js";

/**
 * Masking of a record's narrow, the dimension values a note or a budget is
 * narrowed to (spec 2026-11-28, decision 5). A narrow value is a value of a
 * semantic dimension, so it is masked as a query's output column of that
 * dimension is: the same tags from the same tag catalog, decided once per
 * request through Cerbos, the same mask functions and key. A `sha256` narrow
 * equals what a chart shows for that value. A key whose mask is `deny`, or
 * whose masked value is null, leaves the narrow and is listed in
 * `masked_fields`; the record stays. A filter on a masked key, and a row rule
 * on one, are refused, as a query's filter on a masked field is.
 */

type KeyView =
  | { access: "clear" }
  | {
      access: "masked";
      policy: TagPolicy;
      tags: string[];
      type: DimensionTags["type"];
      /** The dimension behind the key, when it names exactly one. */
      field?: string;
    };

export type NarrowMasking = {
  /**
   * Refuses a filter or row rule on a narrow key masked for the reader, or a
   * write that narrows a record by one.
   */
  refuseFilters(keys: Iterable<string>, rule?: "row_rule" | "write"): void;
  /** A record's narrow as the reader sees it, with what it masks. */
  apply(narrow: Readonly<Record<string, string>>): {
    narrow: Record<string, string>;
    masked_fields: MaskedField[];
  };
  /**
   * The decision for audit_event: empty lists when no key carries a tag, as
   * a query that reads no tagged column records them.
   */
  audit: MaskingAudit;
  /** Whether any key carries a tag: only then does a page export fold the decision in. */
  decided: boolean;
};

export type NarrowMaskingDeps = {
  /**
   * The keys' bindings and tags are read in one repeatable-read snapshot from
   * this pool, and the connection is given back before Cerbos decides.
   */
  db: ReadPool;
  authorizer: Authorizer;
  policies: TagPolicies;
  /** The HMAC key of sha256 masks; a keyed mask without it is unavailable. */
  key: Buffer | undefined;
  /**
   * Called with empty lists once the catalog is known to carry a tag, then
   * with the decision once it is made, so a read refused on the way still
   * records what was decided (auditedRead).
   */
  record?: (audit: MaskingAudit) => void;
};

/**
 * The dimensions each narrow key stands for. A period record's key is a
 * breakdown name the published catalog binds to its fields; any other
 * record's key is the qualified dimension itself. A key the catalog binds to
 * nothing is read as itself: with a dot, for a model the catalog knows, it
 * takes that model's tags; with no dot, or for an unknown model, every tag
 * of the catalog (dimensionTags).
 */
export async function narrowFields(
  db: Queryable,
  keys: Iterable<string>,
  split: { metric: string | null | undefined } | null,
): Promise<Map<string, string[]>> {
  const bound =
    split === null
      ? new Map<string, Set<string>>()
      : await splitBindings(db, split.metric);
  return new Map(
    [...new Set(keys)].map((key) => {
      const fields = bound.get(key);
      return [key, fields?.size ? [...fields].sort() : [key]];
    }),
  );
}

/**
 * The dimensions behind each narrow key: given, or read from the catalog in
 * the same snapshot as their tags (narrowFields).
 */
export type NarrowKeys =
  | ReadonlyMap<string, readonly string[]>
  | ((db: Queryable) => Promise<ReadonlyMap<string, readonly string[]>>);

/**
 * Decides the tags of every narrow key a read touches, once, for the reader.
 * Null when the catalog carries no tag and the lineage step flags nothing:
 * every narrow is shown as stored. Cerbos failing never unmasks: the read is
 * refused as unavailable. The keys' bindings, the tag catalog and the
 * dimensions' edges come from one snapshot: read apart, a sync committing
 * between them could leave a key with the tags of neither catalog.
 */
export async function narrowMasking(
  deps: NarrowMaskingDeps,
  principal: Principal,
  named: NarrowKeys,
): Promise<NarrowMasking | null> {
  if (typeof named !== "function" && named.size === 0) return null;
  const read = await readSnapshot(deps.db, async (db) => {
    const keys = typeof named === "function" ? await named(db) : named;
    if (keys.size === 0) return null;
    const fields = [...new Set([...keys.values()].flat())];
    const tags = await dimensionTags(db, fields);
    return tags === null ? null : { keys, tags };
  });
  // The snapshot's connection is back in the pool before Cerbos is asked.
  if (read === null) return null;
  const { keys, tags } = read;
  deps.record?.({ unmasked: [], masked: [] });
  const carried = (key: string) =>
    (keys.get(key) ?? []).flatMap((field) => {
      const found = tags.get(field);
      return found === undefined ? [] : [found];
    });
  const asked = [
    ...new Set(
      [...keys.keys()].flatMap((key) =>
        carried(key).flatMap((each) =>
          each.lineage ? [] : [...each.tags, ...each.unfit],
        ),
      ),
    ),
  ];
  const decision = await decideTags(deps.authorizer, principal, asked).catch(
    (error: unknown) => {
      throw error instanceof InvalidPolicyTag
        ? invalidPolicyTagRefusal(error)
        : unavailable(error);
    },
  );
  deps.record?.(maskingAudit(decision));
  const policies =
    decision.masked.size === 0
      ? new Map<string, TagPolicy>()
      : await deps.policies([...decision.masked]);
  const views = new Map<string, KeyView>();
  for (const key of keys.keys()) {
    const each = carried(key);
    const named = keys.get(key) ?? [];
    const field = named.length === 1 ? named[0] : undefined;
    const type = each.length === 1 ? (each[0]?.type ?? "text") : "text";
    const flag = each.find((one) => one.lineage)?.lineage;
    if (flag) {
      // Withheld from every reader until the tag is declared in git.
      views.set(key, {
        access: "masked",
        policy: tagPolicy(flag.tag, null, null),
        tags: [flag.tag],
        type,
        ...(field && { field }),
      });
      continue;
    }
    const applied: TagPolicy[] = [];
    const masked = new Set<string>();
    for (const one of each) {
      for (const tag of one.tags)
        if (decision.masked.has(tag)) {
          masked.add(tag);
          applied.push(policies.get(tag) ?? tagPolicy(tag, null, null));
        }
      // A tag whose mask does not fit the dimension denies it.
      for (const tag of one.unfit)
        if (decision.masked.has(tag)) {
          masked.add(tag);
          applied.push(tagPolicy(tag, null, null));
        }
    }
    views.set(
      key,
      applied.length === 0
        ? { access: "clear" }
        : {
            access: "masked",
            policy: strictest(applied),
            tags: [...masked].sort(),
            type,
            ...(field && { field }),
          },
    );
  }
  return {
    refuseFilters(filtered, rule) {
      for (const key of filtered) {
        const view = views.get(key);
        if (view?.access !== "masked") continue;
        const [tag = view.policy.tag] = view.tags;
        const denied = view.policy.mask === "deny";
        throw new ServiceError(
          403,
          denied ? "masked_field_denied" : "masked_field_filter",
          `narrow.${key} carries the policy tag ${tag}, which is masked for you, and this ${rule === "write" ? "write narrows by" : "read filters on"} it.`,
          undefined,
          {
            field: `narrow.${key}`,
            value: tag,
            rule:
              rule === "write"
                ? `${tag}: ${view.policy.description ?? "no description is published"}. Its mask is ${view.policy.mask}: a value you write and read back masked would show you the mask of a value you chose.`
                : `${tag}: ${view.policy.description ?? "no description is published"}. Its mask is ${view.policy.mask}: a filter on a masked value would reveal it.`,
            suggestion:
              rule === "row_rule"
                ? `Your row rule filters on narrow.${key}, which is masked for you: ask for the ${tag} tag, or have the row rule written on an unmasked field.`
                : rule === "write"
                  ? `Leave narrow.${key} out, or ask for the ${tag} tag, which lets you read the values you would narrow by.`
                  : `Remove narrow.${key}: a filter on a masked value would reveal it.`,
          },
        );
      }
    },
    apply(narrow) {
      const shown: Record<string, string> = {};
      const masked_fields: MaskedField[] = [];
      for (const [key, value] of Object.entries(narrow)) {
        const view = views.get(key);
        if (view === undefined || view.access === "clear") {
          // A key no decision covers is never shown in the clear.
          if (view === undefined) throw unavailable();
          shown[key] = value;
          continue;
        }
        for (const tag of view.tags)
          masked_fields.push({
            field: `narrow.${key}`,
            tag,
            mask: view.policy.mask,
            ...(view.field && { semantic_field: view.field }),
          });
        if (view.policy.mask === "deny") continue;
        let cell;
        try {
          cell = maskCell(value, view.policy, view.type, deps.key);
        } catch (cause) {
          throw unavailable(cause);
        }
        if (typeof cell === "string") shown[key] = cell;
      }
      return { narrow: shown, masked_fields };
    },
    audit: maskingAudit(decision),
    decided: asked.length > 0,
  };
}
