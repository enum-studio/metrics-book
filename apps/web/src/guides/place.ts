import { useQuery } from "@tanstack/react-query";
import { useLocation } from "@tanstack/react-router";
import { pagesOf } from "../apps/contract";
import { shellQuery, type ShellPage } from "../pages/data";
import { useTeamChoice } from "../pages/rail";
import { WORDS } from "../shell/nav-contract/words";
import { pageAddress } from "../shell/sub-pages";
import { sectionOn, useUi } from "../shell/ui";
import { type GuidePage, type GuideSection, guidesOf } from "./types";

export const GUIDES_TITLE = WORDS.guides;
export const BOOK_TITLE = "Metrics Book";
/** Where the core's app guides live: `help/<slug>`, opened at `/pages/help/<slug>`. */
const HELP = /^\/pages\/help(?:\/|$)/u;

/** A guide as the reader meets it: its page, and the words above its title. */
export type GuideHere = {
  path: string;
  title: string;
  /** "Get started", "Read the numbers", ...; "Metrics Book" or "Start guide" for the book's. */
  eyebrow: string;
  /** A business guide of the Metrics Book, whose figures read the book's period. */
  business: boolean;
};

type BookGroup = { pages: ShellPage[] };

const trim = (path: string) => path.replace(/(.)\/$/u, "$1");

/**
 * Whether a guide's screen pattern names a path: `*` stands for one or more
 * whole segments, so `/pages/*` names `/pages/sales` and `/pages/a/b`.
 */
export function screenMatches(pattern: string, path: string): boolean {
  const source = trim(pattern)
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&"))
    .join("[^/]+(?:/[^/]+)*");
  return new RegExp(`^${source}$`, "u").test(trim(path));
}

/** How exactly a pattern names its screen: its letters outside the stars. */
const exactness = (pattern: string) => pattern.replaceAll("*", "").length;

/**
 * The guide that explains a screen: the one whose `screens` name the path,
 * the most exact pattern first, so `/catalog/terms` wins over `/catalog/*`.
 * A guide is never its own screen's help.
 */
export function guideForScreen(
  sections: readonly GuideSection[],
  path: string,
  guides: ReadonlySet<string> = new Set(),
): GuidePage | undefined {
  if (guides.has(trim(path)) || HELP.test(path)) return undefined;
  let best: { page: GuidePage; score: number } | undefined;
  for (const section of sections)
    for (const page of section.pages)
      for (const pattern of page.screens)
        if (screenMatches(pattern, path)) {
          const score = exactness(pattern);
          if (best === undefined || score > best.score) best = { page, score };
        }
  return best?.page;
}

/** Every guide's address: the tree's and the book group's business guides. */
export function guideAddresses(
  sections: readonly GuideSection[],
  book: BookGroup | undefined,
): Set<string> {
  return new Set([
    ...sections.flatMap((section) =>
      section.pages.map((page) => pageAddress(page.path)),
    ),
    ...(book?.pages ?? []).map((page) => pageAddress(page.path)),
  ]);
}

/** Whether a path belongs to Guides: its overview, the book, or any guide. */
export function inGuides(path: string, guides: ReadonlySet<string>): boolean {
  const here = trim(path);
  return (
    here === "/guides" ||
    here === "/book" ||
    here.startsWith("/book/") ||
    HELP.test(here) ||
    guides.has(here)
  );
}

/**
 * The sections Guides shows, in the shell's order. The shell is the one
 * source: it lists the Metrics Book section whenever the reader sees a book
 * group, even with no app guide under it, and never otherwise. With the book
 * screens off (`book` is then undefined) the section keeps only its guides,
 * and goes when it has none.
 */
export function shownSections(
  sections: readonly GuideSection[],
  book: BookGroup | undefined,
): GuideSection[] {
  return sections.filter(
    ({ key, pages }) =>
      pages.length > 0 || (key === "book" && book !== undefined),
  );
}

/** The guide at a path, with its eyebrow, or none when the path is no guide. */
export function guideAt(
  sections: readonly GuideSection[],
  book: (BookGroup & { pages: { path: string; title: string }[] }) | undefined,
  path: string,
): GuideHere | undefined {
  const here = trim(path);
  const business = book?.pages ?? [];
  const index = business.findIndex((page) => pageAddress(page.path) === here);
  const found = business[index];
  if (found !== undefined)
    return {
      path: found.path,
      title: found.title,
      eyebrow: index === 0 ? "Start guide" : BOOK_TITLE,
      business: true,
    };
  for (const section of sections)
    for (const page of section.pages)
      if (pageAddress(page.path) === here)
        return {
          path: page.path,
          title: page.title,
          eyebrow: section.title,
          business: false,
        };
  return undefined;
}

/**
 * Where the reader is in Guides: the tree, the book group's guides, whether
 * the path belongs to Guides, and the guide open there. The shell is read
 * from the cache, as the column reads it.
 */
export function useGuidesPlace() {
  const shell = useQuery(shellQuery);
  const { groups, selected } = useTeamChoice();
  const path = useLocation({ select: (location) => location.pathname });
  const sections = guidesOf(shell.data);
  const ui = useUi();
  // With the Metrics Book screens off, nothing here opens them.
  const group = sectionOn(ui, "book")
    ? groups.find((each) => each.book === true)
    : undefined;
  const book = group && { ...group, pages: pagesOf(group.pages) };
  const addresses = guideAddresses(sections, book);
  return {
    path,
    sections,
    book,
    selected,
    addresses,
    inGuides: inGuides(path, addresses),
    guide: guideAt(sections, book, path),
  };
}
