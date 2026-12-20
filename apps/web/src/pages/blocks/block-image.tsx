import { createContext } from "react";
import { api, read } from "../../api/client";
import type { operations } from "../../api/schema";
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

/** The block a picture shows, by its place on the page, and the name its file takes. */
export type PicturedBlock = { place: string; name: string };
export const PicturedBlock = createContext<PicturedBlock | undefined>(
  undefined,
);

/** Whether the page and the block both list png among their exports. */
export function picturable(page: Page | undefined, inputs: unknown) {
  if (page === undefined || !page.exports.includes("png")) return false;
  const own = inputsOf(inputs).exports;
  return own === undefined
    ? true
    : Array.isArray(own) && own.some((format) => format === "png");
}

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
 * access, and the file is read once it is done.
 */
export async function blockPicture(
  scope: PictureScope,
  place: string,
  signal: AbortSignal,
): Promise<Blob> {
  const body: ExportRequest = {
    format: "png",
    block: place,
    filters: { ...scope.filters },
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
  while (result.kind === "pending") {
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
