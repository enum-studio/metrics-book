import { inputsOf } from "./blocks/types";
import type { Page } from "./data";

export type ExportFormat = Page["exports"][number];
const FORMATS: readonly ExportFormat[] = ["present", "markdown", "pdf", "pptx"];
export const exportFormat = (value: unknown) =>
  FORMATS.find((format) => format === value);

/** Filter before mounting: excluded blocks must not request their data. */
export function exportSections(
  page: Page,
  format?: ExportFormat,
): Page["sections"] {
  if (format === undefined) return page.sections;
  if (!page.exports.includes(format)) return [];
  return page.sections.flatMap((section) => {
    const blocks = section.blocks.filter((block) =>
      Object.values(block).every((value) => {
        const formats = inputsOf(value).exports;
        return formats === undefined
          ? page.exports.includes(format)
          : Array.isArray(formats) && formats.includes(format);
      }),
    );
    return blocks.length ? [{ ...section, blocks }] : [];
  });
}
