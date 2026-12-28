import {
  HALF_OPEN,
  METRIC_PAGES,
  metricLinks,
  metricLinkWords,
  type WrittenMetricLink,
} from "@metrics-book/charts";

// Links to metrics as the redaction reads them. `metricLinks` takes the one
// spelling (packages/charts/src/references.ts). Everything here is about the
// rest: a text that names a metric's address in any other way, or that a cut
// left in the middle of a link. Where such words end is for a Markdown parser
// to say, so none of it is taken apart: the block of text it stands in goes.
// All of it is decided by the shape of the text alone, never by what is hidden.

/** The most a summary or an anchor holds, as their schemas allow. */
export const SHORT_LIMIT = 240;

const NAMED: Readonly<Record<string, string>> = {
  sol: "/",
  bsol: "\\",
  lowbar: "_",
  underbar: "_",
  period: ".",
  percnt: "%",
  amp: "&",
  num: "#",
  colon: ":",
  lpar: "(",
  rpar: ")",
  lt: "<",
  gt: ">",
  hyphen: "-",
  tab: "",
  newline: "",
};
// Characters nobody sees: a soft hyphen, zero-width marks, a byte order mark.
const UNSEEN = "\\u00ad\\u200b-\\u200f\\u2060-\\u2064\\ufeff";
const ESCAPED = new RegExp(
  `&#(\\d{1,7});?|&#x([0-9a-f]{1,6});?|&(${Object.keys(NAMED).join("|")});|%([0-9a-f]{2})|\\\\([!-/:-@[-\`{-~])|[${UNSEEN}]`,
  "giu",
);
const character = (code: number) =>
  code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";

/** The text with its escapes read, as Markdown and then a browser read an address. */
function unescaped(text: string): string {
  let read = text;
  // An escape can hide another: `&#37;2F` is `%2F`, which is a slash.
  for (let round = 0; round < 4; round++) {
    const next = read.replace(
      ESCAPED,
      (
        _: string,
        decimal: string | undefined,
        hex: string | undefined,
        name: string | undefined,
        percent: string | undefined,
        mark: string | undefined,
      ) => {
        if (decimal !== undefined) return character(Number(decimal));
        if (hex !== undefined || percent !== undefined)
          return character(parseInt(hex ?? percent ?? "", 16));
        return name === undefined
          ? (mark ?? "")
          : (NAMED[name.toLowerCase()] ?? "");
      },
    );
    if (next === read) break;
    read = next;
  }
  return read;
}

/** The start of a metric's address, however it is written: `//`, `/./` and `/x/../` lead there too. */
const ANY = String.raw`catalog[\\/](?:\S{0,200}?[\\/]|[^\r\n]{0,200}?\.\.[\\/])?metrics[\\/]`;
const ANY_ADDRESS = new RegExp(ANY, "iu");
// How far after `]:` an address can start: 301 characters, each two places at most.
const FAR = 602;
const ADDRESS_STARTS = new RegExp(`(?=${ANY})`, "giu");

/** The text between the links, each link a break no address reaches over. */
function withoutLinks(text: string, links: readonly WrittenMetricLink[]) {
  let from = 0;
  const parts: string[] = [];
  for (const { at, written } of links) {
    parts.push(text.slice(from, at));
    from = at + written.length;
  }
  return [...parts, text.slice(from)].join("\n");
}

/** Whether a text holds a metric's address that is no link in the one spelling. */
export const otherSpelling = (text: string): boolean =>
  ANY_ADDRESS.test(unescaped(withoutLinks(text, metricLinks(text))));

/**
 * Whether a text gives a metric's address a name, `[name]: address`, on one
 * line or two. The words that link by that name can stand anywhere in it.
 */
export function definesReference(text: string): boolean {
  const read = unescaped(withoutLinks(text, metricLinks(text)));
  const starts = [...read.matchAll(ADDRESS_STARTS)].map(({ index }) => index);
  let next = 0;
  // Both lists run forward once, so a text that repeats either stays linear.
  for (const { index, 0: mark } of read.matchAll(/\]:[\s>]*/gu)) {
    const from = index + mark.length;
    while ((starts[next] ?? Infinity) < from) next++;
    const at = starts[next];
    if (at === undefined) return false;
    if (at - from <= FAR && /^(?:<[^<>\r\n]*|\S*)$/u.test(read.slice(from, at)))
      return true;
  }
  return false;
}

/** Whether a text may link a metric, in any spelling. */
export const namesMetrics = (text: string): boolean =>
  text.includes("[[") || ANY_ADDRESS.test(unescaped(text));

/**
 * The datasets whose metrics a text links by their address; undefined where it
 * holds an address in another spelling, so nobody can say which it names.
 */
export const linkedDatasets = (text: string): string[] | undefined =>
  otherSpelling(text)
    ? undefined
    : [...new Set(metricLinks(text).map(({ dataset }) => dataset))];

/** Whether a text links only metrics of these datasets by their address. */
export const linksOnly = (
  text: string,
  datasets: ReadonlySet<string>,
): boolean =>
  linkedDatasets(text)?.every((dataset) => datasets.has(dataset)) ?? false;

