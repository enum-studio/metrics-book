import { Link } from "@tanstack/react-router";
import type { PageFamily } from "./data";

/**
 * The pages of one family as tabs under the header: the parent's own content
 * first, then its sub pages. On a phone the row scrolls sideways on its own,
 * with no scrollbar, and the page itself never does. The bottom rule is a
 * one-pixel background line in the border role, painted under the tabs, so
 * the open tab's line covers it and is not clipped by the scrolling box.
 * An entity page's tabs come with its key in each path, so every tab is read
 * for the same entity; filters follow through the shared filter state.
 */
export function PageTabs({
  family,
  open,
  row,
  className,
}: {
  family: PageFamily;
  open: string;
  /** The layout's row of the tabs, where they have one of their own. */
  row?: { name?: string | undefined; classes: string | undefined };
  /** The tabs part's own class in the layout. */
  className?: string | undefined;
}) {
  return (
    <nav
      aria-label={`Pages in ${family.title}`}
      className={`tabs mb-3 max-w-full flex-nowrap gap-x-1 overflow-x-auto overscroll-x-contain border-b-0 bg-[linear-gradient(var(--mb-border),var(--mb-border))] bg-[length:100%_1px] bg-bottom bg-no-repeat [scrollbar-width:none] [&::-webkit-scrollbar]:hidden ${[row?.classes, className].filter(Boolean).join(" ")}`}
      data-mb-part="tabs"
      data-mb-row={row?.name}
    >
      {family.tabs.map((tab) => (
        <Link
          key={tab.path}
          to="/pages/$"
          params={{ _splat: tab.path }}
          className="tab mb-0 shrink-0 px-3 py-2.5 whitespace-nowrap no-underline"
          aria-current={tab.path === open ? "page" : undefined}
          activeOptions={{ exact: true }}
          activeProps={{}}
        >
          {tab.tab}
        </Link>
      ))}
    </nav>
  );
}
