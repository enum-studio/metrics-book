/* The words around what an action sends of its row (leaving-row.tsx shows the values). */
import type { ApiError, LeavingRow } from "../../../api/client";
import { spelled } from "../../../reports/unseen";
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

/** What the row is called now, where that alone is what the person confirms. */
function calledAgain(
  { name }: LeavingRow,
  before: LeavingRow | undefined,
  lost: boolean,
) {
  const now =
    name?.text != null
      ? `is called "${spelled(name.text)}"`
      : name?.hidden === true
        ? "has a name that is hidden from you"
        : "has no name";
  return `${lost || before !== undefined ? "" : "Nothing was done. "}The row this is for ${now}${
    before === undefined ? "" : ` now${lost ? "" : ", and nothing was done"}`
  }. Check that it is the one you mean, then confirm${before === undefined ? "" : " again"}.`;
}

/** One sentence on what is asked again after a press that sent nothing. */
export function askedAgain(
  now: LeavingRow,
  before: LeavingRow | undefined,
  /** An earlier try got no answer, so only this one surely sent nothing. */
  lost: boolean,
) {
  if (now.columns.length === 0) return calledAgain(now, before, lost);
  if (before === undefined)
    return `${lost ? "" : "Nothing was sent. "}Values of the row go with this too. Check them, then confirm.`;
  const nothing = lost ? "" : ", and nothing was sent";
  const names = [
    ...(now.name?.text === before.name?.text &&
    now.name?.hidden === before.name?.hidden
      ? []
      : ["The name"]),
    ...now.columns
      .filter(({ name, value }) => {
        const was = before.columns.find((each) => each.name === name);
        return was === undefined || was.value !== value;
      })
      .map(({ name, label }) => label ?? inWords(name)),
  ];
  const what =
    names.length === 0
      ? "What this action sends"
      : names.length > 3
        ? `${String(names.length)} values of this row`
        : new Intl.ListFormat("en-GB").format(names);
  return `${what} changed since you saw this row${nothing}. Check the values, then confirm again.`;
}
