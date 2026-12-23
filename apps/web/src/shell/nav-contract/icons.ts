import type { SavedItem } from "../../saved/queries";
import type { ResourceSection } from "../section";
import type { ShellPage } from "../../pages/data";
import { shellIcons } from "../../pages/shell-icons";

/*
 * The names of the icons the sidebar draws. The object is JSON, so it carries
 * a name, which the host turns into a drawing (`nav-icons.ts`);
 * `nav-object.test.ts` holds each name to its drawing.
 */

/** The guess from a page's route, as `pageIcon` in pages/rail.tsx makes it. */
export const ROUTE_ICONS: Readonly<Record<string, string>> = {
  overview: "layout-dashboard",
  profit: "circle-dollar-sign",
  acquisition: "user-round-plus",
  retention: "repeat-2",
  funnel: "funnel",
  orders: "shopping-bag",
  performance: "activity",
  inventory: "boxes",
  merchandising: "chart-column-increasing",
  products: "package",
  guides: "book-open-text",
  reports: "chart-no-axes-combined",
};

export function pageIconName({ path, kind, icon }: ShellPage): string {
  if (kind === "guide") return "book-open-text";
  if (icon !== null && shellIcons.has(icon)) return icon;
  const parts = path.split("/");
  const route = (part: string) =>
    Object.hasOwn(ROUTE_ICONS, part) ? ROUTE_ICONS[part] : undefined;
  return (
    route(parts.at(-1) ?? "") ?? route(parts[0] ?? "") ?? "layout-dashboard"
  );
}

export const RESOURCE_ICONS = {
  "/catalog": "book-open",
  "/catalog/metrics": "sigma",
  "/catalog/datasets": "layers",
  "/catalog/models": "file-code-corner",
  "/catalog/data-sources": "database",
  "/catalog/reverse-etl": "send",
  "/catalog/terms": "book-bookmark",
  "/catalog/policy-tags": "tags",
} satisfies Record<ResourceSection["to"], string>;

export const SAVED_ICONS = {
  metric: "chart-column",
  dataset: "database",
  model: "table-2",
  page: "layout-dashboard",
  report: "file-text",
  term: "book-open",
  source: "database",
  block: "square-dashed",
} satisfies Record<SavedItem["kind"], string>;
