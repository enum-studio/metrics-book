import type { FilterSearch } from "@metrics-book/charts/page-filters";
import { MAX_URL_LENGTH } from "../http/url-limit.js";
import { opensRows } from "./block-choices.js";
import { ServiceError } from "./service-error.js";

/** What is kept of the address for the api's origin as the renderer names it. */
const ORIGIN = 128;
/** The longest path and query a render may open. */
export const RENDER_ADDRESS = MAX_URL_LENGTH - ORIGIN;

/** A value as Python's `urlencode` writes it, which builds the address. */
const encoded = (value: string) =>
  encodeURIComponent(value)
    .replaceAll("%20", "+")
    .replaceAll(
      /[!'()*]/gu,
      (each) => `%${each.charCodeAt(0).toString(16).toUpperCase()}`,
    );

/**
 * Refuses a PDF or PowerPoint whose filters and open rows do not fit the
 * address its page is drawn at (`report_previews.py`), before it is queued: the
 * api would refuse that address, and the export would fail without a reason.
 */
export function refuseLongAddress(drawn: {
  path: string;
  theme: string;
  export: string;
  filters: FilterSearch;
}) {
  const query = Object.entries({
    ...drawn,
    filters: JSON.stringify(drawn.filters),
  })
    .map(([name, value]) => `${name}=${encoded(value)}`)
    .join("&");
  const length = `/page-preview?${query}`.length;
  if (length <= RENDER_ADDRESS) return;
  const open = opensRows(drawn.filters);
  throw new ServiceError(
    400,
    "pages.filters_too_long",
    `The filters${open ? " and open rows" : ""} are too long for a PDF or PowerPoint.`,
    undefined,
    {
      field: "filters",
      value: length,
      rule: `The address a file is drawn at, filters included, is at most ${String(RENDER_ADDRESS)} characters.`,
      suggestion: open
        ? "Open every row of the table with its `openall` key as 1, open fewer rows, or export Markdown."
        : "Choose fewer filter values, or export Markdown.",
    },
  );
}
