import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import { ownFontsQuery, withOwnFonts } from "./fonts";
import { noAppCalls } from "./calls";
import { mountReport } from "./host";
import { loadReportDatasets, definitionQuery, reportQuery } from "./data";
import { previewParameters } from "./preview-parameters";
import "./preview.css";

const client = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});
const parameters = previewParameters(location.search);
document.documentElement.setAttribute("data-theme", parameters.theme);
document.documentElement.classList.toggle("dark", parameters.theme === "dark");

function Preview() {
  const frame = useRef<HTMLIFrameElement>(null);
  const content = useQuery({
    queryKey: ["preview", parameters.path],
    queryFn: async () => {
      const [report, definition] = await Promise.all([
        client.query(reportQuery(parameters.path)),
        client.query(definitionQuery(parameters.path)),
      ]);
      return {
        report,
        definition,
        html: withOwnFonts(
          definition.html,
          await client.query(ownFontsQuery(definition.html)),
        ),
        datasets: await loadReportDatasets(report.datasets),
      };
    },
  });
  useEffect(() => {
    if (!content.data) return;
    const iframe = frame.current;
    if (!iframe) throw new Error("Preview frame missing");
    let mounted: ReturnType<typeof mountReport> | undefined;
    const mount = () => {
      const body = iframe.contentDocument?.body;
      if (!body) throw new Error("Preview frame unavailable");
      mounted = mountReport(
        body,
        content.data.html,
        content.data.datasets,
        parameters.theme,
        content.data.report.label,
        true,
        content.data.definition.brand,
        undefined,
        // A preview is a picture: a script's saves and links are refused.
        noAppCalls(),
      );
    };
    iframe.addEventListener("load", mount);
    iframe.src = "/report-preview-frame";
    return () => {
      iframe.removeEventListener("load", mount);
      mounted?.unmount();
    };
  }, [content.data]);
  if (content.error) return <p role="alert">Report preview could not load.</p>;
  return <iframe ref={frame} title="Report preview" className="preview-host" />;
}

const root = document.getElementById("root");
if (!root) throw new Error("Preview root missing");
createRoot(root).render(
  <QueryClientProvider client={client}>
    <Preview />
  </QueryClientProvider>,
);
