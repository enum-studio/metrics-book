// The "Using Metrics Book" pages (use/) are read inside the app by people who
// read numbers, not by the people who build a project
// (docs/specs/2026-12-02-in-app-help.md, A1 and A7). These tests keep them to
// what the app can show and to a reader's words. The compiler that turns them
// into the app's guide pages, apps/cli/src/metrics_book/app_guides.py, checks
// the same frontmatter and links again.
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { markdownCopy } from "./lib/llms";
import { SIDEBAR, USE_PAGES, USE_SECTIONS } from "./sidebar.mjs";
import { isAppLink, unlinkApp } from "./unlink-app.mjs";

const folder = new URL("./content/docs/use/", import.meta.url);
const files = readdirSync(folder)
  .filter((name) => name.endsWith(".md"))
  .sort();

type Page = {
  slug: string;
  head: Partial<Record<string, string>>;
  body: string;
};

function read(name: string): Page {
  const text = readFileSync(new URL(name, folder), "utf8");
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (match === null) throw new Error(`${name}: no frontmatter`);
  const head = Object.fromEntries(
    match[1].split("\n").map((line) => {
      const pair = /^([a-z]+): (.*)$/.exec(line);
      if (pair === null) throw new Error(`${name}: frontmatter line ${line}`);
      return [pair[1], pair[2]];
    }),
  );
  return { slug: name.replace(/\.md$/, ""), head, body: match[2] };
}

const pages = files.map(read);

/** Each line of a page's body with its number, code fences left out. */
function proseLines(body: string): [number, string][] {
  let fenced = false;
  return body.split("\n").flatMap((line, index): [number, string][] => {
    if (/^(```|~~~)/.test(line)) {
      fenced = !fenced;
      return [];
    }
    return fenced ? [] : [[index + 1, line]];
  });
}

describe("the Using Metrics Book pages", () => {
  it("are exactly the sidebar's group, in each page's order", () => {
    expect(pages.map((page) => page.slug).sort()).toEqual(
      [...USE_PAGES].sort(),
    );
    for (const page of pages)
      expect(Number(page.head.order), page.slug).toBe(
        USE_PAGES.indexOf(page.slug) + 1,
      );
  });

  it("each name one of the five sections, and the sidebar groups them so", () => {
    expect(USE_SECTIONS.map((section) => section.key)).toEqual([
      "start",
      "book",
      "read",
      "plan",
      "follow",
    ]);
    for (const page of pages) {
      const section = USE_SECTIONS.find((one) => one.key === page.head.section);
      expect(section, `${page.slug} needs a known section:`).toBeDefined();
      expect(section?.pages, page.slug).toContain(page.slug);
    }
    // Within a section, pages follow their order: the app lists them so.
    for (const section of USE_SECTIONS) {
      const orders = section.pages.map((slug) =>
        Number(pages.find((page) => page.slug === slug)?.head.order),
      );
      expect(orders, section.key).toEqual([...orders].sort((a, b) => a - b));
    }
    const group = SIDEBAR.find((one) => one.label === "Using Metrics Book");
    expect(
      group?.items.map((item) =>
        typeof item === "string" ? item : item.label,
      ),
    ).toEqual(USE_SECTIONS.map((section) => section.label));
  });

  it("each say what they are and which screens they explain", () => {
    for (const page of pages) {
      expect(page.head.title, page.slug).toMatch(/\S/);
      expect(page.head.description, page.slug).toMatch(/\S/);
      const screens: unknown = JSON.parse(page.head.screens ?? "null");
      expect(Array.isArray(screens), page.slug).toBe(true);
      for (const screen of screens as unknown[])
        expect(screen, page.slug).toMatch(/^\/[a-z0-9/*_-]*$/);
      if (page.head.feature !== undefined)
        expect(["goals", "book"], page.slug).toContain(page.head.feature);
      expect(
        Object.keys(page.head).filter(
          (key) =>
            ![
              "title",
              "description",
              "screens",
              "order",
              "section",
              "feature",
              "jobs",
            ].includes(key),
        ),
        page.slug,
      ).toEqual([]);
    }
  });

  it("hold only what a guide page in the app can show", () => {
    for (const page of pages)
      for (const [line, text] of proseLines(page.body)) {
        const where = `use/${page.slug}.md line ${String(line)}`;
        expect(text, where).not.toMatch(/^# /);
        expect(text, where).not.toMatch(/!\[/);
        expect(text, where).not.toMatch(/<[A-Za-z/!]/);
        expect(text, where).not.toContain("[[");
        // A quote opening on a symbol, such as "+ Filter", renders as two
        // closing quotes: name such a label in bold instead.
        expect(text, where).not.toMatch(/(^|\s)"[^\sA-Za-z0-9]/);
        expect(text, where).not.toMatch(/^\s*(```|~~~)/);
        expect(text, where).not.toMatch(/^\s*\[[^\]]+\]:/);
        expect(text, where).not.toMatch(/(?<![(\w])(https?:\/\/|www\.)/);
        for (const [, href] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
          const guide = /^\/docs\/use\/([a-z0-9-]+)\/$/.exec(href);
          if (guide) expect(USE_PAGES, where).toContain(guide[1]);
          else expect(href, where).toMatch(/^app:\/[A-Za-z0-9/_-]*$/);
        }
      }
  });

  it("open with a section and keep every section short", () => {
    for (const page of pages) {
      expect(page.body.trimStart(), page.slug).toMatch(/^## /);
      const sections = page.body.split(/^## .+$/m).slice(1);
      expect(sections.length, page.slug).toBeGreaterThan(0);
      for (const section of sections)
        expect(section.trim(), page.slug).not.toBe("");
    }
  });

  it("speak to a reader, not to the person who builds the project", () => {
    const words = [
      /\bmb\s/,
      /\.(ya?ml|sql|md)\b/,
      /\bAML\b/,
      /\bdbt\b/i,
      /\bCerbos\b/,
      /\bMCP server\b/i,
      /\brepositor(y|ies)\b/i,
      /\bpull requests?\b/i,
    ];
    for (const page of pages)
      for (const [line, text] of proseLines(
        `${page.head.title ?? ""}\n${page.head.description ?? ""}\n${page.body}`,
      ))
        for (const word of words)
          expect(text, `use/${page.slug}.md line ${String(line)}`).not.toMatch(
            word,
          );
  });
});

describe("a link to an app screen", () => {
  it("keeps its words on the docs site and loses the link", () => {
    const tree = {
      children: [
        {
          type: "element",
          tagName: "p",
          children: [
            {
              type: "element",
              tagName: "a",
              properties: { href: "app:/goals" },
              children: [{ type: "text", value: "Goals" }],
            },
            {
              type: "element",
              tagName: "a",
              properties: { href: "/docs/use/goals/" },
              children: [{ type: "text", value: "the guide" }],
            },
          ],
        },
      ],
    };
    unlinkApp()(tree);
    expect(tree.children[0].children).toEqual([
      { type: "text", value: "Goals" },
      expect.objectContaining({ tagName: "a" }),
    ]);
    expect(isAppLink("app:/goals")).toBe(true);
    expect(isAppLink("/docs/use/goals/")).toBe(false);
  });

  it("keeps its words in the page's Markdown copy", () => {
    const copy = markdownCopy(
      {
        id: "use/goals",
        title: "Goals",
        description: "Follow your goals.",
        body: "Open [Goals](app:/goals), then read [the guide](/docs/use/goals/).",
        mdx: false,
      },
      "https://example.com/docs/use/goals/",
    );
    expect(copy).toContain("Open Goals, then");
    expect(copy).toContain("[the guide](/docs/use/goals/)");
  });
});
