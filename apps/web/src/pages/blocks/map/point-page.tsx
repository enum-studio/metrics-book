import { useQuery } from "@tanstack/react-query";
import { Link, useLocation } from "@tanstack/react-router";
import { ArrowUpRight } from "lucide-react";
import { useMemo } from "react";
import { Loading } from "../../../shell/states";
import { readable } from "../../../shell/text";
import { useShownTheme } from "../../../shell/theme";
import { otherPageSearch, pagesSearch } from "../../../url-state";
import { PinnedBlock } from "../../content";
import { pageQuery } from "../../data";
import { openFilters } from "../../filters";
import { PageReadContext, pageReadQuery } from "../../page-read";
import { usePageFilters } from "../../use-filters";
import { usePageViewer } from "../../viewer";
import { BLOCKS } from "..";
import { BlockFailure } from "../state";

/**
 * The page a point opens, drawn in the map's panel: the same blocks, the same
 * one read and the page's own filters, in one column, with a way to the page
 * itself. Who may read it is the api's to say, as when it is opened.
 */
export default function PointPage({ path }: { path: string }) {
  const page = useQuery(pageQuery(path));
  const theme = useShownTheme();
  const viewer = usePageViewer(true);
  const address = useLocation({ select: (location) => location.search });
  const shown = page.data?.filters;
  const search = useMemo(() => {
    const all = pagesSearch({ ...address });
    return Object.fromEntries(
      Object.entries(all).filter(([name]) => shown?.includes(name)),
    );
  }, [address, shown]);
  const filters = usePageFilters(search, shown);
  // The page waits for a choice here as on its own screen, where it is made.
  const [open] = openFilters(page.data?.filter_definitions ?? [], search);
  const read = pageReadQuery(path, search, null, viewer ?? null);
  useQuery({
    ...read,
    notifyOnChangeProps: [],
    ...(!(
      page.data !== undefined &&
      filters !== undefined &&
      viewer !== undefined &&
      open === undefined
    ) && { enabled: false }),
  });
  return (
    <div className="city-page">
      <Link
        className="mb-button city-page-link"
        to="/pages/$"
        params={{ _splat: path }}
        search={(previous) => otherPageSearch(previous)}
      >
        Open the full page
        <ArrowUpRight size={15} aria-hidden="true" />
      </Link>
      {page.error !== null ? (
        <BlockFailure error={page.error} />
      ) : page.data === undefined || filters === undefined ? (
        <Loading what="the page" />
      ) : open !== undefined ? (
        <p className="text-ink-secondary">
          This page {open.needed === undefined ? "shows one" : "needs a"}{" "}
          {readable(open.name).toLowerCase()}
          {open.needed === undefined && " at a time"}. Open the full page to
          choose.
        </p>
      ) : (
        <PageReadContext.Provider value={read}>
          {page.data.sections.map((section, at) => (
            <section key={at}>
              {section.title !== undefined && <h4>{section.title}</h4>}
              {section.blocks.map((_, index) => (
                <PinnedBlock
                  key={index}
                  page={page.data}
                  place={`${String(at)}.${String(index)}`}
                  filters={filters}
                  theme={theme}
                  blocks={BLOCKS}
                />
              ))}
            </section>
          ))}
        </PageReadContext.Provider>
      )}
    </div>
  );
}