/** Whether an address a cut ended could have become a metric's. */
function cutAddress(address: string): boolean {
  const read = unescaped(address.replace(/(?:%[0-9a-f]?|&[#\w]*|\\)$/iu, ""))
    .toLowerCase()
    .replaceAll("\\", "/")
    .replace(/^</u, "")
    .replace(/^https?(?::\/{0,2}(?:[^/]*))?/u, "")
    .replace(/^\/\/[^/]*/u, "");
  return (
    "https://".startsWith(read) ||
    // A step up can still lead anywhere.
    /\/\.\.?(?:\/|$)/u.test(read) ||
    METRIC_PAGES.startsWith(read) ||
    METRIC_PAGES.startsWith(`/${read}`) ||
    ANY_ADDRESS.test(read)
  );
}

/** A link a cut ended in its address, at the end of a block of text. */
const CUT_ADDRESS = /\]\(\s*([^()\s]*)$/u;
const CUT_LINK = /(?<![\\!])\[[^[\]]*(?<!\\)\]\([^()\s]*$/u;

/** Words in brackets at the very end, which a cut may have parted from their address. */
const CUT_WORDS = /(?<![[\\])\[[^[\]]*\p{L}[^[\]]*\]$/u;

const RANGE = new RegExp(HALF_OPEN, "uy");
type Open = { at: number; paired: boolean; own: string };

/**
 * Where an open bracket starts words that no bracket closes: the first half of
 * a link that a cut, a line of its own or a stray mark parted from its address.
 * An open `[[key` is the older form's, whose key is checked as a key.
 */
function openWords(text: string): number | undefined {
  const open: Open[] = [];
  let from = 0;
  const said = (to: number) => {
    const last = open.at(-1);
    if (last) last.own += text.slice(from, to);
  };
  for (const { index } of text.matchAll(/[[\]]/gu)) {
    let marks = index;
    while (text[marks - 1] === "\\") marks--;
    // An escaped bracket is a word's own.
    if ((index - marks) % 2 === 1) continue;
    said(index);
    from = index + 1;
    if (text[index] === "]") {
      open.pop();
      continue;
    }
    RANGE.lastIndex = index;
    if (RANGE.test(text)) continue;
    open.push({
      at: index,
      paired: text[index - 1] === "[" || text[index + 1] === "[",
      own: "",
    });
  }
  said(text.length);
  return open.find(({ paired, own }) =>
    paired ? !/^[\w.:/@-]*\s*$/u.test(own) : /[\p{L}\p{N}]/u.test(own),
  )?.at;
}

/** A part of a text: words to read name by name, a link, or something withheld. */
export type LinkedPart =
  | { kind: "text"; text: string }
  | { kind: "link"; link: WrittenMetricLink }
  | { kind: "withheld" };

// A blank line ends every inline link of Markdown: its words, its address and
// its title. So what is wrong in one block of text stays in it.
const BLANK_LINE =
  /((?:\r\n|\r(?!\n)|\n)[ \t]*(?:(?:\r\n|\r(?!\n)|\n)[ \t]*)+)/u;

function blockParts(block: string): LinkedPart[] | undefined {
  const links = metricLinks(block);
  const kept = block.trimEnd();
  const [, address] = CUT_ADDRESS.exec(kept) ?? [];
  let end = block.length;
  if (address !== undefined && cutAddress(address)) {
    const cut = CUT_LINK.exec(kept);
    if (cut === null) return undefined;
    end = cut.index;
  }
  if (ANY_ADDRESS.test(unescaped(withoutLinks(block.slice(0, end), links))))
    return undefined;
  // A link's own brackets are taken; blanks keep every other one in its place.
  let masked = block.slice(0, end);
  if (links.length > 0) {
    let from = 0;
    masked = "";
    for (const { at, written } of links) {
      masked += block.slice(from, at) + " ".repeat(written.length);
      from = at + written.length;
    }
    masked += block.slice(from, end);
  }
  end = Math.min(end, openWords(masked) ?? end);
  const parts: LinkedPart[] = [];
  let from = 0;
  for (const link of links) {
    if (link.at >= end) break;
    parts.push({ kind: "text", text: block.slice(from, link.at) });
    parts.push({ kind: "link", link });
    from = link.at + link.written.length;
  }
  parts.push({ kind: "text", text: block.slice(from, end) });
  if (end < block.length) parts.push({ kind: "withheld" });
  return parts;
}

/**
 * A text apart by its links to metrics. A link in the one spelling is one
 * part. A block of text that holds a metric's address in any other spelling is
 * withheld whole, and so is the whole text where a name is given that address
 * (`definesReference`). Words a
 * cut left open are withheld to the end of their block.
 */
export function linkedParts(text: string): LinkedPart[] {
  if (!/[[/\\%&]/u.test(text)) return [{ kind: "text", text }];
  if (definesReference(text)) return [{ kind: "withheld" }];
  // The build cuts some texts at the same length as a summary's.
  const cut =
    Array.from(text.slice(0, 2 * SHORT_LIMIT + 1)).length === SHORT_LIMIT
      ? CUT_WORDS.exec(text)
      : null;
  if (cut !== null)
    return [...linkedParts(text.slice(0, cut.index)), { kind: "withheld" }];
  const parts: LinkedPart[] = [];
  // Every second entry is the blank lines between two blocks.
  for (const [index, block] of text.split(BLANK_LINE).entries()) {
    if (index % 2 === 1) {
      parts.push({ kind: "text", text: block });
      continue;
    }
    parts.push(...(blockParts(block) ?? [{ kind: "withheld" } as const]));
  }
  return parts;
}

/**
 * Redacted prose cut to what a summary holds. One that is cut reads its links
 * to metrics as their words first, so no cut ends inside an address.
 */
export const cutToSummary = (text: string): string =>
  text.length <= SHORT_LIMIT
    ? text
    : metricLinkWords(text).slice(0, SHORT_LIMIT);
