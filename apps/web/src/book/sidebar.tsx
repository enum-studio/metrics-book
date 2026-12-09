import { KindLink } from "../shell/ui";
import { useQuery } from "@tanstack/react-query";
import { Link, useLocation } from "@tanstack/react-router";
import { useTeamChoice } from "../pages/rail";
import { pageAddress } from "../shell/sub-pages";
import { NAV_ROW } from "../shell/tree";
import { bookNavQuery } from "./data";

export const BOOK_TITLE = "Metrics Book";

/**
 * The Metrics Book's place in the sidebar: one entry in Resources, right
 * after Catalog. `available` is false when the project has no book group;
 * `inBook` is true on the overview, an area page or one of the book's guides,
 * where the entry lists its sub links and the top bar names the section.
 */
export function useBookPlace() {
  const { groups, selected } = useTeamChoice();
  const path = useLocation({ select: (location) => location.pathname });
  const group = groups.find((each) => each.book === true);
  const guides = group?.pages ?? [];
  const inBook =
    group !== undefined &&
    (path === "/book" ||
      path.startsWith("/book/") ||
      guides.some((page) => pageAddress(page.path) === path));
  return { available: group !== undefined, inBook, path, guides, selected };
}

/**
 * The Metrics Book's sub links under its Resources entry: the start guide,
 * the area pages of the team the switcher shows, then the other guides.
 * They show only while the reader is in the book, and never in the
 * collapsed rail, as a dashboard's sub pages.
 */
export function BookSubLinks({ compact }: { compact: boolean }) {
  const { inBook, path, guides, selected } = useBookPlace();
  const book = useQuery({
    ...bookNavQuery(selected),
    enabled: inBook && !compact,
  });
  if (!inBook || compact) return null;
  const [start, ...rest] = guides;
  const labels = new Map(
    (book.data?.areas ?? []).map((area) => [area.name, area.label]),
  );
  const areas = (book.data?.team?.areas ?? []).flatMap((name) => {
    const label = labels.get(name);
    return label === undefined ? [] : [{ name, label }];
  });
  const guide = (page: { path: string; title: string }) => (
    <li key={`page:${page.path}`}>
      <KindLink
        kind="page"
        values={{ path: page.path }}
        className={NAV_ROW}
        render={(content) => (
          <Link
            to="/pages/$"
            params={{ _splat: page.path }}
            activeOptions={{ exact: true }}
            activeProps={{}}
            title={page.title}
            className={NAV_ROW}
            aria-current={pageAddress(page.path) === path ? "page" : undefined}
          >
            {content}
          </Link>
        )}
      >
        <span className="min-w-0 flex-1 truncate">{page.title}</span>
      </KindLink>
    </li>
  );
  return (
    <ul
      aria-label={`${BOOK_TITLE} pages`}
      className="mt-px mb-1 ml-2.5 flex basis-full flex-col gap-px border-l border-border pl-1"
    >
      {start !== undefined && guide(start)}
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
      {rest.map(guide)}
    </ul>
  );
}
