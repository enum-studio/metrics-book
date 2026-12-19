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

/** What the address of a drawn page says. */
export type DrawnPage = {
  path: string;
  theme: string;
  export: string;
  filters: FilterSearch;
};

/** The address as `page_address` in `report_previews.py` writes it. */
export const renderAddress = (drawn: DrawnPage) =>
  `/page-preview?${Object.entries({
    ...drawn,
    filters: JSON.stringify(drawn.filters),
  })
    .map(([name, value]) => `${name}=${encoded(value)}`)
    .join("&")}`;

/** The way out, in the words of the table's button and of the filter's key. */
const shorter = (filters: FilterSearch) => {
  const keys = Object.entries(filters)
    .filter(([key, value]) => opensRows({ [key]: value }))
    .map(([key]) => key);
  if (keys.some((key) => key.endsWith(".open")))
    return 'Open every row of the table with "Open all" (its `openall` key as 1), open fewer rows, choose fewer filter values, or export Markdown.';
  return keys.length > 0
    ? 'Close the rows of a table with "Close all" (leave its keys out), choose fewer filter values, or export Markdown.'
    : "Choose fewer filter values, or export Markdown.";
};

/**
 * Refuses a PDF or PowerPoint whose filters and open rows do not fit the
 * address its page is drawn at (`report_previews.py`), before it is queued: the
 * api would refuse that address, and the export would fail without a reason.
 */
export function refuseLongAddress(drawn: DrawnPage) {
  const { length } = renderAddress(drawn);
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
      suggestion: shorter(drawn.filters),
    },
  );
}
