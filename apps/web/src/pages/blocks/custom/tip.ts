import { record } from "../../../reports/calls";

/**
 * A hover box a drawing asks the page to show (`mb.tip`). The words are the
 * script's own, unlike a metric's name, so they are held to little: plain text
 * in the shape of a tooltip, and a colour for each row's swatch.
 */
export type TipShown = {
  title: string;
  rows: { name: string; value: string; color?: string }[];
  /** The spot it is about, in the pixels of the drawing's own frame. */
  x: number;
  y: number;
  /** A finger is on it: the box stands clear above the spot. */
  touch: boolean;
};

/**
 * Shows a drawing's hover box, or closes it (null). `inside` says whether the
 * reader is in the drawing now. False where it may not show.
 */
export type ShowTip = (tip: TipShown | null, inside: () => boolean) => boolean;

export const TIP_TITLE_MOST = 120;
export const TIP_ROWS_MOST = 10;
export const TIP_NAME_MOST = 120;
export const TIP_VALUE_MOST = 60;
/** How many boxes a drawing may ask for in a second: one a frame of the screen. */
export const TIPS_A_SECOND = 70;

// A line break, a control character, or one that turns the reading direction.
const UNSEEN = /[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u;
// A tag or an address. Neither would work, and a reader would see its source.
const MARKUP = /<[/!]?[a-z][^<>]*>|:\/\/|\bwww\./iu;
const TOKEN = /^(?:(--mb-[a-z0-9-]{1,60})|var\((--mb-[a-z0-9-]{1,60})\))$/u;
const COLOR =
  /^(?:#(?:[0-9a-f]{3}|[0-9a-f]{6})|rgb\(\d{1,3}, ?\d{1,3}, ?\d{1,3}\))$/iu;

/** A swatch's colour: a token of the look, or a colour with nothing else in it. */
function colorOf(value: string): string | undefined {
  const token = TOKEN.exec(value);
  if (token !== null) return `var(${token[1] ?? token[2] ?? ""})`;
  return COLOR.test(value) ? value : undefined;
}

/** What a script asked for as the page draws it, or why the page does not. */
export function tipOf(request: Record<string, unknown>): TipShown | string {
  const { content, at } = request;
  if (
    !record(at) ||
    ![at.x, at.y].every(
      (each) =>
        typeof each === "number" &&
        Number.isFinite(each) &&
        Math.abs(each) < 100_000,
    )
  )
    return "Say where the tip belongs as { x, y }, in the drawing's pixels";
  if (!record(content)) return "A tip is { title, rows }";
  const { title = "", rows = [] } = content;
  const text = (value: unknown, most: number): value is string =>
    typeof value === "string" &&
    value.length <= most &&
    !UNSEEN.test(value) &&
    !MARKUP.test(value);
  if (!text(title, TIP_TITLE_MOST))
    return `A tip's title is plain text on one line, at most ${String(TIP_TITLE_MOST)} characters`;
  if (!Array.isArray(rows) || rows.length > TIP_ROWS_MOST)
    return `A tip has at most ${String(TIP_ROWS_MOST)} rows`;
  const shown: TipShown["rows"] = [];
  for (const row of rows as unknown[]) {
    if (!record(row)) return "A tip's row is { name, value, color }";
    const { name, value = "", color } = row;
    if (!text(name, TIP_NAME_MOST) || !text(value, TIP_VALUE_MOST))
      return `A tip's row is plain text on one line: a name of at most ${String(TIP_NAME_MOST)} characters and a value of at most ${String(TIP_VALUE_MOST)}`;
    if (color === undefined || color === null) {
      shown.push({ name, value });
      continue;
    }
    const swatch = typeof color === "string" ? colorOf(color) : undefined;
    if (swatch === undefined)
      return "A tip's color is a token of the look (--mb-...), #rrggbb or rgb(r, g, b)";
    shown.push({ name, value, color: swatch });
  }
  if (title === "" && shown.length === 0) return "A tip needs a title or a row";
  return {
    title,
    rows: shown,
    x: at.x as number,
    y: at.y as number,
    touch: at.touch === true,
  };
}

/** Counts what a drawing asks for, so one that floods the page is not heard. */
export function tipRate(now: () => number = () => performance.now()) {
  let since = Number.NEGATIVE_INFINITY;
  let count = 0;
  return () => {
    const at = now();
    if (at - since >= 1000) {
      since = at;
      count = 0;
    }
    count += 1;
    return count <= TIPS_A_SECOND;
  };
}
