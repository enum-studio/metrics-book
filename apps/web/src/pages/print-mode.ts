import { dateTimeFormat } from "@metrics-book/charts";
import { createContext, use } from "react";
import { isStatement } from "./empty-sections";
import type { ExportFormat } from "./export-formats";
import type { Page } from "./data";

/** What a page drawn as a printed document knows; null everywhere else. */
export type PrintState = {
  /** A filter is set, so an empty section stays and says it is empty. */
  narrowed: boolean;
};
export const PrintMode = createContext<PrintState | null>(null);
export const usePrintMode = () => use(PrintMode);

/** Paper layout for every PDF, independent of statement-specific row selection. */
export const PdfLayout = createContext(false);
export const usePdfLayout = () => use(PdfLayout);

/**
 * Whether the page is drawn as a printed document: an entity page with a
 * statement block, exported as a PDF. It is display only. Nothing in it reaches
 * the api: the export asks the same page and the same data as before.
 */
export function printsAsDocument(page: Page, format?: ExportFormat): boolean {
  return format === "pdf" && isStatement(page, format);
}

/** A number that is zero, however the warehouse wrote it: 0, "0", "0.00". */
export const isZero = (value: unknown) =>
  (typeof value === "number" || typeof value === "string") &&
  String(value).trim() !== "" &&
  Number(value) === 0;

/** A value a printed table leaves out: no value at all, never a zero. */
export const isEmptyValue = (value: unknown) =>
  value === null || value === undefined || value === "";

/** The day a statement was issued, written in the project's locale, and the zone it is in. */
export function issuedOn(now: Date, locale: string) {
  return {
    date: new Intl.DateTimeFormat(locale, {
      day: "numeric",
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    }).format(now),
    zone: "UTC",
  };
}

/**
 * A period in the project's locale, written as a reader says it: "1 – 30
 * November 2026", "1 October – 30 November 2026". Days are read as UTC dates, as
 * the page's filters write them; a single day is one date.
 */
export function periodText(
  start: string,
  end: string,
  locale: string,
  month: "long" | "short" = "long",
) {
  const format = dateTimeFormat(locale, {
    day: "numeric",
    month,
    year: "numeric",
    timeZone: "UTC",
  });
  const from = new Date(`${start}T00:00:00Z`);
  const to = new Date(`${end}T00:00:00Z`);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()))
    return `${start} to ${end}`;
  return start === end ? format.format(from) : format.formatRange(from, to);
}

/** A CSS string for a footer's text: quotes, backslashes and line ends escaped. */
export const cssString = (text: string) =>
  `"${text
    .replace(/[\\"]/g, "\\$&")
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ")}"`;
