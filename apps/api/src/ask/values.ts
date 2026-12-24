// A value a person typed, matched to the value stored
// (docs/specs/2026-12-23-ask-in-search.md, decision 4). The model never sees a
// stored value: it copies the person's word, and the api finds what it names.

export type FieldValues = {
  /** The name people read for a stored value (`value_names`). */
  names?: Readonly<Record<string, string>> | undefined;
  /** The other words a value goes by (`also_called`). */
  alsoCalled?: Readonly<Record<string, readonly string[]>> | undefined;
  /** The values this reader's own filter lists, read when there are no names. */
  listed?: readonly string[] | undefined;
};

export type Value = { value: string; name: string };

const same = (text: string) =>
  text.normalize("NFC").trim().replace(/\s+/gu, " ").toLowerCase();

/** A stored `paid_search` is what a person types as "paid search". */
const word = (text: string) => same(text.replaceAll("_", " "));

/** The values a field is known to hold, each with its name. */
export function valuesOf({ names = {}, listed }: FieldValues): Value[] {
  const known = new Set([...Object.keys(names), ...(listed ?? [])]);
  return [...known].map((value) => ({ value, name: names[value] ?? value }));
}

/**
 * The one value the typed words are, by its name, another word for it or the
 * stored value itself, whole and in any case. Null when none is, or when two
 * are: a guess is never applied.
 */
export function matchValue(typed: string, field: FieldValues): Value | null {
  const asked = word(typed);
  if (asked === "") return null;
  const found = valuesOf(field).filter(({ value, name }) =>
    [value, name, ...(field.alsoCalled?.[value] ?? [])].some(
      (each) => word(each) === asked,
    ),
  );
  return found.length === 1 ? (found[0] ?? null) : null;
}

/**
 * Whether the words are in the question, as the person typed them. No words,
 * only spaces or underscores, are never typed.
 */
export const isTyped = (words: string, question: string) =>
  word(words) !== "" && same(question).includes(same(words));
