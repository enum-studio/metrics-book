/* The words around what an action sends of its row (leaving-row.tsx shows the values). */
import type { ApiError, LeavingRow } from "../../../api/client";
import { sentence } from "../../../shell/text";

export const ALSO_SENT = "Also sent from this row";

/** The refusals of a press that ask the person to confirm the values they carry. */
const ASKS = new Set(["actions.row_unconfirmed", "actions.row_changed"]);
/** Those that say the row may not or cannot be sent, whoever confirms it. */
const STAYS = new Set([
  "actions.row_held",
  "actions.row_too_large",
  "actions.row_unsendable",
]);
export const asksForRow = ({ kind }: ApiError) => ASKS.has(kind);
export const rowStays = ({ kind }: ApiError) => STAYS.has(kind);

/** A column in words, for one the catalog has no label for. */
export const inWords = (name: string) =>
  sentence(name.slice(name.lastIndexOf(".") + 1));

/** The api's sentence with the columns it names in words. */
export const columnsInWords = (text: string, columns: readonly string[]) =>
  // The longest first: one name may start another.
  [...columns]
    .sort((a, b) => b.length - a.length)
    .reduce((said, name) => said.replaceAll(name, inWords(name)), text);

/** One sentence on what is asked again after a press that sent nothing. */
export function askedAgain(
  now: LeavingRow,
  before: LeavingRow | undefined,
  /** An earlier try got no answer, so only this one surely sent nothing. */
  lost: boolean,
) {
  if (before === undefined)
    return `${lost ? "" : "Nothing was sent. "}Values of the row go with this too. Check them, then confirm.`;
  const nothing = lost ? "" : ", and nothing was sent";
  const names = now.columns
    .filter(({ name, value }) => {
      const was = before.columns.find((each) => each.name === name);
      return was === undefined || was.value !== value;
    })
    .map(({ name, label }) => label ?? inWords(name));
  const what =
    names.length === 0
      ? "What this action sends"
      : names.length > 3
        ? `${String(names.length)} values of this row`
        : new Intl.ListFormat("en-GB").format(names);
  return `${what} changed since you saw this row${nothing}. Check the values, then confirm again.`;
}
