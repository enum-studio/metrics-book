/** Names and descriptions read as plain words: no underscores, no `[[key]]` brackets, no address of a metric. */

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

/** What the address of every metric's page starts with. */
export const METRIC_PAGES = "/catalog/metrics/";

const ADDRESS = (open: "(" | "(?:") =>
  String.raw`${METRIC_PAGES}${open}[\w-]+)\/${open}[\w-]+)`;
// Words hold no bracket and no blank line, and are never empty. A backslash
// before a bracket makes it no link's, and `!` before one makes it an image.
const link = (open: "(" | "(?:") =>
  String.raw`(?<![\\!])\[(?=\s*[^\s\]])${open}(?:[^[\]\r\n]|(?:\r\n|\r(?!\n)|\n)(?![ \t]*[\r\n]))+)(?<!\\)\]\(${ADDRESS(open)}\)`;
const LINK = link("(");

/**
 * A link to a metric, `[words](/catalog/metrics/<dataset>/<metric>)`, in the
 * one spelling `mb check` lets through, as the source of a pattern without
 * groups. Every reader of the link takes it from this file.
 */
export const METRIC_LINK = link("(?:");

/** The metric an address opens, where it is exactly the address of a metric's page. */
export function metricOfAddress(
  address: string,
): { dataset: string; metric: string } | undefined {
  const [, dataset, metric] =
    new RegExp(`^${ADDRESS("(")}$`, "u").exec(address) ?? [];
  return dataset === undefined || metric === undefined
    ? undefined
    : { dataset, metric };
}

export type WrittenMetricLink = {
  /** Where the link starts in the text, and the whole of it as written. */
  at: number;
  written: string;
  words: string;
  dataset: string;
  metric: string;
};

/** Every link to a metric a text holds, in order. */
export const metricLinks = (text: string): WrittenMetricLink[] =>
  [...text.matchAll(new RegExp(LINK, "gu"))].map(
    ({
      index,
      0: written,
      1: words = "",
      2: dataset = "",
      3: metric = "",
    }) => ({
      at: index,
      written,
      words,
      dataset,
      metric,
    }),
  );

const oneLine = (words: string) =>
  words.replace(/\s+/gu, (run) => (/[\r\n]/u.test(run) ? " " : run));

/** The text with every link to a metric read as its words. */
export const metricLinkWords = (text: string): string =>
  text.replace(new RegExp(LINK, "gu"), (_, words: string) => oneLine(words));

// Stands after a full stop in a link's words while a text is cut, and never leaves.
const HELD = "\ue000";

/**
 * A text cut with every link to a metric read as its words. No full stop in
 * them ends a sentence: `[Sales excl. VAT](...)` is one name.
 */
export const cutOutsideLinks = (
  text: string,
  cut: (plain: string) => string,
): string =>
  cut(
    text
      // One the text holds itself parts two words, and may not join them.
      .replaceAll(HELD, " ")
      .replace(new RegExp(LINK, "gu"), (_, words: string) =>
        oneLine(words).replace(/[.!?]/gu, `$&${HELD}`),
      ),
  ).replaceAll(HELD, "");

/**
 * A `[[key]]`, and one a cut at a length left open at the very end of the
 * text, such as `[[orders_so` or `[[orders]`. A lone `[` or `[1]` is not one.
 */
const REFERENCE = String.raw`\[\[([^[\]\n]*)\]\]|\[\[([\w.:/@-]*)\]?$`;
const BOUND = String.raw`[^\s,()[\]]{1,40}(?:[ \t][^\s,()[\]]{1,40}){0,2}`;
/**
 * The start of a half-open range, such as `[0, 30) days`, `[start, end)` or
 * `[2026-01-01, 2026-02-01)`: an open bracket that is no link's. Two bounds of
 * at most three words, or a number and what follows it.
 */
export const HALF_OPEN = String.raw`\[\s*(?:[-+\u2212]?[\d.\u221e]+\s*,[^()[\]\r\n]{0,40}|${BOUND}\s*,\s*${BOUND}\s*)\)`;
/** A link a cut left open at the very end: in its words, or in its address. */
const CUT = String.raw`(?!${HALF_OPEN})\[(?=[^\p{L}[\]]*\p{L})([^[\]]*)(?:\]\(([^()\s]*))?$`;
const NAMED = new RegExp(`${LINK}|${REFERENCE}|${CUT}`, "gu");

/**
 * Description text as plain words: each `[[key]]` reads as the name `name`
 * gives it, else as words made from its key, and each link to a metric as its
 * own words, never with brackets or an address.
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
    NAMED,
    (
      written: string,
      words: string | undefined,
      _dataset: string | undefined,
      _metric: string | undefined,
      closed: string | undefined,
      open: string | undefined,
      cut: string | undefined,
      address: string | undefined,
    ) => {
      if (words !== undefined) return oneLine(words);
      if (cut !== undefined)
        // A link to anything else keeps its address, as it does uncut.
        return address === undefined ||
          METRIC_PAGES.startsWith(address) ||
          address.startsWith(METRIC_PAGES)
          ? oneLine(cut)
          : written;
      const key = (closed ?? open ?? "").trim();
      if (key === "") return "";
      // Its own name, without a dataset or a template's path before it.
      const own = key.replace(/[/:.]+$/u, "").replace(/^.*[/:.]/u, "");
      return name(key) ?? sentence(own);
    },
  );
}
