import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The reading look lives in @enum-studio/tokens/prose.css, shared with the
 * app's guides. docs.css shapes only Starlight's own parts, so a rule here
 * that styles a reading element inside the content would fork the look.
 */
const READING = [
  "p",
  "h2",
  "h3",
  "h4",
  "a",
  "ul",
  "ol",
  "li",
  "code",
  "blockquote",
  "table",
  "th",
  "td",
];
const CONTENT = /\.(?:sl-markdown-content|prose)\b/u;

/** Every style rule's selectors, with comments and at-rule heads left out. */
function selectors(css: string): string[] {
  const bare = css.replace(/\/\*[\s\S]*?\*\//gu, "");
  return [...bare.matchAll(/([^{};]+)\{/gu)]
    .map((match) => match[1].trim())
    .filter((head) => head !== "" && !head.startsWith("@"))
    .flatMap((head) => splitTop(head));
}

/** A selector list split on its top-level commas, not those in `:is()`. */
function splitTop(list: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < list.length; index += 1) {
    const char = list[index];
    if (char === "(") depth += 1;
    else if (char === ")") depth -= 1;
    else if (char === "," && depth === 0) {
      parts.push(list.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(list.slice(start).trim());
  return parts;
}

/** The part a selector styles: its last compound, outside any brackets. */
function subject(selector: string): string {
  let depth = 0;
  let start = 0;
  for (let index = 0; index < selector.length; index += 1) {
    const char = selector[index] ?? "";
    if (char === "(") depth += 1;
    else if (char === ")") depth -= 1;
    else if (depth === 0 && /[\s>+~]/u.test(char)) start = index + 1;
  }
  return selector.slice(start);
}

/** Whether a selector styles reading text inside the content. */
function stylesReading(selector: string): boolean {
  if (!CONTENT.test(selector)) return false;
  const last = subject(selector);
  // The content wrapper itself: its colour, size and line height.
  if (/^\.(?:sl-markdown-content|prose)$/u.test(last)) return true;
  // A reading element as the subject, bare or inside `:is()`/`:where()`;
  // `:not(...)` names what is left out, so it does not count.
  const named = last
    .replace(/:not\((?:[^()]|\([^()]*\))*\)/gu, "")
    .replace(/::?[\w-]+(?=$|[^(\w-])/gu, "");
  return READING.some((tag) =>
    new RegExp(`(?:^|[\\s(,])${tag}(?=$|[\\s:.,)[])`, "u").test(named),
  );
}

describe("docs.css", () => {
  it("styles no reading element inside the content", () => {
    const css = readFileSync(
      new URL("./styles/docs.css", import.meta.url),
      "utf8",
    );
    expect(selectors(css).filter(stylesReading)).toEqual([]);
  });

  it("would refuse a reading rule moved back in", () => {
    expect(
      [
        ".sl-markdown-content",
        ".sl-markdown-content a:not(:where(.not-content *))",
        ".sl-markdown-content :is(h2, h3):not(:where(.not-content *))",
        ".sl-markdown-content td:first-child",
        ".sl-markdown-content li::marker",
        ".prose > p",
      ].filter(stylesReading),
    ).toHaveLength(6);
    expect(
      [
        ".sl-markdown-content .starlight-aside",
        ".sl-markdown-content .sl-anchor-link::after",
        ".sl-markdown-content + footer",
        ".starlight-aside__content a",
      ].filter(stylesReading),
    ).toEqual([]);
  });

  it("lets the content wrapper wear the shared prose look", () => {
    const wrapper = readFileSync(
      new URL("./components/MarkdownContent.astro", import.meta.url),
      "utf8",
    );
    expect(wrapper).toMatch(/class="sl-markdown-content prose"/u);
    const theme = readFileSync(
      new URL("./styles/theme.css", import.meta.url),
      "utf8",
    );
    expect(theme).toContain('@import "@enum-studio/tokens/prose.css";');
  });
});
