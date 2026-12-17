import { dateTimeFormat } from "@metrics-book/charts";
import {
  createContext,
  use,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import { placedSections, type ExportFormat } from "./export-formats";
import type { Page } from "./data";

/**
 * What a page drawn as a printed document knows: which of its blocks read no
 * value, so its section can leave them out. Null everywhere else.
 */
export type PrintState = {
  /** Blocks that read nothing, by their place: `<section>.<block>`. */
  empty: ReadonlySet<string>;
  report: (place: string, empty: boolean) => void;
};
export const PrintMode = createContext<PrintState | null>(null);
export const usePrintMode = () => use(PrintMode);

/** Paper layout for every PDF, independent of statement-specific row selection. */
export const PdfLayout = createContext(false);
export const usePdfLayout = () => use(PdfLayout);

/** A block with nothing to print says so; its section is left out when every block in it does. */
export function useReportEmpty(place: string | undefined, empty: boolean) {
  const print = usePrintMode();
  const report = print?.report;
  useEffect(() => {
    if (place === undefined || report === undefined) return;
    report(place, empty);
    return () => {
      report(place, false);
    };
  }, [report, place, empty]);
}

/** The state of a page drawn as a printed document; null for any other. */
export function usePrintState(active: boolean): PrintState | null {
  const [empty, setEmpty] = useState<ReadonlySet<string>>(new Set());
  const report = useCallback((place: string, value: boolean) => {
    setEmpty((previous) => {
      if (previous.has(place) === value) return previous;
      const next = new Set(previous);
      if (value) next.add(place);
      else next.delete(place);
      return next;
    });
  }, []);
  return useMemo(
    () => (active ? { empty, report } : null),
    [active, empty, report],
  );
}

/**
 * Whether the page is drawn as a printed document: an entity page with a
 * statement block, exported as a PDF. It is display only. Nothing in it reaches
 * the api: the export asks the same page and the same data as before.
 */
export function printsAsDocument(page: Page, format?: ExportFormat): boolean {
  return (
    format === "pdf" &&
    placedSections(page, format).some((section) =>
      section.blocks.some(({ block }) => "statement" in block),
    )
  );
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
