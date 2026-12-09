import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { QueryClient } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { MarkdownContent } from "../catalog/markdown/markdown-content";
import { bookNavQuery } from "../book/data";
import { inboxCountQuery, inboxQuery } from "../inbox/data";
import { pageQuery, shellQuery } from "../pages/data";
import { close, openAt, PAGE, SHELL } from "../pages/test-open";
import { ALL_SECTIONS } from "../shell/section";
import type { Section } from "../shell/ui";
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

/** The Guides tree in the sheet's own left column. */
const sheetTree = () => {
  const found = document.querySelector(
    "main .guides-layout-tree nav[aria-label=Guides]",
  );
  if (found === null) throw new Error("no tree");
  return found;
};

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
    const headings = [
      ...document.querySelectorAll("main [data-guides-section] h2"),
    ].map((heading) => heading.textContent);
    expect(headings).toEqual(GUIDE_SECTIONS.map(({ title }) => title));
    expect(document.querySelector("main h1")?.textContent).toBe("Guides");
    // Each guide is a row of its title and its one-line description.
    const row = document.querySelector("[data-guide-row='help/goals']");
    expect(row?.querySelector("a")?.getAttribute("href")).toBe(
      "/pages/help/goals",
    );
    expect(row?.textContent).toContain("What goals explains.");
  });

  it("shows the shell's Metrics Book section as the shell lists it, and drops it empty once the book is off", () => {
    const empty = TREE.map((section) =>
      section.key === "book" ? { ...section, pages: [] } : section,
    );
    expect(shownSections(empty, { pages: [] }).map(({ key }) => key)).toEqual([
      "start",
      "book",
      "read",
      "plan",
      "follow",
    ]);
    expect(shownSections(empty, undefined).map(({ key }) => key)).toEqual([
      "start",
      "read",
      "plan",
      "follow",
    ]);
    // The book's own guide stays listed with the book screens off.
    expect(shownSections(TREE, undefined).map(({ key }) => key)).toContain(
      "book",
    );
  });
});

const BOOK_GROUP = {
  name: "Metrics Book",
  book: true as const,
  pages: [
    {
      path: "book/money",
      title: "How the shop makes money",
      kind: "guide" as const,
      badge: null,
      icon: null,
      subpages: [],
    },
  ],
};

describe("Guides with the book screens off", () => {
  const seed = (off: Section[]) => (client: QueryClient) => {
    client.setQueryData(shellQuery.queryKey, {
      ...withTree(),
      groups: [BOOK_GROUP, ...SHELL.groups],
      ui: { enabled: true, sections: { off }, links: {} },
    });
    client.setQueryData(bookNavQuery("").queryKey, {
      guides: [],
      areas: [],
      team: null,
      period: {
        from: "2026-08-27",
        to: "2026-11-24",
        comparison_from: null,
        comparison_to: null,
      },
      values_truncated: false,
      values_read: false,
    });
  };

  it("lists the book's rows in the tree while the book is on", async () => {
    await openAt("/guides", seed([]));
    expect(sheetTree().querySelector("a[href='/book']")).not.toBeNull();
  });

  it("shows only the section's guides, and no link into the book, with it off", async () => {
    await openAt("/guides", seed(["book"]));
    expect(sheetTree().querySelector("a[href='/book']")).toBeNull();
    expect(document.querySelector("main a[href='/book']")).toBeNull();
    const section = sheetTree().querySelector(
      "[data-guides-section='Metrics Book']",
    );
    expect(section?.textContent).toContain("Guide metrics-book");
    expect(section?.textContent).not.toContain("Overview");
    expect(section?.querySelector("a[href='/guides']")).toBeNull();
  });
});

