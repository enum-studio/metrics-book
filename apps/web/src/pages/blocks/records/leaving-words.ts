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

/** A label inside a sentence: "the price", and "the SKU" as it is. */
const inSentence = (label: string) =>
  `the ${/^\p{Lu}(?:\p{Ll}|\P{L}|$)/u.test(label) ? label.charAt(0).toLowerCase() + label.slice(1) : label}`;

/**
 * Why nothing of the row may be sent, and whom to ask, for the person. The api's own
 * sentence is written for who maintains the action: it names keys of the action's file.
 */
export function rowStaysWords({ kind, detail }: ApiError): {
  why: string;
  advice: string;
} {
  const maintainer = "Ask whoever looks after this action.";
  if (kind === "actions.row_too_large")
    return { why: "This row holds more than can be sent.", advice: maintainer };
  const names =
    detail?.columns?.map(({ name, label }) => label ?? inWords(name)) ??
    (typeof detail?.value === "string"
      ? detail.value.split(", ").map(inWords)
      : []);
  const said = new Intl.ListFormat("en-GB").format(
    names.map((name) => inSentence(spelled(name))),
  );
  const one = names.length < 2;
  if (kind === "actions.row_unsendable")
    return {
      why: `${said === "" ? "A value of this row" : said.charAt(0).toUpperCase() + said.slice(1)} ${one ? "holds" : "hold"} a character that cannot be sent.`,
      advice: maintainer,
    };
  return {
    why: `This needs ${said === "" ? "a value of the row" : said}, which ${one ? "is" : "are"} hidden from you.`,
    advice: `Ask someone who may see ${one ? "it" : "them"} to do it, or ask for access.`,
  };
}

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
        : name?.not_in_data === true
          ? "is not in our data yet"
          : "has no name";
  return `${lost || before !== undefined ? "" : "Nothing was done. "}The row this is for ${now}${
    before === undefined ? "" : ` now${lost ? "" : ", and nothing was done"}`
  }. Check that it is the one you mean, then confirm${before === undefined ? "" : " again"}.`;
}

/** The columns, by the words a person reads, whose value is another one than before. */
const changedNames = (now: LeavingRow, before: LeavingRow) =>
  now.columns
    .filter(({ name, value }) => {
      const was = before.columns.find((each) => each.name === name);
      return was === undefined || was.value !== value;
    })
    .map(({ name, label }) => label ?? inWords(name));

const listed = (names: readonly string[]) =>
  names.length > 3
    ? `${String(names.length)} values of this row`
    : new Intl.ListFormat("en-GB").format(names);

/** For a send that is continued: what of the row is not as it was first sent. */
export const changedSince = (now: LeavingRow, before: LeavingRow) =>
  `${listed(changedNames(now, before))} changed since you first sent this. Check the values, then confirm.`;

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
    ...changedNames(now, before),
  ];
  const what = names.length === 0 ? "What this action sends" : listed(names);
  return `${what} changed since you saw this row${nothing}. Check the values, then confirm again.`;
}
