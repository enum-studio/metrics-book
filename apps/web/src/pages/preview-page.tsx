import { useQuery, type QueryClient } from "@tanstack/react-query";
import { useContext, useEffect, useMemo } from "react";
import { brandQuery } from "../shell/brand";
import { showProjectStyles } from "../shell/project-styles";
import { chooseTheme } from "../shell/theme";
import { treeQuery } from "../api/catalog";
import { catalogHref, labelOf, lookup } from "../catalog/terms/data";
import {
  type previewParameters,
  previewReferenceDate,
} from "../reports/preview-parameters";
import { MarkdownContent } from "../catalog/markdown/markdown-content";
import { pageBlocks } from "./blocks/registry";
import { type BlockProps } from "./blocks/types";
import { PageContent } from "./content";
import { classNames } from "./layout/classes";
import { pageQuery } from "./data";
import { pageFilters, blockChoices, WEEK_DAYS } from "./filters";
import { PageReadContext, pageReadQuery } from "./page-read";
import { PreviewFrame, PreviewProse, PreviewIdentity } from "./preview-context";
import { watchPageSettled } from "./settled";
import { BlockChoicesContext } from "./block-choices";

function Prose({ inputs }: BlockProps) {
  const names = useContext(PreviewProse);
  const text = typeof inputs.text === "string" ? inputs.text : "";
  return (
    <div className="max-w-(--measure)">
      <MarkdownContent
        text={text}
        lookup={(key) => {
          const to =
            names === undefined ? undefined : catalogHref(lookup(names)(key));
          return to === undefined ? undefined : { to };
        }}
        label={names === undefined ? undefined : labelOf(names)}
      />
    </div>
  );
}
const blocks = pageBlocks(Prose);

/** The page as the renderer draws it: one page, its one read, no app shell. */
export function PagePreview({
  client,
  parameters,
}: {
  client: QueryClient;
  parameters: ReturnType<typeof previewParameters>;
}) {
  const content = useQuery({
    queryKey: ["preview", parameters.path],
    queryFn: async () => {
      const [page, brand, names] = await Promise.all([
        client.query(pageQuery(parameters.path, "renderer")),
        client.query(brandQuery),
        client.query(treeQuery),
      ]);
      // An export draws in the project's own look, as the screen does.
      await showProjectStyles(brand.styles);
      previewReferenceDate(parameters.exportFormat, page.reference_date);
      chooseTheme(parameters.theme);
      return { page, brand, names };
    },
  });
  useEffect(() => watchPageSettled(client), [client]);
  // The page's one read, as the live page holds it, with the address's
  // filters; an entity page's path already names its entity. It starts once
  // the page has answered, and the page counts as settled only once the
  // read's last line has arrived.
  const readOptions = pageReadQuery(
    parameters.path,
    parameters.filters ?? {},
    null,
    null,
    "renderer",
  );
  useQuery({
    ...readOptions,
    notifyOnChangeProps: [],
    enabled: content.data !== undefined,
  });
  const choices = useMemo(
    () => ({
      chosen: blockChoices(parameters.filters ?? {}),
      openRows: parameters.filters ?? {},
      pictured:
        parameters.block === undefined ? undefined : (parameters.filters ?? {}),
    }),
    [parameters.filters, parameters.block],
  );
  const only = useMemo(
    () =>
      parameters.block === undefined ? undefined : new Set([parameters.block]),
    [parameters.block],
  );
  if (content.data === undefined)
    return (
      <p>
        {content.error === null
          ? "Loading the page"
          : "Page preview could not load."}
      </p>
    );
  const { page, brand, names } = content.data;
  const filters = pageFilters(
    page.filter_definitions ?? [],
    parameters.filters ?? {},
    {
      ...page.days,
      weekStarts: WEEK_DAYS.find((day) => day === brand.weekStarts) ?? "monday",
      locale: brand.locale,
      shown: page.filters,
    },
  );
  const file =
    parameters.exportFormat === "pdf" || parameters.exportFormat === "pptx";
  return (
    <PreviewFrame.Provider value="/report-preview-frame">
      <PreviewIdentity.Provider
        value={
          parameters.exportFormat === undefined ? "service_account" : "person"
        }
      >
        <PreviewProse.Provider value={names}>
          <main
            data-mb-page=""
            // Nothing on paper or a slide can be pressed (print.css).
            data-picture={file ? "" : undefined}
            className={`preview-sheet min-h-screen bg-surface text-ink ${
              // A block's picture has its margin in its own frame (print.css).
              parameters.block === undefined ? "p-6" : ""
            } ${classNames(page.class) ?? ""}`}
          >
            <PageReadContext.Provider value={readOptions}>
              <BlockChoicesContext.Provider value={choices}>
                <PageContent
                  blocks={blocks}
                  exportFormat={parameters.exportFormat}
                  // A picture draws its one block alone.
                  only={only}
                  pictureWidth={parameters.width}
                  page={page}
                  filters={filters}
                  theme={parameters.theme}
                />
              </BlockChoicesContext.Provider>
            </PageReadContext.Provider>
          </main>
        </PreviewProse.Provider>
      </PreviewIdentity.Provider>
    </PreviewFrame.Provider>
  );
}
