import type { FormatSpec } from "@metrics-book/charts";
import { lazy } from "react";
import { ApiError } from "../../api/client";
import type { Meaning, NameBox } from "../../shell/explained";

export type { NameBox };
import type { BlockProps } from "./types";

/**
 * A built-in block's marks drawn by its page's script (custom/index.tsx),
 * loaded with the custom block's own code on first use.
 */
export const DrawnMarks = lazy(() =>
  import("./custom").then((module) => ({ default: module.DrawnMarks })),
);

/** The script the page's answer gives a custom block or a block with `draw`. */
export function scriptText(inputs: BlockProps["inputs"]): string | undefined {
  const { code } = inputs;
  return typeof code === "object" &&
    code !== null &&
    "text" in code &&
    typeof code.text === "string"
    ? code.text
    : undefined;
}

/** The script that draws a built-in block, where its page file says `draw`. */
export const drawingScript = (inputs: BlockProps["inputs"]) =>
  inputs.draw === undefined ? undefined : scriptText(inputs);

/**
 * Whether a script's text names `mb.onData`. Only a guess, for what a block
 * starts it with and the room it keeps meanwhile: the frame says whether it
 * listens, and that alone puts the block's controls around it.
 */
export const namesListening = (script: string) =>
  /\bmb\s*(?:\?\.|\.|(?:\?\.)?\[\s*["'`])\s*onData\b|\bonData\b[^{};]*\}\s*=\s*(?:window\s*\.\s*)?mb\b/u.test(
    script,
  );

/**
 * A script that does not listen reads every number its block names and knows
 * nothing of one that is withheld from the reader: it would draw or add up the
 * rest as the whole. So its block is refused, as its one query was.
 */
export const scriptWithheld = () =>
  new ApiError(
    403,
    "masked_field_use",
    "This drawing needs a number you may not see.",
  );

/**
 * The version of what a drawing reads and may ask for. It only grows: a key is
 * never renamed, removed or given another meaning, so a script written against
 * an older version keeps drawing (docs/specs/2026-12-20-drawn-blocks-keep-their-block.md).
 * Its parts are whole numbers: 1.10 comes after 1.9.
 */
export const DRAWING_CONTRACT = "1.10";

/** The height of a drawing that has not set one: its block's `height`, or 320 px. */
export const frameHeight = (height: unknown) =>
  typeof height === "number" ? height : 320;

/**
 * The least and most height a drawing may fit itself to, in pixels. The least
 * is one line of text, so a single bar keeps no empty space below it.
 */
export const FIT_LEAST = 24;
export const FIT_MOST = 2000;
/**
 * How long after it starts, or after a new answer reaches it, a drawing may
 * set its height. A drawing that could resize itself at any time could move
 * another block's button under the reader's pointer, or change after an export
 * took its picture.
 */
export const FIT_SETTLES_MS = 1500;
/**
 * How long a drawing has to draw first and still open its window to fit: a
 * first draw later than this fits only from a click or a new answer.
 */
export const FIRST_DRAW_MS = 60_000;

/**
 * How long after it first drew a script may still say that it listens before
 * its block gives up the room it kept for its controls. It may say so later
 * too: the controls then come in and move the drawing.
 */
export const LISTENS_WITHIN_MS = 3000;

/**
 * How long a script whose questions failed has to say so itself before the
 * page says it: long enough for one that catches the failure and writes why.
 * One that says it later still takes the page's words away.
 */
export const SAYS_WITHIN_MS = 500;

/** A choice a block offers its drawing: the values it takes, where they are a list. */
export type Offered = {
  options?: readonly { value: string; label: string }[];
  /** For opening a row: the field its parts are split by; the values are row keys. */
  by?: string;
};

/** The reader's choices a drawn block holds, what it offers, and how to make one. */
export type DrawnChoices = {
  chosen?: Readonly<Record<string, unknown>>;
  choices?: Readonly<Record<string, Offered>>;
  /** Makes a choice; answers why not where the block does not take it. */
  choose?: (name: string, value: unknown) => string | undefined;
};

/**
 * Opens the page's own menu for one row of a drawn table, at a place on the
 * page. False where the key is none of its rows or the row has no menu. `back`
 * is the drawing's frame, and `restore` gives the focus back into it.
 */
export type DrawnMenu = (
  key: string,
  at: { x: number; y: number },
  back: Element | null,
  restore: () => void,
) => boolean;

/** A drawn table's menus: whether its rows have any, and how one opens. */
export type DrawnMenus = { menus?: boolean; menu?: DrawnMenu };

/**
 * What a drawing reads to write the block's names and numbers as the block
 * does: each metric's number format by the name its data gives it, and each
 * name's meaning, the governed name and first sentence the block shows on hover.
 */
export type DrawnFigures = {
  formats: Readonly<Record<string, string | null>>;
  meanings: Readonly<Record<string, { name: string; text: string }>>;
  /** What each metric is, by `dataset.metric`, for `mb.metric` and `mb.change`. */
  metrics?: Readonly<Record<string, MetricFigure>>;
};

/**
 * What the semantic layer says of a metric, as a drawing reads it: its name in
 * full and the short name where it has one (as a table column words it), its
 * first sentence, its format, and what kind of number it is. `text` and the
 * names are written with `textContent`: they are text, never markup.
 */
export type MetricFigure = {
  name: string;
  short_name: string | null;
  dataset: string;
  text: string;
  format: string | null;
  unit: string | null;
  rollup: string | null;
  direction: string | null;
  adds_up: boolean;
};

/** A name a drawing asks to be explained: its words are the metric's own. */
export type NameShown = {
  meaning: Meaning;
  box: NameBox;
  state: "pointed" | "kept";
};

/** A change as the table writes it, from `mb.change`. */
export type MetricChange = {
  /** A share of the comparison, a difference, or points of a rate. */
  change: number;
  /** Signed, as the table's tooltip writes it: "+20.0%", "-3.1 pp". */
  text: string;
  /** "↑", "↓", or "" where the change is flat. */
  arrow: string;
  tone: "better" | "worse" | "neither";
  /** Rounds to zero at the shown precision. */
  flat: boolean;
};

/** `DrawnFigures` as the frame reads it: each format parsed by the host. */
export type FrameFigures = {
  formats: Readonly<Record<string, FormatSpec | null>>;
  meanings: DrawnFigures["meanings"];
  metrics?: DrawnFigures["metrics"];
};

/** What a running drawing gets when its block has a new answer or choice. */
export type DrawingUpdate = {
  data: unknown;
  chosen: Readonly<Record<string, unknown>>;
  choices: Readonly<Record<string, Offered>>;
  /** A newer answer is being read; `data` is the last one. */
  pending: boolean;
  /** How `mb.format` and `mb.meaning` write the names the data uses. */
  figures?: FrameFigures;
  /** The page's filters, which a change moves without starting again. */
  filters?: unknown;
  /** The block's inputs, as a split changes its rows. */
  inputs?: unknown;
  /** Whether a marked row opens a menu now (`data-mb-key`); the script is not told. */
  menus?: boolean;
};

/**
 * The line from a block to the drawing in its frame. A script that listens
 * with `mb.onData` draws each update in place; one that does not is drawn
 * again from the start, as before, so an older script keeps working.
 */
export class DrawingStream {
  listening = false;
  /** Whether a draw of an update failed: what stands is not that answer. */
  undrawn = false;
  /** When the last update was sent in place, if any was. */
  private sent: number | undefined;
  private emit: ((update: DrawingUpdate) => void) | undefined;
  constructor(public current: DrawingUpdate) {}
  attach(emit: (update: DrawingUpdate) => void) {
    this.emit = emit;
    this.listening = false;
    return () => {
      this.emit = undefined;
      this.listening = false;
    };
  }
  /** When the drawing last started or got an update: it may fit until a while after. */
  settling = performance.now();
  /** When the drawing started. */
  readonly started = this.settling;
  /** Sends the update; false when the drawing must start again to see it. */
  send(update: DrawingUpdate) {
    this.current = update;
    this.settling = performance.now();
    if (!this.listening || this.emit === undefined) return false;
    this.sent = this.settling;
    this.emit(update);
    return true;
  }
  /**
   * Whether a fault now leaves an older answer's marks standing: a draw of an
   * update failed, or it came as an update was drawn, as from an animation
   * frame. One later on, as in a click, leaves the drawing as it was.
   */
  get stale() {
    return (
      this.undrawn ||
      (this.sent !== undefined &&
        performance.now() - this.sent <= FIT_SETTLES_MS)
    );
  }
}

/** Why a table refuses a choice from a script that has not said it listens. */
export const CHOOSING_LISTENS =
  "A table takes choices from a script that listens with mb.onData(draw).";

/** Whether a value is one a block offers for a choice. */
export function offeredValue(offered: Offered | undefined, value: unknown) {
  return (
    typeof value === "string" &&
    offered?.options?.some((option) => option.value === value) === true
  );
}

/** Whether a block offers this choice, by its own name, never an inherited one. */
export function offersChoice(
  choices: Readonly<Record<string, Offered>>,
  name: string,
) {
  return Object.hasOwn(choices, name);
}

/** Why a block does not take a choice, naming those it does. */
export function choiceRefusal(
  choices: Readonly<Record<string, Offered>>,
  name: unknown,
): string {
  const names = Object.keys(choices);
  return `This block offers no choice ${JSON.stringify(name)}${names.length === 0 ? "" : `; it offers ${names.join(", ")}`}.${names.length === 0 ? ` ${CHOOSING_LISTENS}` : ""}`;
}
