import { useContext } from "react";
import { PreviewIdentity } from "../preview-context";

/**
 * The button that opens the rest of a list of metrics. A file or a picture has
 * nothing to press, so there it says how much of the list is shown.
 */
export function ShowAll({
  show,
  total,
  expanded,
  onChange,
  className = "",
}: {
  show: number;
  total: number;
  expanded: boolean;
  onChange: (expanded: boolean) => void;
  className?: string;
}) {
  if (useContext(PreviewIdentity) !== undefined)
    return (
      <p className={`text-meta text-ink-muted ${className}`}>
        {show} of {total} metrics
      </p>
    );
  return (
    <button
      type="button"
      className={`mb-button ${className}`}
      aria-expanded={expanded}
      onClick={() => {
        onChange(!expanded);
      }}
    >
      {expanded
        ? `Show the first ${String(show)}`
        : `Show all ${String(total)}`}
    </button>
  );
}
