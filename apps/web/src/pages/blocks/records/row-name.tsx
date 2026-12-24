/* What an action is for: the row by its name, as the api read it for this person. */
import type { LeavingRow } from "../../../api/client";
import { spelled } from "../../../reports/unseen";

/**
 * The name first and the key small beside it, or the key alone where nothing names the
 * row. Words wrap; only a word or a key too long for a line of its own breaks.
 */
export function RowName({
  name,
  was,
  entityKey,
}: {
  name: Partial<NonNullable<LeavingRow["name"]>> | undefined;
  /** What it was called when the person last saw it, where that is another name. */
  was?: string | null | undefined;
  entityKey: string;
}) {
  // Marks that draw nothing or turn the text around are written out, and each part
  // stands by itself, so a name cannot pose as the key beside it.
  const key = <bdi>{spelled(entityKey)}</bdi>;
  const aside = "text-meta font-normal text-ink-secondary";
  if (name?.hidden === true)
    return (
      <span className="[overflow-wrap:anywhere]">
        {key}{" "}
        <span className={`${aside} whitespace-nowrap`}>
          name hidden from you
        </span>
      </span>
    );
  if (name?.not_in_data === true)
    return (
      <span className="[overflow-wrap:anywhere]">
        {key}{" "}
        <span className={aside}>Not in our data yet, so check the number</span>
      </span>
    );
  if (name?.text == null || name.text === entityKey)
    return <span className="[overflow-wrap:anywhere]">{key}</span>;
  return (
    <span className="[overflow-wrap:anywhere]">
      {was != null && was !== name.text && (
        <>
          <bdi>{spelled(was)}</bdi> to{" "}
        </>
      )}
      <bdi>{spelled(name.text)}</bdi> <span className={aside}>({key})</span>
    </span>
  );
}
