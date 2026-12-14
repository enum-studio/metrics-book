import type { ReactNode } from "react";
import { LinkCard } from "../shell/link-card";

/**
 * Names with what they mean, in one bordered box: a title bar names what the
 * rows belong to, so two boxes never read as one list. The definition sits
 * beside the name where the box has room and under it where it has not.
 */
export function DefinitionRows({
  title,
  count,
  label,
  children,
}: {
  /** The title bar's heading; a page with one box leaves it out. */
  title?: string;
  count?: number;
  /** What a screen reader calls the box; the title by default. */
  label?: string;
  children: ReactNode;
}) {
  return (
    <section
      aria-label={label ?? title}
      className="@container min-w-0 overflow-hidden rounded-card border border-border bg-surface"
    >
      {title !== undefined && (
        <h3 className="flex items-baseline gap-2 border-b border-border bg-sunken px-4 py-2.5 font-semibold text-ink">
          {title}
          <span className="text-meta font-normal text-ink-muted tabular-nums">
            {count}
          </span>
        </h3>
      )}
      <ul className="divide-y divide-border">{children}</ul>
    </section>
  );
}

/** One row. `name` holds its one `LINK_CARD_TARGET` link, which opens the whole row. */
export function DefinitionRow({
  name,
  mark,
  note,
  children,
}: {
  name: ReactNode;
  /** A short label after the name. */
  mark?: ReactNode;
  /** A quiet line under the definition. */
  note?: ReactNode;
  children: ReactNode;
}) {
  return (
    <LinkCard
      as="li"
      className="grid gap-x-6 gap-y-0.5 px-4 py-2.5 @2xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]"
    >
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1 self-start font-medium">
        {name}
        {mark}
      </div>
      <div className="min-w-0 text-ink-secondary">
        {children}
        {note !== undefined && (
          <p className="mt-0.5 text-meta text-ink-muted">{note}</p>
        )}
      </div>
    </LinkCard>
  );
}
