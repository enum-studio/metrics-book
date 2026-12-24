import { isMapTilePath } from "../access/map-tile-path.js";
import { FONT_NAME } from "../brand/paths.js";

export function parseOwnerReadPath(path: string): string | undefined {
  return /^\/api\/v1\/metrics\/([a-z][a-z0-9_]*\.[a-z][a-z0-9_]*)\/owners$/u.exec(
    path,
  )?.[1];
}

/** The page-preview browser allowlist, narrowed to one export at the API too. */
export function exportReadPath(
  method: string,
  path: string,
  page: string,
  datasets: readonly string[],
  ownerMetrics: readonly string[] = [],
  explained: readonly string[] = [],
) {
  if (
    path.includes("..") ||
    path.includes("\\") ||
    /[\x00-\x1f\x7f]/u.test(path)
  )
    return false;
  // A block's own query, and the export's own page read: its page matched
  // literally, as the page's GET is (docs/specs/2026-12-02-page-query-planner.md, D5).
  if (method === "POST")
    return path === "/api/v1/query" || path === `/api/v1/pages/${page}/read`;
  if (method !== "GET") return false;
  if (path === `/api/v1/pages/${page}`) return true;
  // A printed map draws the same public tiles for every page.
  if (path === "/api/v1/map-tiles" || isMapTilePath(path)) return true;
  // `path` arrives percent-decoded once (page-export-render.ts), so the
  // browser's `metric%3A` id reaches here as `metric:`; a double-encoded
  // `%253A` stays `%3A` and matches nothing.
  const metricId =
    /^\/api\/v1\/metrics\/metric:([a-z][a-z0-9_]*)\.[a-z][a-z0-9_]*$/u.exec(
      path,
    )?.[1];
  if (metricId !== undefined) return datasets.includes(metricId);
  const dataset =
    /^\/api\/v1\/(?:datasets|metrics)\/([a-z][a-z0-9_]*)(?:\.[a-z][a-z0-9_]*)?$/u.exec(
      path,
    )?.[1];
  if (dataset !== undefined) return datasets.includes(dataset);
  // A guide's bridge or drivers: only of a metric one of the export's own
  // blocks explains, never of any other metric of its datasets.
  const explain =
    /^\/api\/v1\/metrics\/([a-z][a-z0-9_]*)\/([a-z][a-z0-9_]*)\/(bridge|drivers)$/u.exec(
      path,
    );
  if (explain !== null) {
    const [, dataset = "", metric = "", kind = ""] = explain;
    return (
      datasets.includes(dataset) &&
      explained.includes(`${dataset}.${metric}/${kind}`)
    );
  }
  const ownerMetric = parseOwnerReadPath(path);
  if (ownerMetric !== undefined) {
    const dataset = ownerMetric.split(".", 1)[0];
    return (
      dataset !== undefined &&
      datasets.includes(dataset) &&
      ownerMetrics.includes(ownerMetric)
    );
  }
  return (
    [
      "/page-preview",
      "/report-preview-frame",
      "/brand/palette.css",
      "/brand/brand.json",
      "/brand/look.css",
      // The project's own classes on the page being drawn.
      "/brand/project.css",
      // A printed statement's masthead draws the project's own logo.
      "/brand/logo.svg",
      "/brand/logo.png",
      "/brand/logo-dark.svg",
      "/brand/logo-dark.png",
      "/api/v1/catalog/tree",
      "/api/v1/alerts",
    ].includes(path) ||
    /^\/page-preview\/assets\/[A-Za-z0-9_-]+\.(?:js|css|woff2)$/u.test(path) ||
    (path.startsWith("/brand/fonts/") &&
      FONT_NAME.test(path.slice("/brand/fonts/".length))) ||
    /^\/api\/v1\/query-results\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(
      path,
    ) ||
    /^\/api\/v1\/records\/[a-z][a-z0-9_]*(?:\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\/history)?$/u.test(
      path,
    )
  );
}
