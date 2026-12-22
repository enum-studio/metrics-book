/** What an empty cell of a table, a pivot or a statement shows: an en dash. */
export const NO_VALUE_MARK = "\u2013";

/**
 * A cell with nothing in it. The mark is for the eye; the cell's name is for a
 * screen reader and for the page's tests, which read "No value".
 */
export function NoValue({ className }: { className?: string }) {
  return (
    <span className={className} aria-label="No value">
      <span aria-hidden="true">{NO_VALUE_MARK}</span>
    </span>
  );
}
