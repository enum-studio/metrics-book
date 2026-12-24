/**
 * The body's columns (docs/specs/2026-12-18-page-layouts.md, L2): side by side
 * from 1024, each as wide as its share of six, and below that stacked in the
 * layout's order. The document keeps the order they are seen in, so the keys
 * and the section numbers follow the eye; a column keeps its key, so nothing
 * in it is read again as the window crosses 1024.
 */
import {
  type CSSProperties,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { classNames } from "./classes";
import type { Column } from "./placement";
import "./columns.css";

/**
 * Where a sticky column holds: under the filters' bar while that stays in view.
 * Null for a column taller than the window, which scrolls with the page, so
 * nothing is out of reach.
 */
function useHold(sticky: boolean) {
  const box = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState<number | null>(null);
  useLayoutEffect(() => {
    const column = box.current;
    if (!sticky || column === null) return;
    const bar = document.querySelector<HTMLElement>(
      '[data-mb-page] [data-mb-part="filters"]',
    );
    const measure = () => {
      const style = bar === null ? undefined : getComputedStyle(bar);
      const under =
        bar === null || style?.position !== "sticky"
          ? 0
          : (parseFloat(style.top) || 0) + bar.offsetHeight;
      setTop(column.offsetHeight <= window.innerHeight - under ? under : null);
    };
    measure();
    window.addEventListener("resize", measure);
    const watch =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(measure)
        : undefined;
    watch?.observe(column);
    if (bar !== null) watch?.observe(bar);
    return () => {
      window.removeEventListener("resize", measure);
      watch?.disconnect();
    };
  }, [sticky]);
  return { box, top: sticky ? top : null };
}

function SectionColumn({
  column,
  place,
  sticky,
  children,
}: {
  column: Column;
  place: CSSProperties | undefined;
  sticky: boolean;
  children: ReactNode;
}) {
  const { box, top } = useHold(sticky);
  return (
    <div
      ref={box}
      data-mb-column={column.name}
      data-held={top === null ? undefined : ""}
      className={[
        "block-stack relative flex min-w-0 flex-col",
        classNames(column.class),
      ]
        .filter(Boolean)
        .join(" ")}
      style={
        top === null
          ? place
          : ({ ...place, "--column-top": `${String(top)}px` } as CSSProperties)
      }
    >
      {children}
    </div>
  );
}

export function SectionColumns({
  columns,
  stack,
  beside,
  children,
}: {
  columns: readonly Column[];
  /** The order the columns stack in; empty for the file's. */
  stack: readonly string[];
  /** The columns stand side by side. */
  beside: boolean;
  /** The sections of a column. */
  children: (column: Column) => ReactNode;
}) {
  const ordered =
    beside || stack.length === 0
      ? columns
      : columns.toSorted(
          (one, two) => stack.indexOf(one.name) - stack.indexOf(two.name),
        );
  return (
    <div data-section-columns={beside ? "beside" : "stacked"}>
      {ordered.map((column) => (
        <SectionColumn
          key={column.name}
          column={column}
          sticky={beside && column.sticky}
          place={
            beside ? { gridColumn: `span ${String(column.span)}` } : undefined
          }
        >
          {children(column)}
        </SectionColumn>
      ))}
    </div>
  );
}
