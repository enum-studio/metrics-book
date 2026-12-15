import {
  decideTags,
  maskingAudit,
  type MaskingAudit,
} from "../access/policy-tags.js";
import type { Authorizer } from "../access/authorize.js";
import type { Principal } from "../access/principal.js";
import type { NodeAttrs, PolicyTagNote } from "./catalog-shapes.js";
import type { CatalogNames } from "./catalog-names.js";
import type { Queryable } from "./freshness.js";
import {
  flagShownTo,
  lineageFlags,
  type ShownFlag,
} from "./lineage-untagged.js";
import { catalogTagPolicies } from "./query-masking.js";

/** Who is asking: the caller whose Cerbos decision says which tags come masked. */
export type TagCaller = {
  authorizer: Authorizer;
  principal: Principal;
  /** Called with the decided tags, for the request's audit row. */
  record: (masking: MaskingAudit) => void;
};

/** True when any of the notes is masked for the caller. */
export const anyMasked = (notes: readonly PolicyTagNote[] | undefined) =>
  notes?.some((note) => note.masked) ?? false;

/**
 * What a node's attrs say beside its policy tags, as `policyTagState` in
 * catalog-shapes shapes it: each key is left out when it says nothing. `names`
 * are the reader's (flagNames): a flag names no upstream they may not see.
 */
export function policyTagState(
  attrs: NodeAttrs,
  names: CatalogNames,
): {
  policy_tags_fallback?: true;
  policy_tags_unfit?: string[];
  policy_tags_lineage_untagged?: ShownFlag[];
} {
  const lineage = lineageFlags(
    "",
    attrs.policy_tags_lineage_untagged,
    attrs.policy_tags_lineage,
  ).map((flag) => flagShownTo(flag, names));
  return {
    ...(attrs.policy_tags.length > 0 &&
      attrs.policy_tags_fallback && { policy_tags_fallback: true as const }),
    ...(attrs.policy_tags_unfit.length > 0 && {
      policy_tags_unfit: attrs.policy_tags_unfit,
    }),
    ...(lineage.length > 0 && { policy_tags_lineage_untagged: lineage }),
  };
}

/**
 * Reads the descriptions and masks of the named column policy tags from their
 * `policy_tag` nodes, decides each tag once for the caller (the batched
 * `policy_tag` decision of the query service, at most 50 a Cerbos call),
 * records the decision for the request's audit row, and returns a function
 * that turns a node's tag names into the notes an answer carries. A tag is a
 * project's governance definition, not data: its description is shown beside
 * every field that carries it, to whoever may see the field. A tag the node
 * lists as unfit reads `deny`, as masking denies it. Cerbos failing throws, so
 * the request is refused, never unmasked; a name no project can declare
 * throws too.
 */
export async function policyTagNotes(
  db: Queryable,
  names: Iterable<string>,
  caller: TagCaller,
): Promise<
  (
    tags: readonly string[],
    unfit?: readonly string[],
  ) => PolicyTagNote[] | undefined
> {
  const wanted = [...new Set(names)].sort();
  // Nothing tagged: no catalog read, no Cerbos call and no masking on the row.
  if (wanted.length === 0) return () => undefined;
  const policies = await catalogTagPolicies(db)(wanted);
  const decision = await decideTags(
    caller.authorizer,
    caller.principal,
    wanted,
  );
  caller.record(maskingAudit(decision));
  return (tags, unfit = []) =>
    tags.length === 0
      ? undefined
      : tags.map((name): PolicyTagNote => {
          const description = policies.get(name)?.description ?? null;
          if (decision.unmasked.has(name))
            return { name, description, masked: false };
          // A tag with no node reads as `deny`, as the query service does,
          // and so does one whose mask does not fit the column.
          return {
            name,
            description,
            masked: true,
            mask: unfit.includes(name)
              ? "deny"
              : (policies.get(name)?.mask ?? "deny"),
          };
        });
}
