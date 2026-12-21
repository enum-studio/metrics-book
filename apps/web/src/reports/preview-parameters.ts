/** The widths a block's picture may be drawn at, as the api takes them: a phone's block to a wide screen's. */
export const PICTURE_WIDTHS = { least: 160, most: 2000 };

export function previewParameters(
  search: string,
  kind: "report" | "page" = "report",
): {
  path: string;
  theme: "light" | "dark";
  filters?: Record<string, string | string[]>;
  exportFormat?: "pdf" | "pptx" | "png";
  /** A picture's one block, by its place on the page: `<section>.<block>`. */
  block?: string;
  /** How wide that block is drawn, in pixels. */
  width?: number;
} {
  const parameters = new URLSearchParams(search);
  const path = parameters.get("path");
  const theme = parameters.get("theme");
  const keys = [...parameters.keys()];
  const allowed =
    kind === "page"
      ? ["path", "theme", "filters", "export", "block", "width"]
      : ["path", "theme"];
  const format = parameters.get("export");
  const block = parameters.get("block");
  const width = parameters.get("width");
  if (
    new Set(keys).size !== keys.length ||
    keys.some((key) => !allowed.includes(key)) ||
    !path ||
    (kind === "report" && !path.endsWith(".html")) ||
    /[\\\x00-\x1f\x7f-\x9f]/u.test(path) ||
    path.split("/").some((part) => ["", ".", ".."].includes(part)) ||
    path.includes("..") ||
    (theme !== "light" && theme !== "dark") ||
    (format !== null &&
      format !== "pdf" &&
      format !== "pptx" &&
      format !== "png") ||
    // A picture names its one block and its width, and only a picture does.
    (format === "png") !== (block !== null) ||
    (block !== null) !== (width !== null) ||
    (width !== null &&
      (!/^[1-9][0-9]{2,3}$/u.test(width) ||
        Number(width) < PICTURE_WIDTHS.least ||
        Number(width) > PICTURE_WIDTHS.most)) ||
    (block !== null &&
      !/^(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})$/u.test(block))
  )
    throw new Error("Choose a report path and light or dark theme.");
  const raw = parameters.get("filters");
  let filters: Record<string, string | string[]> | undefined;
  if (raw !== null) {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null || Array.isArray(value))
      throw new Error("Page filters must be an object.");
    filters = {};
    for (const [key, entry] of Object.entries(value)) {
      if (
        typeof entry !== "string" &&
        !(
          Array.isArray(entry) &&
          entry.every((item: unknown) => typeof item === "string")
        )
      )
        throw new Error("Page filters must contain text or lists of text.");
      Object.defineProperty(filters, key, { value: entry, enumerable: true });
    }
  }
  return {
    path,
    theme,
    ...(filters === undefined ? {} : { filters }),
    ...(format === null ? {} : { exportFormat: format }),
    ...(block === null ? {} : { block, width: Number(width) }),
  };
}

export function previewReferenceDate(
  format: "pdf" | "pptx" | "png" | undefined,
  referenceDate: string | undefined,
) {
  if (!format) return new Date().toISOString().slice(0, 10);
  if (!referenceDate) throw new Error("Export reference date missing");
  return referenceDate;
}
