/**
 * What a person reads for a text or true/false dimension's stored value. Display only:
 * addresses, filters, queries, CSV, sorting and colours keep the stored value.
 */

import { ACRONYM_WORDS } from "./acronyms.js";
import { namedReferences } from "./references.js";

/** What a value that is a state means (`value_tones`). */
export type ValueTone = "bad" | "watch" | "fine";

/**
 * What the api sends about those dimensions, by `model.field`: the project's
 * own names by stored value and the other words people use for them, the order
 * of its values (`value_order`), what
 * they mean where they are states (`value_tones`) and whether the field is a
 * primary key.
 */
export type ValueNames = Readonly<
  Record<
    string,
    {
      readonly key?: true;
      readonly names?: Readonly<Record<string, string>>;
      /** Other words people use for a value, by stored value: searched, never drawn. */
      readonly also_called?: Readonly<Record<string, readonly string[]>>;
      readonly order?: string[];
      readonly tones?: Readonly<Record<string, ValueTone>>;
      /** What each stored value means, in one or two sentences, by stored value. */
      readonly descriptions?: Readonly<Record<string, string>>;
    }
  >
>;

/**
 * Names stored values by the fields' own names. It uses nothing outside itself,
 * so a data app's frame can run its source (`valueNamerSource`).
 */
function valueNamer(fields: ValueNames, acronyms: string) {
  const code = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
  // What a sha256 mask leaves behind: no code a person named.
  const notCode = /^(?:h_[0-9a-f]{16}|null)$/;
  // A field that holds ids by its name: they are copied and looked up as stored.
  const idField = /(?:^|[._])(?:id|key|sk|sku)$/;
  const small =
    /^(?:a|an|and|as|at|but|by|for|from|in|of|on|or|per|the|to|via|vs|with)$/;
  const acronym = new RegExp(`^(?:${acronyms})$`);
  return (value: string, field: string): string => {
    const about = Object.hasOwn(fields, field) ? fields[field] : undefined;
    if (about?.names && Object.hasOwn(about.names, value))
      return about.names[value] ?? value;
    if (value === "true") return "Yes";
    if (value === "false") return "No";
    if (
      (about?.key === true && /\d/.test(value)) ||
      idField.test(field) ||
      notCode.test(value) ||
      !code.test(value)
    )
      return value;
    return value
      .split("_")
      .map((word, index) =>
        acronym.test(word)
          ? word.toUpperCase()
          : index > 0 && small.test(word)
            ? word
            : word.charAt(0).toUpperCase() + word.slice(1),
      )
      .join(" ");
  };
}

/**
 * The name of one stored value of the text or true/false dimension `field`
 * (`model.field`): the project's own from metric_values.yml, else Yes or No for
 * true or false, else a code in title case (`pay_per_use` reads "Pay per Use"),
 * else the value as it is, as an id and a masked value are. A primary key's
 * value is an id when it holds a digit; `paid_search` in a list of channels is
 * a name.
 */
export const valueName = (
  value: string,
  field: string,
  fields: ValueNames = {},
): string => valueNamer(fields, ACRONYM_WORDS)(value, field);

/** `valueName` over these fields as the source of a function, for a frame's own script. */
export const valueNamerSource = (fields: ValueNames): string =>
  `(${valueNamer.toString()})(${JSON.stringify(fields).replaceAll("<", "\\u003c")}, ${JSON.stringify(ACRONYM_WORDS)})`;

/** Each field's order and tones as the source of an object, for a frame's own script. */
export const valueSettingsSource = (fields: ValueNames): string =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(fields).flatMap(([field, { order, tones }]) =>
        order || tones ? [[field, { order, tones }]] : [],
      ),
    ),
  ).replaceAll("<", "\\u003c");

/** Whether a search finds a stored value: by the name it is shown by, or by the value itself. */
export function valueMatches(
  query: string,
  value: string,
  name: string,
): boolean {
  const wanted = query.trim().toLocaleLowerCase();
  return [name, value].some((text) =>
    text.toLocaleLowerCase().includes(wanted),
  );
}

/** Whether a stored value is a bad state, one to watch or a fine one, or undefined. */
export function valueTone(
  value: string,
  field: string,
  fields: ValueNames = {},
): ValueTone | undefined {
  const tones = Object.hasOwn(fields, field) ? fields[field]?.tones : undefined;
  return tones && Object.hasOwn(tones, value) ? tones[value] : undefined;
}

/**
 * What a stored value means, as the project wrote it for the field, or
 * undefined. A description belongs to the stored value, never to its name.
 */
export function valueDescription(
  value: string,
  field: string,
  fields: ValueNames = {},
): string | undefined {
  const about = Object.hasOwn(fields, field) ? fields[field] : undefined;
  const text =
    about?.descriptions && Object.hasOwn(about.descriptions, value)
      ? about.descriptions[value]
      : undefined;
  // A `[[metric]]` link in a description reads as a name, as on any one line.
  return text === undefined ? undefined : namedReferences(text);
}
