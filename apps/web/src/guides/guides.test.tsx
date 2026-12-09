import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, onTestFinished } from "vitest";
import { MarkdownContent } from "../catalog/markdown/markdown-content";
import { inboxCountQuery, inboxQuery } from "../inbox/data";
import { pageQuery, shellQuery } from "../pages/data";
import { close, openAt, PAGE, SHELL } from "../pages/test-open";
import { ALL_SECTIONS } from "../shell/section";
import { guideForScreen, screenMatches, shownSections } from "./place";
import { GUIDE_SECTIONS, type GuidePage, type GuideSection } from "./types";

afterEach(() => {
  close();
  document.body.replaceChildren();
});

const page = (slug: string, screens: string[] = []): GuidePage => ({
  path: `help/${slug}`,
  title: `Guide ${slug}`,
  subtitle: `What ${slug} explains.`,
  screens,
  reading_minutes: 2,
  core: true,
});

/** A tree in the contract's shape: every section, in its order. */
const TREE: GuideSection[] = [
  {
    key: "start",
    title: "Get started",
    pages: [page("find-your-way", ["/", "/search"])],
  },
  { key: "book", title: "Metrics Book", pages: [page("metrics-book")] },
  {
    key: "read",
    title: "Read the numbers",
    pages: [page("dashboards", ["/pages/*"]), page("metrics", ["/catalog/*"])],
  },
  { key: "plan", title: "Plan ahead", pages: [page("goals", ["/goals"])] },
  {
    key: "follow",
    title: "Keep track",
    pages: [page("alerts", ["/inbox"])],
  },
];

const withTree = (tree: GuideSection[] = TREE) => ({
  ...structuredClone(SHELL),
  guides: tree,
});

const rail = () => {
  const found = document.querySelector("aside[aria-label=Navigation]");
  if (found === null) throw new Error("no rail");
  return found;
};

describe("a guide's screens", () => {
  it("lets a star stand for a run of whole segments", () => {
    expect(screenMatches("/pages/*", "/pages/sales")).toBe(true);
    expect(screenMatches("/pages/*", "/pages/sales/weekly")).toBe(true);
    expect(screenMatches("/pages/*", "/pages")).toBe(false);
    expect(screenMatches("/catalog", "/catalog/")).toBe(true);
    expect(screenMatches("/catalog", "/catalogue")).toBe(false);
  });

  it("opens the most exact guide, and none on a guide itself", () => {
    const tree: GuideSection[] = [
      {
        key: "read",
        title: "Read the numbers",
        pages: [
          page("metrics", ["/catalog/*"]),
          page("terms", ["/catalog/terms"]),
        ],
      },
    ];
    expect(guideForScreen(tree, "/catalog/terms")?.path).toBe("help/terms");
    expect(guideForScreen(tree, "/catalog/datasets")?.path).toBe(
      "help/metrics",
    );
    expect(guideForScreen(tree, "/pages/help/metrics")).toBeUndefined();
    expect(guideForScreen(tree, "/inbox")).toBeUndefined();
  });
});

/**
 * Each screen has a core guide that explains it, read from the guides'
 * own source (the docs' `use/` pages), or a reason it needs none. A new
 * section fails here until it gets one or the other.
 */
describe("coverage", () => {
  const EXEMPT: Record<string, string> = {
    "/guides": "Guides is the guides themselves; it needs no guide of its own",
  };
  const folder = join(
    dirname(fileURLToPath(import.meta.url)),
    "../../../docs/src/content/docs/use",
  );
  const screens = readdirSync(folder)
    .filter((name) => name.endsWith(".md"))
    .flatMap((name) => {
      const text = readFileSync(join(folder, name), "utf8");
      const line = /^screens:\s*(\[.*\])\s*$/mu.exec(text)?.[1] ?? "[]";
      return JSON.parse(line) as string[];
    });

  it.each(ALL_SECTIONS.map((section) => [section.label, section.to]))(
    "has a guide for %s, or a reason it needs none",
    (_label, to) => {
      const covered = screens.some((pattern) => screenMatches(pattern, to));
      expect(covered || (EXEMPT[to] ?? "") !== "").toBe(true);
    },
  );
});

describe("the order of Guides", () => {
  it("shows the sections on /guides in the contract's order", async () => {
    await openAt("/guides", (client) => {
      client.setQueryData(shellQuery.queryKey, withTree());
    });
    const headings = [...document.querySelectorAll("main h2")].map(
      (heading) => heading.textContent,
    );
    expect(headings).toEqual(GUIDE_SECTIONS.map(({ title }) => title));
    expect(document.querySelector("main h1")?.textContent).toBe("Guides");
    // Each guide is a row of its title and its one-line description.
    const row = document.querySelector("[data-guide-row='help/goals']");
    expect(row?.querySelector("a")?.getAttribute("href")).toBe(
      "/pages/help/goals",
    );
    expect(row?.textContent).toContain("What goals explains.");
  });

  it("puts the Metrics Book after Get started for a book group the tree has no guide for", () => {
    const tree = TREE.filter(({ key }) => key !== "book");
    expect(shownSections(tree, { pages: [] }).map(({ key }) => key)).toEqual([
      "start",
      "book",
      "read",
      "plan",
      "follow",
    ]);
    expect(shownSections(tree, undefined).map(({ key }) => key)).toEqual([
      "start",
      "read",
      "plan",
      "follow",
    ]);
  });
});

