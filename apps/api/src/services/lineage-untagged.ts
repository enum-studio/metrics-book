import { z } from "zod";

import { ServiceError } from "./service-error.js";

/**
 * The runtime safety net of explicit policy tags
 * (docs/specs/2026-11-28-column-policy-tags-and-masking.md, decision 1). The
 * catalog sync runs the lineage check of `mb check` itself and publishes each
 * column it refuses under `policy_tags_lineage_untagged`, with the code, the
 * upstream column and the suggestion under `policy_tags_lineage`. Every data
 * exit denies such a column for every caller, admins included: an undeclared
 * path is a project error to fix in git, not an access question. The flag can
 * only deny: it never names a tag the column declares.
 */

export const LINEAGE_UNTAGGED = "policy_tags.lineage_untagged";

/**
 * Whether a flag counts for `column` (`model.column`, folded), when it is
 * certain that a request reads exactly that column. One the lineage step
 * carried down counts for its own model alone: every column below has a flag of
 * its own. Any other flag, such as one on a column that lacks a tag declared
 * below it or one an older core wrote, counts for every column of its name,
 * since another model that reads the column may hold the value with no flag.
 */
export const flagCounts = (flag: LineageFlag, column: string): boolean => {
  const flagged = flag.column.toLowerCase();
  const name = (of: string) => of.slice(of.indexOf(".") + 1);
  return (
    flagged === column || (!flag.carried && name(flagged) === name(column))
  );
};

export type LineageFlag = {
  /** `mart.column`, or `raw_table.column` for a raw column. */
  column: string;
  tag: string;
  code: string;
  /** The upstream column carrying the tag. */
  origin: string;
  suggestion: string;
  /**
   * The lineage step carried the tag down from this column: each column that
   * reads it has the tag, a declassify or a flag of its own.
   */
  carried: boolean;
};

const text = (value: unknown, fallback: string) =>
  typeof value === "string" && value.length > 0
    ? value.slice(0, 1024)
    : fallback;

/**
 * The flags of one catalog node's attrs, empty when it has none. A value of
 * any other shape is still a flag: it fails closed with the tag `unknown`.
 */
export function lineageFlags(
  column: string,
  tags: unknown,
  detail: unknown,
): LineageFlag[] {
  if (tags === null || tags === undefined) return [];
  const named = Array.isArray(tags)
    ? tags.map((tag) => text(tag, "unknown"))
    : ["unknown"];
  if (named.length === 0) return [];
  const details =
    detail !== null && typeof detail === "object"
      ? (detail as Record<string, unknown>)
      : {};
  return [...new Set(named)].sort().map((tag) => {
    const one = details[tag];
    const each =
      one !== null && typeof one === "object"
        ? (one as Record<string, unknown>)
        : {};
    return {
      column,
      tag,
      code: text(each.code, LINEAGE_UNTAGGED),
      origin: text(each.origin, "an upstream column"),
      suggestion: text(
        each.suggestion,
        `Run mb check in the project and apply the tag it names with mb tags apply ${tag} <column> --downstream.`,
      ),
      carried: each.carried === "down",
    };
  });
}

/**
 * A column an answer leaves out because the lineage check flags it, with
 * what an agent needs to clear it. Listed so a preview, a profile or a test
 * detail never drops a column silently.
 */
export const withheldField = z.strictObject({
  field: z.string().max(256),
  tag: z.string().max(1024),
  code: z.string().max(1024),
  origin: z.string().max(1024),
  suggestion: z.string().max(1024),
});
export type WithheldField = z.infer<typeof withheldField>;

export const withheldFields = z
  .array(withheldField)
  .optional()
  .describe(
    "Columns left out for every caller because the project's lineage check flags them (policy_tags.lineage_untagged): one entry per flagged tag, with the upstream column carrying it (origin) and the command that fixes it (suggestion). Absent when nothing is flagged.",
  );

/** The withheld entries of flagged columns, by field. */
export function withheldEntries(
  flags: ReadonlyMap<string, readonly LineageFlag[]>,
): WithheldField[] {
  return [...flags].flatMap(([field, each]) =>
    each.map((flag) => ({
      field,
      tag: flag.tag,
      code: flag.code,
      origin: flag.origin,
      suggestion: flag.suggestion,
    })),
  );
}

/** The refusal of a request that would read a flagged column. */
export function lineageUntaggedRefusal(
  flag: LineageFlag,
  field: string = flag.column,
): ServiceError {
  return new ServiceError(
    403,
    LINEAGE_UNTAGGED,
    `${flag.column} is derived from ${flag.origin}, which carries the policy tag ${flag.tag}, and does not declare it, so it is denied for everyone until the project declares it.`,
    undefined,
    {
      field,
      value: flag.tag,
      rule: `A column whose lineage reaches a column carrying a tag carries the tag too or declassifies it with a reason (${flag.code}, upstream ${flag.origin}). Masking applies only declared tags, so an undeclared path is denied for every caller, admins included.`,
      suggestion: flag.suggestion,
    },
  );
}