describe("the Guides layout", () => {
  const seedGoals = (client: QueryClient) => {
    client.setQueryData(shellQuery.queryKey, withTree());
    client.setQueryData(pageQuery("help/goals").queryKey, {
      ...PAGE,
      path: "help/goals",
      title: "Guide goals",
      kind: "guide",
    });
  };
  /** The tree in the sheet's own column, beside the page. */
  const tree = () => {
    const found = document.querySelector(
      "main [data-guides-layout] .guides-layout-tree nav[aria-label=Guides]",
    );
    if (found === null) throw new Error("no tree");
    return found;
  };

  it("lays out the tree, the page and On this page inside the sheet, and leaves the left column the workspace's", async () => {
    await openAt("/pages/help/goals", seedGoals);
    const layout = document.querySelector("main [data-guides-layout]");
    // The sheet's own width decides: guides.css names the container.
    expect(layout?.className).toBe("guides-layout");
    const grid = layout?.firstElementChild;
    expect(grid?.className).toBe("guides-layout-grid");
    expect(
      [...(grid?.children ?? [])].map((column) => column.className),
    ).toEqual(["guides-layout-tree", "guides-layout-page"]);
    // The guide sits in the middle column, its title the page's one h1.
    expect(grid?.querySelector(".guides-layout-page h1")?.textContent).toBe(
      "Guide goals",
    );
    // The left column and its Resources entry stay the workspace's.
    expect(rail().querySelector("nav[aria-label=Main]")).not.toBeNull();
    expect(rail().querySelector("nav[aria-label=Guides]")).toBeNull();
    expect(
      rail().querySelector("a[href='/guides']")?.getAttribute("aria-current"),
    ).toBe("true");
    expect(rail().textContent).not.toContain("Back to workspace");
    // The file's first guide page loads the page route: allow for a busy machine.
  }, 30_000);

  it("keeps the layout off an export of a guide", async () => {
    await openAt("/pages/help/goals?export=pdf", (client) => {
      seedGoals(client);
    });
    expect(document.querySelector("[data-guides-layout]")).toBeNull();
  });

  it("keeps the layout off a screen outside Guides", async () => {
    await openAt("/inbox", (client) => {
      client.setQueryData(shellQuery.queryKey, withTree());
      client.setQueryData(inboxCountQuery().queryKey, { unread_count: 0 });
      client.setQueryData(inboxQuery().queryKey, {
        notifications: [],
        unread_count: 0,
        next_cursor: null,
      });
    });
    expect(document.querySelector("[data-guides-layout]")).toBeNull();
  });

  it("opens the same tree under Guide contents, and closes it on a choice", async () => {
    await openAt("/pages/help/goals", seedGoals);
    const contents = document.querySelector("main [data-guide-contents]");
    const button = contents?.querySelector("button");
    if (!contents || !button) throw new Error("no Guide contents");
    expect(button.textContent).toBe("Guide contents");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(contents.querySelector("nav[aria-label=Guides]")).toBeNull();
    act(() => {
      button.click();
    });
    expect(button.getAttribute("aria-expanded")).toBe("true");
    const inline = contents.querySelector("nav[aria-label=Guides]");
    expect(
      [...(inline?.querySelectorAll("a") ?? [])].map((link) =>
        link.getAttribute("href"),
      ),
    ).toEqual(
      [...tree().querySelectorAll("a")].map((link) =>
        link.getAttribute("href"),
      ),
    );
    const alerts = inline?.querySelector<HTMLAnchorElement>(
      "a[href='/pages/help/alerts']",
    );
    act(() => {
      alerts?.click();
    });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(contents.querySelector("nav[aria-label=Guides]")).toBeNull();
  });

  it("lists every section's guides, Overview first, and marks the open one current", async () => {
    await openAt("/pages/help/goals", seedGoals);
    expect(
      [...tree().querySelectorAll("section")].map((section) =>
        section.getAttribute("aria-label"),
      ),
    ).toEqual(GUIDE_SECTIONS.map(({ title }) => title));
    const first = tree().querySelector("a");
    expect(first?.getAttribute("href")).toBe("/guides");
    expect(first?.textContent).toBe("Overview");
    expect(
      tree()
        .querySelector("a[href='/pages/help/goals']")
        ?.getAttribute("aria-current"),
    ).toBe("page");
    expect(
      tree()
        .querySelector("a[href='/pages/help/alerts']")
        ?.getAttribute("aria-current"),
    ).toBeNull();
  });

  it("folds a section on its heading, and never the one holding the open page", async () => {
    await openAt("/pages/help/goals", seedGoals);
    const heading = (title: string) => {
      const found = tree().querySelector<HTMLButtonElement>(
        `[data-guides-section='${title}'] > button`,
      );
      if (found === null) throw new Error(`no ${title}`);
      return found;
    };
    const list = (title: string) =>
      document.getElementById(
        heading(title).getAttribute("aria-controls") ?? "",
      );
    expect(heading("Keep track").getAttribute("aria-expanded")).toBe("true");
    act(() => {
      heading("Keep track").click();
    });
    expect(heading("Keep track").getAttribute("aria-expanded")).toBe("false");
    expect(list("Keep track")?.hidden).toBe(true);
    act(() => {
      heading("Keep track").click();
    });
    expect(list("Keep track")?.hidden).toBe(false);
    // Plan ahead holds the open guide: it stays open.
    act(() => {
      heading("Plan ahead").click();
    });
    expect(heading("Plan ahead").getAttribute("aria-expanded")).toBe("true");
    expect(list("Plan ahead")?.hidden).toBe(false);
  });

  it("makes the heading of the open page's section a no-op, and keeps it open after leaving", async () => {
    const { router } = await openAt("/pages/help/goals", (client) => {
      seedGoals(client);
      client.setQueryData(pageQuery("help/alerts").queryKey, {
        ...PAGE,
        path: "help/alerts",
        title: "Guide alerts",
        kind: "guide",
      });
    });
    const heading = (title: string) => {
      const found = tree().querySelector<HTMLButtonElement>(
        `[data-guides-section='${title}'] > button`,
      );
      if (found === null) throw new Error(`no ${title}`);
      return found;
    };
    expect(heading("Plan ahead").getAttribute("aria-disabled")).toBe("true");
    expect(heading("Keep track").getAttribute("aria-disabled")).toBeNull();
    act(() => {
      heading("Plan ahead").click();
    });
    await act(async () => {
      await router.navigate({
        to: "/pages/$",
        params: { _splat: "help/alerts" },
      });
    });
    // The click set nothing: Plan ahead is still open once it holds no page.
    expect(heading("Plan ahead").getAttribute("aria-expanded")).toBe("true");
    expect(heading("Plan ahead").getAttribute("aria-disabled")).toBeNull();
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

describe("Previous and Next", () => {
  const pager = () =>
    [
      ...document.querySelectorAll(
        "main nav[aria-label='Previous and next'] a",
      ),
    ].map((link) => [link.getAttribute("rel"), link.getAttribute("href")]);
  const seedPage = (path: string) => (client: QueryClient) => {
    client.setQueryData(shellQuery.queryKey, withTree());
    client.setQueryData(pageQuery(path).queryKey, {
      ...PAGE,
      path,
      title: `Guide ${path}`,
      kind: "guide",
    });
  };

  it("follows the tree's flat order across sections", async () => {
    await openAt("/pages/help/metrics-book", seedPage("help/metrics-book"));
    expect(pager()).toEqual([
      ["prev", "/pages/help/find-your-way"],
      ["next", "/pages/help/dashboards"],
    ]);
  });

  it("gives the first row no Previous and the last no Next", async () => {
    await openAt("/guides", (client) => {
      client.setQueryData(shellQuery.queryKey, withTree());
    });
    expect(pager()).toEqual([["next", "/pages/help/find-your-way"]]);
    close();
    await openAt("/pages/help/alerts", seedPage("help/alerts"));
    expect(pager()).toEqual([["prev", "/pages/help/goals"]]);
  });
});

describe("the Guides overview", () => {
  const JOBS = [
    {
      title: "Connect Claude or ChatGPT",
      line: "Add this setup to your agent.",
      path: "help/find-your-way",
      anchor: "connect",
    },
    {
      title: "Set an alert",
      line: "Hear when a number moves.",
      path: "help/alerts",
      anchor: "follow-a-metric",
    },
  ];

  it("opens with the first two guides of the first section, the first primary", async () => {
    const tree = TREE.map((section) =>
      section.key === "start"
        ? {
            ...section,
            pages: [...section.pages, page("your-agent"), page("ask")],
          }
        : section,
    );
    await openAt("/guides", (client) => {
      client.setQueryData(shellQuery.queryKey, withTree(tree));
    });
    const buttons = [...document.querySelectorAll("[data-guides-start] a")];
    expect(
      buttons.map((link) => [link.getAttribute("href"), link.className]),
    ).toEqual([
      ["/pages/help/find-your-way", "mb-button primary"],
      ["/pages/help/your-agent", "mb-button"],
    ]);
  });

  it("lists the shell's common jobs, each opening its guide at its section", async () => {
    await openAt("/guides", (client) => {
      client.setQueryData(shellQuery.queryKey, {
        ...withTree(),
        guide_jobs: JOBS,
      });
    });
    const jobs = document.querySelector("[data-guides-jobs]");
    expect(jobs?.querySelector("h2")?.textContent).toBe("Common jobs");
    expect(
      [...(jobs?.querySelectorAll("li") ?? [])].map((item) => [
        item.querySelector("a")?.getAttribute("href"),
        item.querySelector("a")?.textContent,
        item.querySelector("p")?.textContent,
      ]),
    ).toEqual([
      [
        "/pages/help/find-your-way#connect",
        "Connect Claude or ChatGPT",
        "Add this setup to your agent.",
      ],
      [
        "/pages/help/alerts#follow-a-metric",
        "Set an alert",
        "Hear when a number moves.",
      ],
    ]);
    // Two columns, one on a phone: guides.css decides by the sheet's width.
    expect(jobs?.querySelector("ul")?.className).toBe("guides-jobs");
  });

  it("shows no Common jobs when the shell lists none", async () => {
    await openAt("/guides", (client) => {
      client.setQueryData(shellQuery.queryKey, withTree());
    });
    expect(document.querySelector("[data-guides-jobs]")).toBeNull();
  });
});

describe("On this page follows the scroll", () => {
  const seed = (client: QueryClient) => {
    client.setQueryData(shellQuery.queryKey, withTree());
    client.setQueryData(pageQuery("help/dashboards").queryKey, {
      ...PAGE,
      path: "help/dashboards",
      title: "Guide dashboards",
      kind: "guide",
      sections: [
        { title: "One", blocks: [] },
        { title: "Two", blocks: [] },
        { title: "Three", blocks: [] },
      ],
    });
  };
  /** Each heading's distance from the viewport's top, as a scroll leaves it. */
  const place = (tops: Record<string, number>) => {
    for (const [id, top] of Object.entries(tops)) {
      const heading = document.getElementById(id);
      if (heading === null) throw new Error(`no ${id}`);
      heading.getBoundingClientRect = () => ({ top }) as DOMRect;
    }
  };
  const scroll = (target: EventTarget = document) => {
    act(() => {
      target.dispatchEvent(new Event("scroll"));
    });
  };
  const lit = () =>
    [
      ...document.querySelectorAll(
        "[data-on-this-page='side'] a[aria-current=location]",
      ),
    ].map((link) => link.getAttribute("href"));
  const page = document.documentElement;
  const measure = (scrollTop: number) => {
    Object.defineProperty(page, "scrollTop", {
      value: scrollTop,
      configurable: true,
    });
    Object.defineProperty(page, "clientHeight", {
      value: 800,
      configurable: true,
    });
    Object.defineProperty(page, "scrollHeight", {
      value: 2000,
      configurable: true,
    });
  };
  afterEach(() => {
    for (const key of ["scrollTop", "clientHeight", "scrollHeight"])
      Reflect.deleteProperty(page, key);
  });

  it("lights the last section whose heading passed the top band", async () => {
    await openAt("/pages/help/dashboards", seed);
    measure(0);
    place({ one: 400, two: 900, three: 1400 });
    scroll();
    expect(lit()).toEqual([]);
    place({ one: -300, two: 40, three: 600 });
    measure(700);
    // The sheet scrolls on some widths: a scroll of any element is heard.
    scroll(document.querySelector("main") ?? document);
    expect(lit()).toEqual(["#two"]);
  });

  it("lights the last section once the page is scrolled to its end", async () => {
    await openAt("/pages/help/dashboards", seed);
    place({ one: -900, two: -400, three: 300 });
    measure(1200);
    scroll();
    expect(lit()).toEqual(["#three"]);
  });

  it("follows a resize, and stops listening once the guide closes", async () => {
    await openAt("/pages/help/dashboards", seed);
    measure(0);
    place({ one: 50, two: 900, three: 1400 });
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(lit()).toEqual(["#one"]);
    const removed = vi.spyOn(window, "removeEventListener");
    close();
    const calls = removed.mock.calls;
    removed.mockRestore();
    // Added in capture phase, so removed in capture phase, or it stays.
    const scrolls = calls.filter(([type]) => type === "scroll");
    expect(scrolls).toHaveLength(1);
    expect(scrolls[0]?.[2]).toMatchObject({ capture: true });
    expect(calls.map(([type]) => type)).toContain("resize");
  });

  it("no longer changes the lit link on a scroll after the guide closes", async () => {
    await openAt("/pages/help/dashboards", seed);
    measure(0);
    place({ one: 50, two: 900, three: 1400 });
    scroll();
    expect(lit()).toEqual(["#one"]);
    const heading = document.getElementById("one");
    const detached = vi.fn(() => ({ top: 900 }) as DOMRect);
    if (heading !== null) heading.getBoundingClientRect = detached;
    close();
    detached.mockClear();
    scroll();
    expect(detached).not.toHaveBeenCalled();
    expect(lit()).toEqual([]);
  });
});

describe("On this page", () => {
  it("gives sections with the same title ids and links of their own", async () => {
    await openAt("/pages/help/dashboards", (client) => {
      client.setQueryData(shellQuery.queryKey, withTree());
      client.setQueryData(pageQuery("help/dashboards").queryKey, {
        ...PAGE,
        path: "help/dashboards",
        title: "Guide dashboards",
        kind: "guide",
        sections: [
          { title: "Pick a period", blocks: [] },
          { title: "Compare", blocks: [] },
          { title: "Compare", blocks: [] },
          { title: "Compare 2", blocks: [] },
        ],
      });
    });
    const ids = [...document.querySelectorAll("main h2[id]")].map(
      (heading) => heading.id,
    );
    expect(new Set(ids).size).toBe(ids.length);
    // A title that slugs to an anchor already taken gets the next number.
    expect(ids.slice(0, 4)).toEqual([
      "pick-a-period",
      "compare",
      "compare-2",
      "compare-2-2",
    ]);
    const links = [
      ...document.querySelectorAll("[data-on-this-page='folded'] a"),
    ].map((link) => link.getAttribute("href"));
    expect(links).toEqual([
      "#pick-a-period",
      "#compare",
      "#compare-2",
      "#compare-2-2",
    ]);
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

describe("Help for this page on every screen at desktop width", () => {
  // Every screen a guide of the docs' use/ pages names.
  const SCREENS = [
    "/",
    "/search",
    "/pages/*",
    "/inbox",
    "/goals",
    "/goals/*",
    "/book",
    "/book/*",
    "/questions",
    "/questions/*",
    "/saved",
    "/saved/*",
    "/catalog",
    "/catalog/*",
    "/settings",
    "/settings/connections",
  ];
  const tree: GuideSection[] = [
    {
      key: "read",
      title: "Read the numbers",
      pages: [page("everything", SCREENS)],
    },
  ];
  const PATHS = [
    ...ALL_SECTIONS.map(({ to }) => to),
    "/pages/sales/overview",
    "/settings/connections",
    "/book",
  ];
  const seed = (sections: GuideSection[]) => (client: QueryClient) => {
    client.setQueryData(shellQuery.queryKey, withTree(sections));
  };
  /** The button in the left column's account row, which shows from 1024 px; the top bar's is the narrow one. */
  const inColumn = () => rail().querySelector("a[data-help-link]");

  it.each(PATHS)(
    "shows the button on %s where a guide names it",
    async (to) => {
      await openAt(to, seed(tree));
      const named = guideForScreen(tree, to);
      if (named === undefined) expect(inColumn()).toBeNull();
      else
        expect(inColumn()?.getAttribute("href")).toBe(`/pages/${named.path}`);
      // No longer in the sheet's own row, so no page title moves.
      expect(document.querySelector("main a[data-help-link]")).toBeNull();
      close();
    },
  );

  it.each(PATHS)(
    "shows no button on %s where no guide names it",
    async (to) => {
      await openAt(to, seed([]));
      expect(inColumn()).toBeNull();
      close();
    },
  );

  it("covers Home, Search, Settings, Goals, Saved, Questions, the book, the catalog and a dashboard", () => {
    for (const to of [
      "/",
      "/search",
      "/settings",
      "/settings/connections",
      "/goals",
      "/saved",
      "/questions",
      "/book",
      "/catalog",
      "/pages/sales/overview",
    ])
      expect(guideForScreen(tree, to)?.path).toBe("help/everything");
    expect(guideForScreen(tree, "/guides")).toBeUndefined();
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

describe("a link to a guide's section", () => {
  it("scrolls the section into view once the guide's data arrives after the first render", async () => {
    const scrolled: string[] = [];
    const spy = vi
      .spyOn(Element.prototype, "scrollIntoView")
      .mockImplementation(function (this: Element) {
        scrolled.push(this.id);
      });
    onTestFinished(() => {
      spy.mockRestore();
    });
    const { client } = await openAt("/pages/help/x#anchor", (seeded) => {
      seeded.setQueryData(shellQuery.queryKey, withTree());
    });
    expect(document.getElementById("anchor")).toBeNull();
    expect(scrolled).toEqual([]);
    await act(async () => {
      client.setQueryData(pageQuery("help/x").queryKey, {
        ...PAGE,
        path: "help/x",
        title: "Guide x",
        kind: "guide",
        sections: [
          { title: "Intro", blocks: [] },
          { title: "Anchor", blocks: [] },
        ],
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(scrolled).toEqual(["anchor"]);
  });
});

describe("the sticky columns under the bars", () => {
  const css = (name: string) =>
    readFileSync(join(dirname(fileURLToPath(import.meta.url)), name), "utf8");
  const below = "var(--viewing-bar) + var(--top-bar) + var(--space-6)";

  it("start the tree and On this page below the viewing banner and the phone top bar", () => {
    for (const file of ["guides.css", "../pages/guide.css"]) {
      const text = css(file).replace(/\s+/gu, " ");
      expect(text).toContain(`top: calc(${below})`);
      expect(text).toContain(
        "max-height: calc( 100dvh - var(--viewing-bar) - var(--top-bar) - 2 * var(--space-6) )",
      );
    }
    expect(css("../styles.css")).toMatch(/--top-bar: calc\(3\.25rem/u);
  });
});
