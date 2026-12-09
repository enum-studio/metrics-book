import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ChevronDown } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { bookNavQuery } from "../book/data";
import { pageAddress } from "../shell/sub-pages";
import { NAV_ROW } from "../shell/tree";
import { KindLink } from "../shell/ui";
import { GUIDES_TITLE, shownSections, useGuidesPlace } from "./place";
import type { GuideSectionKey } from "./types";

/** Where a row of the tree opens: a screen of Guides, a book area, or a page. */
export type TreeTarget =
  { to: "/guides" | "/book" } | { area: string } | { page: string };

/** One row of the Guides tree, as the tree and Previous and Next read it. */
export type TreeRow = {
  /** The row's app address, such as `/book` or `/pages/help/goals`. */
  address: string;
  title: string;
  target: TreeTarget;
};

export type TreeSection = {
  key: GuideSectionKey;
  title: string;
  rows: TreeRow[];
};

const trim = (path: string) => path.replace(/(.)\/$/u, "$1");

const pageRow = (path: string, title: string): TreeRow => ({
  address: pageAddress(path),
  title,
  target: { page: path },
});

/**
 * The Guides tree in its order: Overview first in the first section, then
 * each section's guides. The Metrics Book holds its Overview, the start
 * guide, the areas of the team the switcher shows, the other business
 * guides, then its app guides; the areas come from the book read without
 * values, so the tree reads no metric. `flat` is the same rows in one list,
 * and `here` the row open now.
 */
export function useGuideTree() {
  const { sections, book, path, selected, inGuides } = useGuidesPlace();
  const nav = useQuery({
    ...bookNavQuery(selected),
    enabled: inGuides && book !== undefined,
  });
  const [start, ...rest] = book?.pages ?? [];
  const labels = new Map(
    (nav.data?.areas ?? []).map((area) => [area.name, area.label]),
  );
  const areas = (nav.data?.team?.areas ?? []).flatMap((name): TreeRow[] => {
    const label = labels.get(name);
    return label === undefined
      ? []
      : [
          {
            address: `/book/areas/${name}`,
            title: label,
            target: { area: name },
          },
        ];
  });
  const tree: TreeSection[] = shownSections(sections, book).map(
    (section, index) => ({
      key: section.key,
      title: section.title,
      rows: [
        ...(index === 0
          ? [
              {
                address: "/guides",
                title: "Overview",
                target: { to: "/guides" },
              } satisfies TreeRow,
            ]
          : []),
        ...(section.key === "book"
          ? [
              ...(book === undefined
                ? []
                : [
                    {
                      address: "/book",
                      title: "Overview",
                      target: { to: "/book" },
                    } satisfies TreeRow,
                  ]),
              ...(start === undefined
                ? []
                : [pageRow(start.path, start.title)]),
              ...areas,
              ...rest.map((page) => pageRow(page.path, page.title)),
            ]
          : []),
        ...section.pages.map((page) => pageRow(page.path, page.title)),
      ],
    }),
  );
  const flat = tree.flatMap((section) => section.rows);
  const here = trim(path);
  return {
    tree,
    flat,
    here,
    current: flat.find((row) => row.address === here),
  };
}

/** A row's link: the in-app route, or a page link that follows the shell's link rules. */
export function TreeLink({
  row,
  className,
  current,
  children,
  rel,
}: {
  row: TreeRow;
  className: string;
  current?: boolean;
  children: ReactNode;
  rel?: string;
}) {
  const ariaCurrent = current === true ? "page" : undefined;
  const { target } = row;
  if ("page" in target)
    return (
      <KindLink
        kind="page"
        values={{ path: target.page }}
        className={className}
        render={(content) => (
          <Link
            to="/pages/$"
            params={{ _splat: target.page }}
            activeOptions={{ exact: true }}
            activeProps={{}}
            title={row.title}
            rel={rel}
            className={className}
            aria-current={ariaCurrent}
          >
            {content}
          </Link>
        )}
      >
        {children}
      </KindLink>
    );
  if ("area" in target)
    return (
      <Link
        to="/book/areas/$area"
        params={{ area: target.area }}
        activeOptions={{ exact: true }}
        activeProps={{}}
        title={row.title}
        rel={rel}
        className={className}
        aria-current={ariaCurrent}
      >
        {children}
      </Link>
    );
  return (
    <Link
      to={target.to}
      activeOptions={{ exact: true, includeSearch: false }}
      activeProps={{}}
      rel={rel}
      className={className}
      aria-current={ariaCurrent}
    >
      {children}
    </Link>
  );
}

function Section({
  section,
  holdsCurrent,
  here,
}: {
  section: TreeSection;
  holdsCurrent: boolean;
  here: string;
}) {
  const [folded, setFolded] = useState(false);
  const list = useId();
  // The section of the open page never folds.
  const open = holdsCurrent || !folded;
  return (
    <section
      aria-label={section.title}
      data-guides-section={section.title}
      className="guides-tree-section"
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={list}
        aria-disabled={holdsCurrent || undefined}
        className="guides-tree-heading"
        onClick={() => {
          // The section holding the open page never folds: no state to keep.
          if (!holdsCurrent) setFolded(open);
        }}
      >
        <span className="min-w-0 flex-1 truncate">{section.title}</span>
        <ChevronDown
          size={14}
          strokeWidth={1.75}
          aria-hidden="true"
          className="guides-tree-chevron"
        />
      </button>
      <ul id={list} hidden={!open} className="flex flex-col gap-px">
        {section.rows.map((row) => (
          <li key={row.address}>
            <TreeLink
              row={row}
              className={NAV_ROW}
              current={row.address === here}
            >
              <span className="min-w-0 flex-1 truncate">{row.title}</span>
            </TreeLink>
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * The Guides tree, in the docs sidebar's look: a folding heading per section
 * in the shell's order, its rows as links under it. The section holding the
 * open page is always open; the rest fold on their heading, and the fold
 * lives in this component only.
 */
export function GuidesTree() {
  const { tree, here } = useGuideTree();
  return (
    <nav aria-label={GUIDES_TITLE} className="guides-tree">
      {tree.map((section) => (
        <Section
          key={section.key}
          section={section}
          here={here}
          holdsCurrent={section.rows.some((row) => row.address === here)}
        />
      ))}
    </nav>
  );
}
