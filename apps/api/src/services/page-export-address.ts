import type { FilterSearch } from "@metrics-book/charts/page-filters";
import { MAX_URL_LENGTH } from "../http/url-limit.js";
import { listedRows, opensRows } from "./block-choices.js";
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
  /** A picture's one block and the width it is drawn at, last in the address. */
  block?: string;
  width?: number;
};

/** The address as `page_address` in `report_previews.py` writes it. */
export const renderAddress = (drawn: DrawnPage) =>
  `/page-preview?${Object.entries({
    ...drawn,
    filters: JSON.stringify(drawn.filters),
  })
    .map(([name, value]) => `${name}=${encoded(String(value))}`)
    .join("&")}`;

/** The ways out, in the words of the table's button and of the filter's key. */
const shorter = (filters: FilterSearch, picture: boolean) => {
  const { opened, listed } = listedRows(filters);
  const ways = [
    ...(opened
      ? [
          'open every row of a table with "Open all" (its `openall` key as 1)',
          "open fewer rows",
        ]
      : []),
    ...(listed
      ? ['close a table\'s rows with "Close all" (leave its keys out)']
      : []),
    "choose fewer filter values",
  ].join(", ");
  return `${ways.charAt(0).toUpperCase()}${ways.slice(1)}, or ${picture ? "download the CSV" : "export Markdown"}.`;
};

/**
 * Refuses a PDF, PowerPoint or picture whose filters and open rows do not fit the
 * address its page is drawn at (`report_previews.py`), before it is queued: the
 * api would refuse that address, and the export would fail without a reason.
 */
export function refuseLongAddress(drawn: DrawnPage) {
  const { length } = renderAddress(drawn);
  if (length <= RENDER_ADDRESS) return;
  const open = opensRows(drawn.filters);
  const picture = drawn.export === "png";
  throw new ServiceError(
    400,
    "pages.filters_too_long",
    `The filters${open ? " and open rows" : ""} are too long for ${picture ? "a picture" : "a PDF or PowerPoint"}.`,
    undefined,
    {
      field: "filters",
      value: length,
      rule: `The address a file is drawn at, filters included, is at most ${String(RENDER_ADDRESS)} characters.`,
      suggestion: shorter(drawn.filters, picture),
    },
  );
}
