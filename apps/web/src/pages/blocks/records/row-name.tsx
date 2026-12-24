/* What an action is for: the row by its name, as the api read it for this person. */
import type { LeavingRow } from "../../../api/client";
import { spelled } from "../../../reports/unseen";

type Name = Partial<NonNullable<LeavingRow["name"]>> | undefined;

/** What the row is called, where something other than its key says which it is. */
export const calledBy = (name: Name, entityKey: string) =>
  name?.hidden === true ||
  name?.not_in_data === true ||
  name?.text === entityKey
    ? undefined
    : (name?.text ?? undefined);

/**
 * The name first and the key small beside it, or the key alone where nothing names the
 * row. Words wrap; only a word or a key too long for a line of its own breaks.
 */
export function RowName({
  name,
  was,
  entityKey,
  alone = false,
  missing = "Not in our data yet, so check the number",
}: {
  name: Name;
  /** What it was called when the person last saw it, where that is another name. */
  was?: string | null | undefined;
  entityKey: string;
  /** The name without its key, which the caller puts elsewhere. */
  alone?: boolean;
  /** What stands beside a key that no row has: advice for whoever is about to confirm. */
  missing?: string;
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
        {key} <span className={aside}>{missing}</span>
      </span>
    );
  const text = calledBy(name, entityKey);
  if (text === undefined)
    return <span className="[overflow-wrap:anywhere]">{key}</span>;
  return (
    <span className="[overflow-wrap:anywhere]">
      {was != null && was !== text && (
        <>
          <bdi>{spelled(was)}</bdi> to{" "}
        </>
      )}
      <bdi>{spelled(text)}</bdi>
      {!alone && (
        <>
          {" "}
          <span className={aside}>({key})</span>
        </>
      )}
    </span>
  );
}
