/** Names and descriptions read as plain words: no underscores, no `[[key]]` brackets. */

import { ACRONYM_WORDS } from "./acronyms.js";

const ACRONYMS = new RegExp(`\\b(?:${ACRONYM_WORDS})\\b`, "gu");

/** A name from a file or a table in words: no underscores, acronyms in capitals. */
export const spelled = (name: string) =>
  name
    .replace(/_+/gu, " ")
    .replace(ACRONYMS, (acronym) => acronym.toUpperCase());

/** A name as a person reads it at the start of a line: first letter up. */
export const sentence = (name: string) => {
  const spaced = spelled(name);
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
};

/**
 * A `[[key]]`, and one a cut at a length left open at the very end of the
 * text, such as `[[orders_so` or `[[orders]`. A lone `[` or `[1]` is not one.
 */
const REFERENCE = /\[\[([^[\]\n]*)\]\]|\[\[([\w.:/@-]*)\]?$/gu;

/**
 * Description text as plain words: each `[[key]]` reads as the name `name`
 * gives it, else as words made from its key, never with its brackets.
 *
 * The api has already replaced a reference the reader may not see with
 * "another metric", so every key left is the reader's. `name` answers only
 * for what the reader's own list shows: a hidden or unknown key reads as its
 * words, which say no more than the key the text already holds.
 */
export function namedReferences(
  text: string,
  name: (key: string) => string | null | undefined = () => undefined,
): string {
  return text.replace(
    REFERENCE,
    (_, closed: string | undefined, open: string | undefined) => {
      const key = (closed ?? open ?? "").trim();
      if (key === "") return "";
      // Its own name, without a dataset or a template's path before it.
      const own = key.replace(/[/:.]+$/u, "").replace(/^.*[/:.]/u, "");
      return name(key) ?? sentence(own);
    },
  );
}
