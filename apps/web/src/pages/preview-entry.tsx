import { QueryClient } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { startTheme, chooseTheme } from "../shell/theme";
import { previewParameters } from "../reports/preview-parameters";
import { MAP_PLACE } from "./blocks/map/place";
import { KitSpecimenPage } from "./kit-specimen";
import { PagePreview } from "./preview-page";
import { previewRoot } from "./preview-root";
import "../styles.css";

const client = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});
startTheme();
const root = document.getElementById("root");
if (root === null) throw new Error("Page preview root missing");
// /kit-preview is the kit specimen (design kit, K7): its one parameter is the
// theme, and it reads no page.
if (location.pathname === "/kit-preview") {
  const theme = new URLSearchParams(location.search).get("theme");
  if (theme !== "light" && theme !== "dark")
    throw new Error("Choose a light or dark theme.");
  chooseTheme(theme);
  createRoot(root).render(previewRoot(client, KitSpecimenPage).element);
} else {
  const parameters = previewParameters(location.search, "page");
  chooseTheme(parameters.theme);
  const place = parameters.filters?.[MAP_PLACE];
  createRoot(root).render(
    previewRoot(
      client,
      () => <PagePreview client={client} parameters={parameters} />,
      typeof place === "string" ? place : undefined,
    ).element,
  );
}
