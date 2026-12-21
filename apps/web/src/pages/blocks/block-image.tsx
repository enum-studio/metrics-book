import { drawnAlone } from "@metrics-book/charts/block-view";
import { createContext, useContext, type ReactNode } from "react";
import { api, read } from "../../api/client";
import type { operations } from "../../api/schema";
import { PICTURE_WIDTHS } from "../../reports/preview-parameters";
import type { Theme } from "../../shell/theme";
import type { Page } from "../data";
import { exportResult } from "../export-menu";
import type { FilterSearch } from "../filters";
import { inputsOf } from "./types";

/**
 * The page as its reader has it on screen, for a block's picture: its path,
 * entity, filters with the blocks' choices, and theme. Only a signed-in
 * person's page on screen provides it: a preview, an export and the public
 * demo offer no picture.
 */
export type PictureScope = {
  path: string;
  parameter?: string;
  filters: FilterSearch;
  theme: Theme;
};
export const PictureScope = createContext<PictureScope | undefined>(undefined);

/**
 * How a picture's page draws the one block it shows: `width` pixels wide, as
 * its reader has it, under the words of the page's filters and period, as its
 * filter chips say them, so the file reads alone. Only the renderer's picture
 * of a block provides it.
 */
export const PictureSheet = createContext<
  { words: readonly string[]; width: number } | undefined
>(undefined);

/** In a picture, what a control it leaves out had chosen, such as the metric shown, as plain text. */
export function PictureChoice({ children }: { children: ReactNode }) {
  if (useContext(PictureSheet) === undefined) return null;
  return (
    <p data-picture-choice className="text-meta font-medium text-ink">
      {children}
    </p>
  );
}

/** The title of the section the block stands in, for a block without a title of its own. */
export const PictureSection = createContext<string | undefined>(undefined);

/** The windows a picture may be laid out for, as the api takes them. */
const PICTURE_WINDOWS = { least: 320, most: 4000 };

/** The margin round a block in its picture, as the renderer adds it (PICTURE_MARGIN in jobs/report_previews.py). */
export const PICTURE_MARGIN = 24;

/**
 * The element whose width is the block's on screen: the block's own wrapper,
 * or, for tiles that share a dashboard row, the row's download bar, which
 * spans it.
 */
export function pictureBox(trigger: Element | null, place: string) {
  return (
    trigger?.closest(`[data-block-id="${place}"]`) ??
    trigger?.closest("[data-block-csv]") ??
    null
  );
}

/**
 * The width to draw a block's picture at: the block's own on the reader's
 * screen, as a whole number of pixels within what the api takes. A wrapper
 * with no box of its own (`display: contents`, as a dashboard's tile row has)
 * measures zero, so the nearest ancestor that has one is measured instead.
 */
export function pictureWidth(element: Element | null) {
  let box = element;
  while (box !== null && box.getBoundingClientRect().width === 0)
    box = box.parentElement;
  return within(
    box === null ? window.innerWidth : box.getBoundingClientRect().width,
    PICTURE_WIDTHS,
  );
}

const within = (value: number, { least, most }: typeof PICTURE_WIDTHS) =>
  Math.min(most, Math.max(least, Math.round(value)));

/** The block a picture shows, by its place on the page, and the name its file takes. */
export type PicturedBlock = { place: string; name: string };
export const PicturedBlock = createContext<PicturedBlock | undefined>(
  undefined,
);

/** Whether a block of this kind can be a picture, and the page and the block both list png among their exports. */
export function picturable(
  page: Page | undefined,
  kind: string,
  inputs: unknown,
) {
  if (page === undefined || !page.exports.includes("png") || !drawnAlone(kind))
    return false;
  const own = inputsOf(inputs).exports;
  return own === undefined
    ? true
    : Array.isArray(own) && own.some((format) => format === "png");
}

/** How long a picture is waited for, as the CLI waits for a page export. */
export const PICTURE_DEADLINE_MS = 300_000;

type ExportRequest =
  operations["export_page"]["requestBody"]["content"]["application/json"];

const wait = (milliseconds: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, milliseconds);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason as Error);
      },
      { once: true },
    );
  });

/**
 * The block's picture, as the page's PDF is made: the api queues the page's
 * export of that one block, its renderer draws it under the reader's own
 * access at `width`, the block's own on the reader's screen, laid out for the
 * reader's window and in the reader's theme, and the file is read once it is
 * done. `views` say how the reader has the block, beside the page's filters.
 */
export async function blockPicture(
  scope: PictureScope,
  place: string,
  width: number,
  views: Readonly<Record<string, string | readonly string[]>>,
  signal: AbortSignal,
): Promise<Blob> {
  const body: ExportRequest = {
    format: "png",
    block: place,
    width,
    window_width: within(window.innerWidth, PICTURE_WINDOWS),
    filters: {
      ...scope.filters,
      ...Object.fromEntries(
        Object.entries(views).map(([key, value]) => [
          key,
          typeof value === "string" ? value : [...value],
        ]),
      ),
    },
    theme: scope.theme,
    ...(scope.parameter === undefined ? {} : { parameter: scope.parameter }),
  };
  const answer = await api.POST("/api/v1/pages/{path}/export", {
    params: { path: { path: scope.path } },
    body,
    parseAs: "blob",
    signal,
  });
  let result = await exportResult(
    await read(Promise.resolve(answer)),
    answer.response.status,
  );
  const deadline = Date.now() + PICTURE_DEADLINE_MS;
  while (result.kind === "pending") {
    if (Date.now() > deadline)
      throw new Error(
        "The image took too long to prepare. Try again in a moment.",
      );
    await wait(1000, signal);
    const { id } = result;
    const polled = await api.GET("/api/v1/page-exports/{id}", {
      params: { path: { id } },
      parseAs: "blob",
      signal,
    });
    result = await exportResult(
      await read<Blob>(Promise.resolve(polled)),
      polled.response.status,
    );
  }
  return result.file;
}

/** Saves a file under a name made safe for every system. */
export function saveFile(file: Blob, name: string) {
  const url = URL.createObjectURL(file);
  const anchor = document.createElement("a");
  anchor.href = url;
  // A title may hold what no file name does.
  anchor.download = name.replace(/[\\/:*?"<>|]+/g, " ");
  anchor.click();
  URL.revokeObjectURL(url);
}
