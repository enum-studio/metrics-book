import { Link } from "@tanstack/react-router";
import { createContext, use } from "react";
import { RowsTitle } from "../../rows/number";
import { otherPageSearch } from "../../url-state";
import { usePdfLayout, usePrintMode } from "../print-mode";
import { Presenting, PreviewIdentity } from "../preview-context";

/** Whether figures stand in full: a block's large view has the room for them. */
export const FullFigures = createContext(false);

/** The page a table's row opens as a whole, for the numbers in it. */
export const RowPage = createContext<RowTarget | null>(null);
/** An entity page's path, or our address of an app's entry. */
export type RowTarget = string | { href: string };

/**
 * A number in a grid of them, short enough to compare at a glance, with the
 * full one on hover and for a screen reader. The large view, Present, which
 * has no large view, and a file (PDF, PowerPoint, statement) show the full one.
 *
 * In a row that opens as a whole the row's link lies over its cells
 * (link-card.css) and takes the hover, so there the short number is that link
 * once more, for a pointer alone: no stop for the keyboard, and not read out.
 */
export function Figure({
  full,
  short,
}: {
  full: string;
  /** Null when the full one is short already. */
  short: string | null;
}) {
  const file = use(PreviewIdentity) !== undefined;
  const print = usePrintMode() !== null;
  const pdf = usePdfLayout();
  const whole = use(FullFigures);
  const presenting = use(Presenting);
  const page = use(RowPage);
  const rows = use(RowsTitle);
  if (whole || presenting || file || print || pdf || short === null)
    return full;
  return (
    <span title={rows === null ? full : `${full}. ${rows}`}>
      {page === null ? (
        <span aria-hidden="true">{short}</span>
      ) : typeof page === "string" ? (
        <Link
          to="/pages/$"
          params={{ _splat: page }}
          search={(previous) => otherPageSearch(previous)}
          tabIndex={-1}
          aria-hidden="true"
        >
          {short}
        </Link>
      ) : (
        <a href={page.href} tabIndex={-1} aria-hidden="true">
          {short}
        </a>
      )}
      {/* Left out of a copied selection, which takes what is seen. */}
      <span className="sr-only select-none">{full}</span>
    </span>
  );
}
