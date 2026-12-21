import { createContext, use } from "react";
import { usePdfLayout, usePrintMode } from "../print-mode";
import { PreviewIdentity } from "../preview-context";

/** Whether figures stand in full: a block's large view has the room for them. */
export const FullFigures = createContext(false);

/**
 * A number in a grid of them, short enough to compare at a glance, with the
 * full one on hover and for a screen reader. The large view and a file (PDF,
 * PowerPoint, statement) show the full one: a file has no hover.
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
  if (use(FullFigures) || file || print || pdf || short === null) return full;
  return (
    <span title={full}>
      <span aria-hidden="true">{short}</span>
      {/* Left out of a copied selection, which takes what is seen. */}
      <span className="sr-only select-none">{full}</span>
    </span>
  );
}
