import { record } from "../../../reports/calls";
import { spelled } from "../../../reports/unseen";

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
 * reader is in the drawing now. `pointing`: their mouse is over it, so the box
 * lets the pointer through; any other box takes the tap that lands on it. False
 * where it may not show.
 */
export type ShowTip = (
  tip: TipShown | null,
  inside: () => boolean,
  pointing?: boolean,
) => boolean;

export const TIP_TITLE_MOST = 120;
export const TIP_ROWS_MOST = 10;
export const TIP_NAME_MOST = 120;
export const TIP_VALUE_MOST = 60;
/** How many boxes a drawing may ask for in a second: one a frame of the screen. */
export const TIPS_A_SECOND = 70;
/**
 * After Escape a drawing shows no new box for this long. On the page the key is
 * taken for the box, so a script that put one back at once would keep every later
 * Escape from the dialog around the drawing.
 */
export const TIP_QUIET_MS = 1000;

// Something a reader sees. The empty braille pattern counts as a symbol.
const SEEN = /(?!\u2800)[\p{L}\p{N}\p{P}\p{S}]/u;
// A tag, or an address that starts with a scheme or www. Neither would work, and
// a reader would see its source. A bare "example.com" is not told from a name.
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
    // No line break, and no mark that draws nothing or turns the direction.
    spelled(value) === value &&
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
    if (!SEEN.test(name)) return "A tip's row needs a name";
    if (color === undefined || color === null) {
      shown.push({ name, value });
      continue;
    }
    const swatch = typeof color === "string" ? colorOf(color) : undefined;
    if (swatch === undefined)
      return "A tip's color is a token of the look (--mb-...), a hex color or an rgb color";
    shown.push({ name, value, color: swatch });
  }
  if (!SEEN.test(title) && shown.length === 0)
    return "A tip needs a title or a row";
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

/**
 * Whether the reader is still in the drawing, for its hover box alone. A press in
 * a drawing and the focus stand for a reader who is there (`readerIn`), and a
 * script can take the focus again, so on their own they would let it put a box
 * over the page's controls once the mouse is there. A mouse that moves on the page,
 * or any press on it, puts the reader out: the box closes and none is shown until
 * the pointer is over the drawing again, or a press or a Tab is heard. Every event
 * told here is the browser's own.
 */
export function tipReader(
  close: () => void,
  now: () => number = () => performance.now(),
) {
  let out = false;
  /** When the reader was last on the page: a press told late counts for nothing. */
  let since = Number.NEGATIVE_INFINITY;
  /** When the pointer was last over the page: an earlier press leaves it there. */
  let over = Number.NEGATIVE_INFINITY;
  let quiet = Number.NEGATIVE_INFINITY;
  let pointing = false;
  return {
    /** The pointer on the page: over the drawing's frame, its box, another frame, or elsewhere. */
    pointer: (
      { type, pointerType }: Pick<PointerEvent, "type" | "pointerType">,
      at: number,
      place: "drawing" | "box" | "frame" | "page",
    ) => {
      if (place === "drawing") {
        if (pointerType === "touch") return;
        out = false;
        pointing = pointerType === "mouse";
        return;
      }
      pointing = false;
      over = at;
      // The page may have moved under a pointer at rest, as when Tab scrolls it.
      // Another frame tells of nothing after this, so there it counts as a move.
      if (type === "pointerover" && place !== "frame") return;
      since = at;
      if (out) return;
      out = true;
      // A tap on the box closes it once it is over (DrawingTip): closed now, the
      // click would land on what lies under it.
      if (place !== "box" || type !== "pointerdown") close();
    },
    /** A press in the drawing (its key or kind of pointer), or a Tab on either side. */
    heard: (what: string | undefined, at: number) => {
      if (what === "Escape") {
        quiet = now() + TIP_QUIET_MS;
        close();
        return;
      }
      if (at < since) return;
      out = false;
      if (what === "mouse") {
        if (at >= over) pointing = true;
      } else if (what === "touch" || what === "pen") pointing = false;
    },
    in: () => !out && now() >= quiet,
    pointing: () => pointing,
  };
}
