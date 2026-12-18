import { authorizeInChunks } from "../services/visibility.js";
import type { Authorizer } from "./authorize.js";
import type { Principal } from "./principal.js";

/** What a project may name a policy tag: the same rule the catalog and `mb check` apply. */
export const POLICY_TAG_PATTERN = /^[a-z][a-z0-9_]{0,62}$/;

/** Which of the asked tags this caller sees in the clear, and which come back masked. */
export type TagDecision = {
  unmasked: ReadonlySet<string>;
  masked: ReadonlySet<string>;
};

/** A tag name that no project can have declared: a bug in the caller, refused before Cerbos is asked. */
export class InvalidPolicyTag extends Error {
  constructor(readonly tag: string) {
    super("a policy tag is a lowercase name of at most 63 characters");
    this.name = "InvalidPolicyTag";
  }
}

/**
 * Decides which of `tags` the principal may unmask, as one decision asked of
 * Cerbos in batches of 50, all at once, since Cerbos refuses a larger check.
 * Callers pass only the tags a request touches. Duplicates count once and an
 * empty list asks nothing. Cerbos failing
 * throws AuthorizerUnavailable and never turns into an unmask, so the caller
 * refuses the request. Every principal kind is decided by the policy alone, but
 * a channel: nobody knows who reads it, so it unmasks nothing, also where a
 * project lets every viewer unmask a tag, and no policy is asked.
 */
export async function decideTags(
  authorizer: Authorizer,
  principal: Principal,
  tags: readonly string[],
): Promise<TagDecision> {
  const asked = [...new Set(tags)];
  for (const tag of asked)
    if (!POLICY_TAG_PATTERN.test(tag)) throw new InvalidPolicyTag(tag);
  if (asked.length === 0 || principal.kind === "channel")
    return { unmasked: new Set(), masked: new Set(asked) };
  const allowed = await authorizeInChunks(
    authorizer,
    principal,
    "unmask",
    asked.map((tag) => ({ kind: "policy_tag", id: tag, attr: { tag } })),
  );
  const unmasked = new Set<string>();
  const masked = new Set<string>();
  asked.forEach((tag, index) => {
    (allowed[index] === true ? unmasked : masked).add(tag);
  });
  return { unmasked, masked };
}

/** What `audit_event` keeps of a decision: both lists, sorted, in the row's `after` column. */
export type MaskingAudit = { unmasked: string[]; masked: string[] };

/** The record phase 3 puts on a query's audit event, as `masking`. */
export function maskingAudit(decision: TagDecision): MaskingAudit {
  return {
    unmasked: [...decision.unmasked].sort(),
    masked: [...decision.masked].sort(),
  };
}