describe("the Guides column", () => {
  it("lists every section's guides and marks the open one current", async () => {
    await openAt("/pages/help/goals", (client) => {
      client.setQueryData(shellQuery.queryKey, withTree());
      client.setQueryData(pageQuery("help/goals").queryKey, {
        ...PAGE,
        path: "help/goals",
        title: "Guide goals",
        kind: "guide",
      });
    });
    const column = rail().querySelector("nav[aria-label=Guides]");
    expect(
      [...(column?.querySelectorAll("section h2") ?? [])].map(
        (heading) => heading.textContent,
      ),
    ).toEqual(GUIDE_SECTIONS.map(({ title }) => title));
    expect(
      column
        ?.querySelector("a[href='/pages/help/goals']")
        ?.getAttribute("aria-current"),
    ).toBe("page");
    expect(
      column
        ?.querySelector("a[href='/pages/help/alerts']")
        ?.getAttribute("aria-current"),
    ).toBeNull();
    // The column is Guides' own: back to the workspace, then the overview.
    expect(rail().querySelector("nav[aria-label=Main]")).toBeNull();
    expect(
      [...rail().querySelectorAll("a[href='/']")].map(
        (link) => link.textContent,
      ),
    ).toContain("Back to workspace");
    expect(
      rail().querySelector("a[href='/guides']")?.getAttribute("aria-current"),
    ).toBeNull();
  });

  it("names the guide's section above its title", async () => {
    await openAt("/pages/help/dashboards", (client) => {
      client.setQueryData(shellQuery.queryKey, withTree());
      client.setQueryData(pageQuery("help/dashboards").queryKey, {
        ...PAGE,
        path: "help/dashboards",
        title: "Guide dashboards",
        kind: "guide",
        reading_minutes: 2,
      });
    });
    expect(document.querySelector("[data-guide-eyebrow]")?.textContent).toBe(
      "Read the numbers",
    );
    // An app guide's meta line holds its minutes alone.
    expect(document.querySelector("[data-reading-time]")?.textContent).toBe(
      "2 min read",
    );
    // A guide is never its own screen's help.
    expect(document.querySelector("[data-help-link]")).toBeNull();
  });
});

describe("Help for this page", () => {
  const seedInbox = (tree: GuideSection[]) => (client: QueryClient) => {
    client.setQueryData(shellQuery.queryKey, withTree(tree));
    client.setQueryData(inboxCountQuery().queryKey, { unread_count: 0 });
    client.setQueryData(inboxQuery().queryKey, {
      notifications: [],
      unread_count: 0,
      next_cursor: null,
    });
  };

  it("opens the guide whose screens name the route", async () => {
    await openAt("/inbox", seedInbox(TREE));
    const links = [...document.querySelectorAll("a[data-help-link]")];
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect(link.getAttribute("href")).toBe("/pages/help/alerts");
      expect(link.getAttribute("aria-label")).toBe("Help for this page");
      expect(link.getAttribute("title")).toBe("Help for this page");
    }
  });

  it("shows no button on a screen no guide explains", async () => {
    await openAt(
      "/inbox",
      seedInbox(TREE.filter(({ key }) => key !== "follow")),
    );
    expect(document.querySelector("[data-help-link]")).toBeNull();
  });
});

describe("the Markdown's look", () => {
  const render = (look: "prose" | "compact" | undefined) => {
    const element = document.createElement("div");
    document.body.append(element);
    const root = createRoot(element);
    act(() => {
      root.render(
        <MarkdownContent
          text={"- [one](/catalog)\n\n| a | b |\n|---|---|\n| 1 | 2 |"}
          lookup={() => undefined}
          {...(look === undefined ? {} : { look })}
        />,
      );
    });
    onTestFinished(() => {
      act(() => {
        root.unmount();
      });
    });
    return element.querySelector("[data-markdown-look]");
  };

  it("leaves links, lists and tables to the prose in the prose look", () => {
    const wrapper = render("prose");
    expect(wrapper?.getAttribute("data-markdown-look")).toBe("prose");
    expect(wrapper?.className).not.toMatch(/\[&_a\]|\[&_ul\]|space-y/u);
    expect(wrapper?.querySelector("table")?.className).toBe("");
    expect(wrapper?.querySelector("[role=region]")).toBeNull();
  });

  it("keeps its own utilities everywhere else", () => {
    const wrapper = render(undefined);
    expect(wrapper?.getAttribute("data-markdown-look")).toBe("compact");
    expect(wrapper?.className).toContain("[&_a]:underline");
    expect(wrapper?.querySelector("[role=region] table")).not.toBeNull();
  });
});
