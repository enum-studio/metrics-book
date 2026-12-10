import { ChevronLeft, ChevronRight, ListTree } from "lucide-react";
import { type MouseEvent, type ReactNode, useId, useState } from "react";
import { GuidesTree, TreeLink, useGuideTree } from "./nav";
import "./guides.css";

export const CONTENTS_LABEL = "Guide contents";

/**
 * Below 48rem of sheet the tree folds into "Guide contents" above the page:
 * the same tree, opened inline; choosing a page closes it.
 */
function Contents() {
  const [open, setOpen] = useState(false);
  const panel = useId();
  const choose = (event: MouseEvent<HTMLDivElement>) => {
    if (event.target instanceof Element && event.target.closest("a"))
      setOpen(false);
  };
  return (
    <div className="guides-layout-contents" data-guide-contents>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={panel}
        className="mb-button"
        onClick={() => {
          setOpen(!open);
        }}
      >
        <ListTree size={16} strokeWidth={1.75} aria-hidden="true" />
        {CONTENTS_LABEL}
      </button>
      {open && (
        // The clicks are the links' own; this only closes the panel after one.
        <div
          id={panel}
          className="guides-layout-contents-panel"
          onClick={choose}
        >
          <GuidesTree />
        </div>
      )}
    </div>
  );
}

/**
 * Previous and Next at the foot of a page in Guides, in the tree's flat
 * order, Overview first: the first row has no Previous, the last no Next.
 */
export function GuidePager() {
  const { flat, current } = useGuideTree();
  if (current === undefined) return null;
  const index = flat.indexOf(current);
  const previous = flat[index - 1];
  const next = flat[index + 1];
  if (previous === undefined && next === undefined) return null;
  return (
    <nav aria-label="Previous and next" className="guides-pager">
      {previous !== undefined && (
        <TreeLink row={previous} rel="prev" className="guides-pager-card">
          <span className="guides-pager-label">
            <ChevronLeft size={14} strokeWidth={1.75} aria-hidden="true" />
            Previous
          </span>
          <span className="guides-pager-title">{previous.title}</span>
        </TreeLink>
      )}
      {next !== undefined && (
        <TreeLink
          row={next}
          rel="next"
          className="guides-pager-card guides-pager-next"
        >
          <span className="guides-pager-label">
            Next
            <ChevronRight size={14} strokeWidth={1.75} aria-hidden="true" />
          </span>
          <span className="guides-pager-title">{next.title}</span>
        </TreeLink>
      )}
    </nav>
  );
}

/**
 * Every screen of Guides inside the sheet, as the docs lay out a page: the
 * tree on the left, the page in the middle with Previous and Next at its
 * foot, and a guide's "On this page" on the right. The sheet's own width
 * decides (container queries in guides.css and guide.css): the tree from
 * 48rem, "On this page" from 64rem; below, each folds away.
 */
export function GuidesLayout({ children }: { children: ReactNode }) {
  return (
    <div className="guides-layout" data-guides-layout>
      <div className="guides-layout-grid">
        <aside aria-label="Guides contents" className="guides-layout-tree">
          <GuidesTree />
        </aside>
        <div className="guides-layout-page">
          <Contents />
          {children}
          <GuidePager />
        </div>
      </div>
    </div>
  );
}
