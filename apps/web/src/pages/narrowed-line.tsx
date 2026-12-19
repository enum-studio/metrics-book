import { sentence } from "../shell/text";
import { namesText } from "./narrowing";

/**
 * The quiet line over a narrowed list: what narrows it, and a way to every
 * value until the list closes. Its status is always there, so a screen reader
 * hears both the narrowing and the change to all values.
 */
export function NarrowedLine({
  by,
  all,
  showAll,
}: {
  /** The names of the filters that narrow the list; empty where none does. */
  by: readonly string[];
  all: boolean;
  showAll: () => void;
}) {
  const shown = by.length > 0 && !all;
  return (
    <div className={shown ? "pop-narrowed" : "sr-only"}>
      <p role="status">
        {all
          ? "Showing all values"
          : shown
            ? `Narrowed by ${namesText(by.map(sentence))}`
            : ""}
      </p>
      {shown && (
        <button type="button" className="pop-show-all" onClick={showAll}>
          Show all
        </button>
      )}
    </div>
  );
}
