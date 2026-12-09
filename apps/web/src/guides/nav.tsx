import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { bookNavQuery } from "../book/data";
import { pageAddress } from "../shell/sub-pages";
import { NAV_HEADING, NAV_ROW } from "../shell/tree";
import { KindLink } from "../shell/ui";
import { GUIDES_TITLE, shownSections, useGuidesPlace } from "./place";
import type { GuideSection } from "./types";

/** One guide in the column: a project page, opened at `/pages/<path>`. */
function GuideRow({
  path,
  title,
  here,
}: {
  path: string;
  title: string;
  here: string;
}) {
  return (
    <li>
      <KindLink
        kind="page"
        values={{ path }}
        className={NAV_ROW}
        render={(content) => (
          <Link
            to="/pages/$"
            params={{ _splat: path }}
            activeOptions={{ exact: true }}
            activeProps={{}}
            title={title}
            className={NAV_ROW}
            aria-current={pageAddress(path) === here ? "page" : undefined}
          >
            {content}
          </Link>
        )}
      >
        <span className="min-w-0 flex-1 truncate">{title}</span>
      </KindLink>
    </li>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} data-guides-section={title}>
      <h2 className={NAV_HEADING}>{title}</h2>
      <ul className="flex flex-col gap-px">{children}</ul>
    </section>
  );
}

/**
 * The Metrics Book's rows: Overview, the start guide, the areas of the team
 * the switcher shows, the other business guides, then the section's app
 * guides. The areas come from the book read without values, so the column
 * reads no metric.
 */
function BookRows({ section }: { section: GuideSection | undefined }) {
  const { book, path, selected, inGuides } = useGuidesPlace();
  const nav = useQuery({
    ...bookNavQuery(selected),
    enabled: inGuides && book !== undefined,
  });
  const [start, ...rest] = book?.pages ?? [];
  const labels = new Map(
    (nav.data?.areas ?? []).map((area) => [area.name, area.label]),
  );
  const areas = (nav.data?.team?.areas ?? []).flatMap((name) => {
    const label = labels.get(name);
    return label === undefined ? [] : [{ name, label }];
  });
  return (
    <>
      {book !== undefined && (
        <li>
          <Link
            to="/book"
            activeOptions={{ exact: true, includeSearch: false }}
            activeProps={{}}
            className={NAV_ROW}
            aria-current={path === "/book" ? "page" : undefined}
          >
            <span className="min-w-0 flex-1 truncate">Overview</span>
          </Link>
        </li>
      )}
      {start !== undefined && (
        <GuideRow path={start.path} title={start.title} here={path} />
      )}
      {areas.map(({ name, label }) => (
        <li key={`area:${name}`}>
          <Link
            to="/book/areas/$area"
            params={{ area: name }}
            activeOptions={{ exact: true }}
            activeProps={{}}
            title={label}
            className={NAV_ROW}
            aria-current={path === `/book/areas/${name}` ? "page" : undefined}
          >
            <span className="min-w-0 flex-1 truncate">{label}</span>
          </Link>
        </li>
      ))}
      {rest.map((page) => (
        <GuideRow
          key={page.path}
          path={page.path}
          title={page.title}
          here={path}
        />
      ))}
      {(section?.pages ?? []).map((page) => (
        <GuideRow
          key={page.path}
          path={page.path}
          title={page.title}
          here={path}
        />
      ))}
    </>
  );
}

/**
 * The column inside Guides, in the docs sidebar's look: a heading per
 * section in the shell's order, its guides as links under it. The Metrics
 * Book shows when the project has a book group or the tree has its section.
 */
export function GuidesNav() {
  const { sections, book, path } = useGuidesPlace();
  return (
    <nav aria-label={GUIDES_TITLE} className="flex flex-col gap-1">
      {shownSections(sections, book).map((section) => (
        <Group key={section.key} title={section.title}>
          {section.key === "book" ? (
            <BookRows section={section} />
          ) : (
            section.pages.map((page) => (
              <GuideRow
                key={page.path}
                path={page.path}
                title={page.title}
                here={path}
              />
            ))
          )}
        </Group>
      ))}
    </nav>
  );
}
