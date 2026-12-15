import { createContext } from "react";
export type PreviewViewer = "person" | "service_account";
export const PreviewIdentity = createContext<PreviewViewer | undefined>(
  undefined,
);
import type { Tree } from "../api/catalog";
export const PreviewProse = createContext<Tree | undefined>(undefined);

export const PreviewFrame = createContext<
  "/report-frame" | "/report-preview-frame"
>("/report-frame");

/** Whether the page is being presented, a step at a time. */
export const Presenting = createContext(false);
