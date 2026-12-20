import { inputsOf } from "./blocks/types";
import type { Page } from "./data";

export type ExportFormat = Page["exports"][number];
const FORMATS: readonly ExportFormat[] = [
  "present",
  "markdown",
  "pdf",
  "pptx",
  "png",
];
export const exportFormat = (value: unknown) =>
  FORMATS.find((format) => format === value);

/** Whether a block belongs in this format of the page; every block does with no format. */
function inFormat(
  page: Page,
  block: Page["sections"][number]["blocks"][number],
  format?: ExportFormat,
) {
  if (format === undefined) return true;
  return Object.values(block).every((value) => {
    const formats = inputsOf(value).exports;
    return formats === undefined
      ? page.exports.includes(format)
      : Array.isArray(formats) && formats.includes(format);
  });
}

/** Filter before mounting: excluded blocks must not request their data. */
export function exportSections(
  page: Page,
  format?: ExportFormat,
): Page["sections"] {
  if (format === undefined) return page.sections;
  return placedSections(page, format).map((section) => ({
    ...(section.title === undefined ? {} : { title: section.title }),
    blocks: section.blocks.map(({ block }) => block),
  }));
}

/** A section with each block's place in the page's file, which names it in the page read. */
export type PlacedSection = {
  title?: string;
  hint?: string;
  index: number;
  blocks: {
    block: Page["sections"][number]["blocks"][number];
    index: number;
  }[];
};

/**
 * The page's sections in this format, each block keeping its place in the
 * page's file however many blocks before it the format leaves out. With a
 * format, a section left with no blocks is left out.
 */
export function placedSections(
  page: Page,
  format?: ExportFormat,
): PlacedSection[] {
  if (format !== undefined && !page.exports.includes(format)) return [];
  return page.sections.flatMap((section, index) => {
    const blocks = section.blocks.flatMap((block, at) =>
      inFormat(page, block, format) ? [{ block, index: at }] : [],
    );
    return format !== undefined && blocks.length === 0
      ? []
      : [
          {
            ...(section.title === undefined ? {} : { title: section.title }),
            ...(section.hint === undefined ? {} : { hint: section.hint }),
            index,
            blocks,
          },
        ];
  });
}
