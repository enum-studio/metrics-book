import { Rows3 } from "lucide-react";
import { createContext, type ReactNode } from "react";
import { useRowsOpener, type RowsTarget } from "./open";
import "./rows.css";

const SEE_ROWS = "See the rows";

/** What a click on the number does, for a title of the number's own to add. */
export const RowsTitle = createContext<string | null>(null);

/** A number that opens its rows where it has any, and the plain number elsewhere. */
export function RowsNumber({
  target,
  children,
}: {
  target: RowsTarget | null;
  children: ReactNode;
}) {
  const open = useRowsOpener();
  if (open === undefined || target === null) return children;
  return (
    <button
      type="button"
      className="rows-number"
      title={SEE_ROWS}
      onClick={(event) => {
        event.stopPropagation();
        open(target, event.currentTarget);
      }}
    >
      <RowsTitle value={SEE_ROWS}>{children}</RowsTitle>
    </button>
  );
}

/** A tile's own small control: a click anywhere else on the tile opens the metric. */
export function SeeRowsButton({ target }: { target: RowsTarget | null }) {
  const open = useRowsOpener();
  if (open === undefined || target === null) return null;
  return (
    <button
      type="button"
      className="icon-button rows-button"
      aria-label={`${SEE_ROWS}: ${target.label}`}
      title={SEE_ROWS}
      onClick={(event) => {
        open(target, event.currentTarget);
      }}
    >
      <Rows3 size={15} aria-hidden="true" />
    </button>
  );
}
