import { QueryClient } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { startTheme, chooseTheme } from "../shell/theme";
import { previewParameters } from "../reports/preview-parameters";
import { PagePreview } from "./preview-page";
import { previewRoot } from "./preview-root";
import "../styles.css";

const parameters = previewParameters(location.search, "page");
const client = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});
startTheme();
chooseTheme(parameters.theme);
const root = document.getElementById("root");
if (root === null) throw new Error("Page preview root missing");
createRoot(root).render(
  previewRoot(client, () => (
    <PagePreview client={client} parameters={parameters} />
  )).element,
);
