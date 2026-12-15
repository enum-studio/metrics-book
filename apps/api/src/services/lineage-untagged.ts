import { z } from "zod";

import type { CatalogNames } from "./catalog-names.js";
import { ServiceError } from "./service-error.js";

/**
 * The runtime safety net of explicit policy tags
 * (docs/specs/2026-11-28-column-policy-tags-and-masking.md, decision 1). The
 * catalog sync runs the lineage check of `mb check` itself and publishes each
 * column it refuses under `policy_tags_lineage_untagged`, with the code, the
 * upstream column, the suggestion and the relations the suggestion names under
 * `policy_tags_lineage`. Every data exit denies such a column for every
 * caller, admins included: an undeclared path is a project error to fix in git,
 * not an access question. The flag can only deny: it never names a tag the
 * column declares.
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
   * Each relation the suggestion names beside the origin, as the catalog
   * names it, or by an id no reader sees where the catalog holds no node for
   * it. Null when the flag does not say, as one an older core wrote.
   */
  relations: readonly string[] | null;
  /**
   * The lineage step carried the tag down from this column: each column that
   * reads it has the tag, a declassify or a flag of its own.
   */
  carried: boolean;
};

const MOST_TEXT = 1024;
const text = (value: unknown, fallback: string) =>
  typeof value === "string" && value.length > 0
    ? value.slice(0, MOST_TEXT)
    : fallback;

/** The relations of a stored flag; null for any other shape than a list of names. */
const relationsOf = (value: unknown): string[] | null =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every((each) => typeof each === "string")
    ? value
    : null;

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
    const written = text(each.suggestion, "");
    return {
      column,
      tag,
      code: text(each.code, LINEAGE_UNTAGGED),
      origin: text(each.origin, "an upstream column"),
      suggestion:
        written ||
        `Run mb check in the project and apply the tag it names with mb tags apply ${tag} <column> --downstream.`,
      // The text above names no relation.
      relations: written ? relationsOf(each.relations) : [],
      carried: each.carried === "down",
    };
  });
}

/** Of a reader nothing is known about: shows no reference, and any text may name a hidden thing. */
export const NO_NAMES: CatalogNames = {
  shows: () => false,
  namesHidden: () => true,
};

/** What one reader is told of a flag. */
export const shownFlag = z.object({
  tag: z.string(),
  /** policy_tags.lineage_untagged or policy_tags.upstream_untagged. */
  code: z.string(),
  /** The upstream column carrying the tag; null when you may not see it. */
  origin: z.string().nullable(),
  /** The mb tags apply command that fixes it, or who can name it. */
  suggestion: z.string(),
});
export type ShownFlag = z.infer<typeof shownFlag>;

/** Given in place of a suggestion that would name something the reader may not see. */
const hiddenNames = (tag: string, originShown: boolean) =>
  originShown
    ? `The fix for ${tag} names something that is not shown to you here. The project's own check gives it in full.`
    : `This column is built from one that carries ${tag} and is not shown to you here. The project's own check names it: declare the tag on this column, or declassify it with a reason.`;

/**
 * A flag as one reader may read it. A column may be visible while what it
 * reads is not, or is a relation the catalog does not know: the flag then
 * keeps its tag and drops the names. A suggestion is shown only to who may see
 * every relation it lists, so one written without that list, by an older core,
 * is left out until the next run writes its flags again. Every answer that
 * says why a column is locked goes through here. `column` is the flagged column
 * itself, given where the reader may not see it, as in a refusal: a suggestion
 * can name it alone, as in "Declare cost under orders's columns", so it goes
 * with the column.
 */
export function flagShownTo(
  flag: Pick<
    LineageFlag,
    "tag" | "code" | "origin" | "suggestion" | "relations"
  >,
  names: CatalogNames,
  column?: string,
): ShownFlag {
  const shown = names.shows(flag.origin);
  const hidden =
    (column !== undefined && !names.shows(column)) ||
    // One cut at the limit may end inside the origin's name.
    (!shown &&
      (flag.suggestion.length >= MOST_TEXT ||
        flag.suggestion.toLowerCase().includes(flag.origin.toLowerCase()))) ||
    flag.relations === null ||
    !flag.relations.every((relation) => names.shows(relation)) ||
    names.namesHidden(flag.suggestion);
  return {
    tag: flag.tag,
    code: flag.code,
    origin: shown ? flag.origin : null,
    suggestion: hidden ? hiddenNames(flag.tag, shown) : flag.suggestion,
  };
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
  origin: z.string().max(1024).nullable(),
  suggestion: z.string().max(1024),
});
export type WithheldField = z.infer<typeof withheldField>;

export const withheldFields = z
  .array(withheldField)
  .optional()
  .describe(
    "Columns left out for every caller because the project's lineage check flags them (policy_tags.lineage_untagged): one entry per flagged tag, with the upstream column carrying it (origin, null when you may not see it) and how to fix it (suggestion). Absent when nothing is flagged.",
  );

/** The withheld entries of flagged columns, by field. */
export function withheldEntries(
  flags: ReadonlyMap<string, readonly LineageFlag[]>,
  names: CatalogNames,
): WithheldField[] {
  return [...flags].flatMap(([field, each]) =>
    each.map((flag) => ({ field, ...flagShownTo(flag, names) })),
  );
}

/** The flag behind each refusal that still names nothing (nameRefusal). */
const unnamed = new WeakMap<
  ServiceError,
  { flag: LineageFlag; field: string | undefined }
>();

/**
 * The refusal of a request that would read a flagged column. What refuses a
 * plan knows no reader, and the flag may sit on a model of a dataset they may
 * not see, so without `names` it names neither the column nor its upstream.
 * Whoever answers the request names them with nameRefusal.
 */
export function lineageUntaggedRefusal(
  flag: LineageFlag,
  field?: string,
  names: CatalogNames = NO_NAMES,
): ServiceError {
  const { origin, suggestion } = flagShownTo(flag, names, flag.column);
  const column = names.shows(flag.column) ? flag.column : null;
  const refusal = new ServiceError(
    403,
    LINEAGE_UNTAGGED,
    `${column ?? "A column this request reads"} is derived from ${origin ?? "an upstream column"}, which carries the policy tag ${flag.tag}, and does not declare it, so it is denied for everyone until the project declares it.`,
    undefined,
    {
      field: field ?? column ?? "aql",
      value: flag.tag,
      rule: `A column whose lineage reaches a column carrying a tag carries the tag too or declassifies it with a reason (${flag.code}${origin === null ? "" : `, upstream ${origin}`}). Masking applies only declared tags, so an undeclared path is denied for every caller, admins included.`,
      suggestion,
    },
  );
  if (names === NO_NAMES) unnamed.set(refusal, { flag, field });
  return refusal;
}

/**
 * `error` with the names its reader may see, when it is the refusal above;
 * any other error as it is. The names are read only then, and a read of them
 * that fails leaves the refusal naming nothing.
 */
export async function nameRefusal<E>(
  error: E,
  names: () => Promise<CatalogNames>,
): Promise<E | ServiceError> {
  const about = error instanceof ServiceError ? unnamed.get(error) : undefined;
  if (about === undefined) return error;
  try {
    return lineageUntaggedRefusal(about.flag, about.field, await names());
  } catch {
    return error;
  }
}
