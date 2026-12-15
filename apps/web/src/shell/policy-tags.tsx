import { Link } from "@tanstack/react-router";
import { Fragment, type ReactNode, useId } from "react";
import type { operations } from "../api/schema";

/** A policy tag as catalog answers carry it. */
export type PolicyTagNote = NonNullable<
  operations["get_metric"]["responses"][200]["content"]["application/json"]["policy_tags"]
>[number];

type Mask = Extract<PolicyTagNote, { masked: true }>["mask"];

/** A tag the catalog sync's lineage check locks a column with. */
export type LineageLock = NonNullable<
  operations["get_metric"]["responses"][200]["content"]["application/json"]["policy_tags_lineage_untagged"]
>[number];

const MASK_WORDS: Record<Mask, string> = {
  sha256: "hashed",
  sha256_number: "hashed",
  deny: "hidden",
  null: "hidden",
  constant: "hidden",
  round: "rounded",
  last4: "last 4",
  year: "year only",
};

/** What a masked tag's chip says: the caller's view of the values. */
function maskPhrase(mask: Mask): string {
  return `${MASK_WORDS[mask]} for you`;
}

/**
 * A masked value's title, such as "Hashed: you can't unmask pii", for the
 * cells of a column the reader sees masked.
 */
export function maskedValueTitle(
  tags: readonly { tag: string; mask: Mask }[],
): string {
  return tags
    .map(({ tag, mask }) => {
      const word = MASK_WORDS[mask];
      return `${word.charAt(0).toUpperCase()}${word.slice(1)}: you can't unmask ${tag}`;
    })
    .join("; ");
}

/** A masked value's look: muted ink on the sunken role, with a dashed edge. */
export const MASKED_VALUE =
  "inline-block max-w-full rounded border border-dashed border-border bg-sunken px-1 font-mono text-ink-secondary";

/** The column a lock comes from, in words: the API names only one the reader may see. */
export const lockOrigin = (origin: string | null) =>
  origin ?? "a column you can't see";

/** What a lock means, in words, without the command that fixes it. */
export function lockSentence(lock: LineageLock): string {
  return `Locked for everyone: derived from ${lockOrigin(lock.origin)}, which carries ${lock.tag}, without declaring it.`;
}

/**
 * How to clear a lock: the commands as code, or the API's own words where it
 * names no command because the column behind the lock is hidden from the reader.
 */
export function LockFix({
  lock,
  fixes = [lock.suggestion],
}: {
  lock: Pick<LineageLock, "code" | "origin" | "suggestion">;
  fixes?: readonly string[];
}) {
  return (
    <details className="mt-0.5">
      <summary className="cursor-pointer text-ink">How to fix</summary>
      <span className="mt-1 block">
        The lineage check refuses it ({lock.code}).
        {lock.origin === null ? "" : " Run:"}
      </span>
      {fixes.map((fix) =>
        lock.origin === null ? (
          <span key={fix} className="mt-1 block">
            {fix}
          </span>
        ) : (
          <code key={fix} className="mt-1 block whitespace-pre-wrap">
            {fix}
          </code>
        ),
      )}
    </details>
  );
}

function LockIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      className="me-1 inline h-3 w-3 align-[-1px]"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
    >
      <rect x="3" y="7" width="10" height="7" rx="1.5" />
      <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
    </svg>
  );
}

/**
 * A lineage lock as a note in the body font: what it means, then the fix
 * behind a disclosure, where only the command is mono. `fixes` lists each
 * command when one note stands for several columns.
 */
export function LockNote({
  lock,
  fixes,
  className = "",
}: {
  lock: LineageLock;
  fixes?: readonly string[];
  className?: string;
}) {
  return (
    <span
      className={`block font-sans text-meta text-ink-secondary [overflow-wrap:anywhere] ${className}`}
      data-policy-tags-note="lineage"
      data-policy-tag-lock={lock.tag}
      role="note"
    >
      <LockIcon />
      {lockSentence(lock)}
      <LockFix lock={lock} {...(fixes && { fixes })} />
    </span>
  );
}

/** The fallback and unfit-mask warnings, so a column's masking caveat can show apart from its chips. */
export function PolicyTagsNotes({
  fallback = false,
  unfit = [],
}: {
  fallback?: boolean | null;
  unfit?: readonly string[] | null;
}) {
  const denied = [...new Set(unfit)];
  return (
    <>
      {fallback ? (
        <span
          className="text-meta text-ink-secondary"
          data-policy-tags-note="fallback"
        >
          Every tag of its mart: its references could not be resolved
        </span>
      ) : null}
      {denied.length > 0 ? (
        <span
          className="text-meta text-ink-secondary [overflow-wrap:anywhere]"
          data-policy-tags-note="unfit"
        >
          {denied.join(", ")}: mask does not fit this column; denied
        </span>
      ) : null}
    </>
  );
}

