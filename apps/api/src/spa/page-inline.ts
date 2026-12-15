import {
  openFilters,
  type ShellFilter,
} from "@metrics-book/charts/page-filters";
import { noEntity, pageReadRequest } from "@metrics-book/charts/page-queries";

/**
 * A page's HTML, for a person signed in with a session, carries the page's
 * definition, so the app draws without asking for it, and the body of the
 * page's read, so the boot script can start the read before the app arrives
 * (apps/web/src/boot.ts). The definition is the answer of the API's own
 * `GET /api/v1/pages/<path>`, asked in process with the browser's own
 * request: the same credential check, Cerbos decision and audit row as the
 * app's request, which the app then does not send. The read stays the
 * browser's own request.
 */

/** The id of the data block that holds it; the web app reads the same id. */
export const PAGE_INLINE_ID = "mb-page";

/** The page a screen path names, or null where it names none an API path can. */
export function pagePathOf(screenPath: string): string | null {
  const prefix = "/pages/";
  if (!screenPath.startsWith(prefix)) return null;
  let path: string;
  try {
    path = decodeURIComponent(screenPath.slice(prefix.length));
  } catch {
    return null;
  }
  // A dot segment would resolve the URL outside the page's own route.
  if (path === "" || path === "." || path === "..") return null;
  return path;
}

/** The API path of a page's definition, as the app's client names it. */
export const definitionPath = (path: string) =>
  `/api/v1/pages/${encodeURIComponent(path)}`;

/**
 * The read the app sends for a page opened at an address without a query,
 * for a person: what `pageReadQuery` builds from the same definition. With a
 * query, the address's filters decide the body, so none is offered.
 */
export function personReadBody(answer: unknown): string | undefined {
  if (typeof answer !== "object" || answer === null) return undefined;
  const parameter = "parameter" in answer ? answer.parameter : null;
  const { name, value = null } =
    typeof parameter === "object" && parameter !== null
      ? (parameter as { name?: unknown; value?: unknown })
      : {};
  if (value !== null && typeof value !== "string") return undefined;
  // With no entity chosen the app offers the entities and reads no page.
  if (value !== null && noEntity({ name: String(name), value }))
    return undefined;
  // With a needed filter unset the app offers its values and reads no page.
  const filters =
    "filter_definitions" in answer && Array.isArray(answer.filter_definitions)
      ? (answer.filter_definitions as ShellFilter[])
      : [];
  if (openFilters(filters, {}).length > 0) return undefined;
  return pageReadRequest({
    // The id is not in the body: any person's body is the same text.
    viewer: "person:",
    interactive: true,
    filters: {},
    parameter: value,
  });
}

export type PageInline = {
  path: string;
  status: number;
  answer: unknown;
  read?: string;
  /** Whom the definition was read for (`x-answered-for`). */
  reader?: string;
};

/**
 * The data block, which no browser runs. Every `<` is escaped, so no text in
 * a definition can close it or open a comment, and so are the two line
 * separators a script would not accept.
 */
export function inlineBlock(inline: PageInline): string {
  const json = JSON.stringify(inline)
    .replaceAll("<", "\\u003c")
    .replaceAll(" ", "\\u2028")
    .replaceAll(" ", "\\u2029");
  return `<script type="application/json" id="${PAGE_INLINE_ID}">${json}</script>`;
}
