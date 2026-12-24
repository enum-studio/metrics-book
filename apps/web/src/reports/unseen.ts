/**
 * Marks that turn the direction of the text around them, or draw nothing. An
 * emoji's own joiner and style mark are part of what it draws, so they are none.
 */
export const UNSEEN =
  /(?:(?!(?<=\p{Extended_Pictographic}\ufe0f?\p{Emoji_Modifier}?)\u200d(?=\p{Extended_Pictographic}))(?!(?<=\p{Extended_Pictographic})\ufe0f)[\p{Cc}\p{Default_Ignorable_Code_Point}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069])+/gu;

/** A character as its code point, such as <U+202E>. */
const named = (one: string) =>
  `<U+${(one.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}>`;

/**
 * A text with each of those marks written out, so a person reads what will be
 * sent and not what the marks would draw. A line break and a tab stay where
 * `lines` says the text may run over several lines.
 */
export const spelled = (text: string, lines = false) =>
  text.replace(UNSEEN, (run) =>
    Array.from(run, (one) =>
      lines && (one === "\n" || one === "\t") ? one : named(one),
    ).join(""),
  );
