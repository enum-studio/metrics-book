import { lazy } from "react";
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
 * The version of what a drawing reads and may ask for. It only grows: a key is
 * never renamed, removed or given another meaning, so a script written against
 * an older version keeps drawing (docs/specs/2026-12-20-drawn-blocks-keep-their-block.md).
 */
export const DRAWING_CONTRACT = "1.1";

/** The least and most height a drawing may fit itself to, in pixels. */
export const FIT_LEAST = 160;
export const FIT_MOST = 2000;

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

/** Whether a value is one a block offers for a choice. */
export function offeredValue(offered: Offered | undefined, value: unknown) {
  return (
    typeof value === "string" &&
    offered?.options?.some((option) => option.value === value) === true
  );
}

/** Why a block does not take a choice, naming those it does. */
export function choiceRefusal(
  choices: Readonly<Record<string, Offered>>,
  name: unknown,
): string {
  const names = Object.keys(choices);
  return `This block offers no choice ${JSON.stringify(name)}${names.length === 0 ? "" : `; it offers ${names.join(", ")}`}.`;
}
