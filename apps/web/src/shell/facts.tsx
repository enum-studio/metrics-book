import type { ReactNode } from "react";
import "../catalog/metric/definition.css";

/** A titled group of facts in a detail page's side column. */
export function SideGroup({
  title,
  across = false,
  children,
}: {
  title: string;
  /** Short facts stand side by side where the side column sits under the text. */
  across?: boolean;
  children: ReactNode;
}) {
  return (
    <section aria-label={title}>
      <h2 className="mb-2 text-meta font-medium text-ink-secondary">{title}</h2>
      <dl
        className={
          across
            ? "facts grid grid-cols-2 gap-4 md:grid-cols-4 lg:grid-cols-1"
            : "facts"
        }
      >
        {children}
      </dl>
    </section>
  );
}

/** Where a fact comes from shows on hover or focus; see `.fact-src` in definition.css. */
export function Fact({
  name,
  source,
  children,
}: {
  name: string;
  source: "git" | "app" | "measured";
  children: ReactNode;
}) {
  return (
    <div data-source={source}>
      <dt>{name}</dt>
      <dd>{children}</dd>
    </div>
  );
}
