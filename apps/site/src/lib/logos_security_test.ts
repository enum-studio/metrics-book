// Every vendored logo is a downloaded file, so untrusted. The site inlines
// them into its pages, so none may carry anything that runs or fetches:
// no <script>, no on* handler, no <foreignObject>, no link or reference to
// another address. Each file is also listed with its source in SOURCES.md.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LOGOS, logo } from "./logos";

const DIR = join(import.meta.dirname, "../assets/logos");
const svgs = readdirSync(DIR).filter((file) => file.endsWith(".svg"));
const sources = readFileSync(join(DIR, "SOURCES.md"), "utf8");

/** What a logo may not contain, each with the reason the test reads out. */
const REFUSED: [RegExp, string][] = [
  [/<\s*script\b/i, "a <script> element"],
  [/\son[a-z]+\s*=/i, "an on* event handler"],
  [/<\s*foreignObject\b/i, "a <foreignObject>"],
  [
    /\bhref\s*=\s*["']?\s*(?:https?:|\/\/|javascript:|data:)/i,
    "an href to another address",
  ],
  [/url\(\s*["']?\s*(?:https?:|\/\/|data:)/i, "a url() to another address"],
  [
    /<\s*(?:image|use|iframe|embed|object|animate|set|style)\b/i,
    "an element that loads, animates or styles",
  ],
  [/<!ENTITY|<!DOCTYPE/i, "a DTD or entity"],
];

describe("vendored logos", () => {
  it("are all here", () => {
    expect(svgs.length).toBeGreaterThan(0);
  });

  it.each(svgs)("%s carries nothing that runs or fetches", (file) => {
    const svg = readFileSync(join(DIR, file), "utf8");
    for (const [pattern, what] of REFUSED)
      expect(pattern.test(svg), `${file} has ${what}`).toBe(false);
    expect(
      svg.trimStart().startsWith("<svg "),
      `${file} starts with <svg`,
    ).toBe(true);
  });

  it.each(svgs)("%s is listed in SOURCES.md", (file) => {
    expect(sources).toContain(`\`${file}\``);
  });

  it.each(Object.entries(LOGOS))("%s has its file", (name) => {
    expect(logo(name)).toMatch(/^<svg /);
  });

  it("refuses an SVG with a handler, a script or an outside link", () => {
    const bad = [
      '<svg onload="alert(1)"/>',
      "<svg><script>alert(1)</script></svg>",
      '<svg><a href="https://example.com">x</a></svg>',
      '<svg><a xlink:href="http://example.com">x</a></svg>',
      "<svg><foreignObject/></svg>",
    ];
    for (const svg of bad)
      expect(
        REFUSED.some(([pattern]) => pattern.test(svg)),
        svg,
      ).toBe(true);
  });
});
