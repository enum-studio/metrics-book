import type { ReactNode } from "react";

/** A linked card on the home: a pinned page, a team page, a curated item. */
export const CARD =
  "flex min-w-0 flex-1 items-center gap-3 rounded-card border border-border bg-surface px-3.5 py-2.5 text-ink hover:bg-state-hover";

/** One section of the home: its title, a count, and what sits at its right. */
export function HomeSection({
  id,
  title,
  count,
  aside,
  wide = true,
  children,
}: {
  id: string;
  title: string;
  count?: number;
  aside?: ReactNode;
  /** Across both columns on a wide screen. */
  wide?: boolean;
  children: ReactNode;
}) {
  const heading = `home-${id}`;
  return (
    <section
      aria-labelledby={heading}
      data-home-section={id}
      className={`min-w-0 ${wide ? "xl:col-span-2" : ""}`}
    >
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 id={heading} className="section-title">
          {title}
          {count !== undefined && (
            <span className="ml-2 text-meta font-normal text-ink-muted tabular-nums">
              {count}
            </span>
          )}
        </h2>
        {aside !== undefined && (
          <div className="text-meta text-ink-muted">{aside}</div>
        )}
      </div>
      {children}
    </section>
  );
}

/** A list of rows inside a panel, each row a link that fills it. */
export function RowList({ children }: { children: ReactNode }) {
  return <ul className="panel flex flex-col py-1.5">{children}</ul>;
}

export const ROW =
  "relative flex min-h-10 min-w-0 items-center gap-3 border-b border-border py-1.5 last:border-b-0 max-lg:min-h-(--tap) pointer-coarse:min-h-(--tap)";
export const ROW_LINK =
  "min-w-0 break-words text-ink after:absolute after:inset-0 hover:text-accent";

/**
 * A standalone text link or button: at least 44 by 44 below 1024 px and on a
 * touch screen, its text where it was. The desktop look is unchanged.
 */
export const TAP =
  "max-lg:inline-flex max-lg:min-h-(--tap) max-lg:min-w-(--tap) max-lg:items-center max-lg:justify-center pointer-coarse:inline-flex pointer-coarse:min-h-(--tap) pointer-coarse:min-w-(--tap) pointer-coarse:items-center pointer-coarse:justify-center";
/** The same for a link that truncates, which keeps its box and grows its line. */
export const TAP_LINE =
  "max-lg:min-w-(--tap) max-lg:leading-(--tap) pointer-coarse:min-w-(--tap) pointer-coarse:leading-(--tap)";
/** An icon button: 32 px on a desktop, 44 below 1024 px and on a touch screen. */
export const ICON_BUTTON =
  "grid size-8 shrink-0 cursor-pointer place-items-center rounded-nav-item text-ink-muted hover:bg-state-hover hover:text-ink max-lg:size-(--tap) pointer-coarse:size-(--tap)";