/** A tag's name as a chip that opens the tag's own page. */
export function PolicyTagChip({
  name,
  describedBy,
  focusable = true,
  unfit = false,
  children,
}: {
  name: string;
  describedBy?: string;
  focusable?: boolean;
  unfit?: boolean;
  children?: ReactNode;
}) {
  return (
    <Link
      to="/catalog/policy-tags/$name"
      params={{ name }}
      className="badge max-w-full text-left [overflow-wrap:anywhere]"
      data-policy-tag={name}
      data-policy-tag-unfit={unfit ? "true" : undefined}
      tabIndex={focusable ? undefined : -1}
      aria-describedby={describedBy}
    >
      {name}
      {children}
    </Link>
  );
}

/**
 * One chip per column policy tag a field or column carries. A tag the caller
 * may not unmask also says what they get instead ("hashed for you"); one they
 * may unmask shows only its name. The tag name stays
 * as written: it is what a person types in `mb tags`. Each chip describes
 * itself with the tag's description from access/policy_tags.yml through
 * aria-describedby and opens the tag's page, which shows it. A long tag name wraps instead of widening the row.
 *
 * Beside the chips it says when the catalog gave the tags by its fallback for
 * unknown lineage, and which tags' masks cannot apply to the column's type,
 * which masking denies.
 *
 * A lineage lock denies the column to everyone, so it shows instead of its
 * tag's chip, and no other chip says what the caller gets instead. With
 * `compact`, as on a lineage card or under a note shown once for a table, a
 * lock is a "Locked: <tag>" chip whose full note is its description.
 */
export function PolicyTags({
  tags,
  fallback = false,
  unfit = [],
  lineage = [],
  compact = false,
  focusable = true,
  notes = true,
  className = "",
}: {
  tags?: readonly PolicyTagNote[] | null;
  fallback?: boolean | null;
  unfit?: readonly string[] | null;
  /**
   * The tags the catalog sync's lineage check says the column must carry and
   * does not declare: locked for everyone, with the command that fixes it.
   */
  lineage?: readonly LineageLock[] | null;
  compact?: boolean;
  /**
   * False for a copy of the chips hidden from assistive technology, such as
   * a phone card's label: the chips stay links, out of the tab order.
   */
  focusable?: boolean;
  /** False when the page shows the fallback and unfit warnings elsewhere; the chips stay marked. */
  notes?: boolean;
  className?: string;
}) {
  const id = useId();
  const locks = lineage ?? [];
  if (!tags?.length && locks.length === 0) return null;
  const locked = new Set(locks.map((lock) => lock.tag));
  const chipped = (tags ?? []).filter((tag) => !locked.has(tag.name));
  const denied = new Set(unfit);
  return (
    <span
      className={`inline-flex min-w-0 max-w-full flex-wrap items-center gap-1 ${className}`}
      role="group"
      aria-label="Policy tags"
    >
      {chipped.map((tag, index) => {
        const note = `${id}-${String(index)}`;
        return (
          <Fragment key={tag.name}>
            <PolicyTagChip
              name={tag.name}
              describedBy={note}
              focusable={focusable}
              unfit={denied.has(tag.name)}
            >
              {tag.masked && locks.length === 0 ? (
                <span
                  className="ml-1 opacity-80"
                  data-policy-tag-mask={tag.mask}
                >
                  {maskPhrase(tag.mask)}
                </span>
              ) : null}
            </PolicyTagChip>
            <span id={note} className="sr-only">
              {tag.description ?? `Policy tag ${tag.name}`}
            </span>
          </Fragment>
        );
      })}
      {notes && <PolicyTagsNotes fallback={fallback} unfit={unfit} />}
      {locks.map((lock, index) =>
        compact ? (
          <Fragment key={lock.tag}>
            <span
              className="badge max-w-full [overflow-wrap:anywhere]"
              data-policy-tag-lock={lock.tag}
              title={lockSentence(lock)}
              aria-describedby={`${id}-lock-${String(index)}`}
            >
              <LockIcon />
              Locked: {lock.tag}
            </span>
            <span id={`${id}-lock-${String(index)}`} className="sr-only">
              {lockSentence(lock)}
            </span>
          </Fragment>
        ) : (
          <LockNote key={lock.tag} lock={lock} className="basis-full" />
        ),
      )}
    </span>
  );
}
