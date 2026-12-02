import { QueryClient, useQuery } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { useContext, useEffect } from "react";
import { brandQuery } from "../shell/brand";
import { chooseTheme, startTheme } from "../shell/theme";
import { treeQuery } from "../api/catalog";
import { catalogHref, labelOf, lookup } from "../catalog/terms/data";
import {
  previewParameters,
  previewReferenceDate,
} from "../reports/preview-parameters";
import { MarkdownContent } from "../catalog/markdown/markdown-content";
import { pageBlocks } from "./blocks/registry";
import { type BlockProps } from "./blocks/types";
import { PageContent } from "./content";
import { pageQuery } from "./data";
import { pageFilters, WEEK_DAYS } from "./filters";
import { PreviewFrame, PreviewProse, PreviewIdentity } from "./preview-context";
import { previewRoot } from "./preview-root";
import { watchPageSettled } from "./settled";
import "../styles.css";

const parameters = previewParameters(location.search, "page");
const client = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});
startTheme();
chooseTheme(parameters.theme);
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
function Preview() {
  const content = useQuery({
    queryKey: ["preview", parameters.path],
    queryFn: async () => {
      const [page, brand, names] = await Promise.all([
        client.query(pageQuery(parameters.path, "renderer")),
        client.query(brandQuery),
        client.query(treeQuery),
      ]);
      const today = previewReferenceDate(
        parameters.exportFormat,
        page.reference_date,
      );
      chooseTheme(parameters.theme);
      return { page, brand, names, today };
    },
  });
  useEffect(() => watchPageSettled(client), []);
  if (content.data === undefined)
    return (
      <p>
        {content.error === null
          ? "Loading the page"
          : "Page preview could not load."}
      </p>
    );
  const { page, brand, names, today } = content.data;
  const filters = pageFilters(
    page.filter_definitions ?? [],
    parameters.filters ?? {},
    {
      today,
      weekStarts: WEEK_DAYS.find((day) => day === brand.weekStarts) ?? "monday",
      shown: page.filters,
    },
  );
  return (
    <PreviewFrame.Provider value="/report-preview-frame">
      <PreviewIdentity.Provider
        value={
          parameters.exportFormat === undefined ? "service_account" : "person"
        }
      >
        <PreviewProse.Provider value={names}>
          <main className="min-h-screen bg-surface p-6 text-ink">
            <PageContent
              blocks={blocks}
              exportFormat={parameters.exportFormat}
              page={page}
              filters={filters}
              theme={parameters.theme}
            />
          </main>
        </PreviewProse.Provider>
      </PreviewIdentity.Provider>
    </PreviewFrame.Provider>
  );
}
const root = document.getElementById("root");
if (root === null) throw new Error("Page preview root missing");
createRoot(root).render(previewRoot(client, Preview).element);
