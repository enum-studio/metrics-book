import { useLocation } from "@tanstack/react-router";
import { useCallback } from "react";
import type { DataSourceView } from "../../url-state";

export function pipelineAnchor(id: string): string {
  return `pipeline-${id}`;
}

export function usePipelineAnchor(): string {
  return useLocation({ select: ({ hash }) => hash });
}

/** Existing resource and load-history bookmarks still open their respective tab. */
export function dataSourceView(
  view: DataSourceView | undefined,
  anchor: string,
): DataSourceView {
  if (view !== undefined) return view;
  if (anchor.startsWith("pipeline-resource:")) return "resources";
  if (anchor === "load-history") return "history";
  return "overview";
}

/** A bookmarked target may mount after the catalog request completes. */
export function useFocusedPipelineAnchor(id: string) {
  const focused = usePipelineAnchor() === pipelineAnchor(id);
  return useCallback(
    (element: HTMLElement | null) => {
      if (!focused || element === null) return;
      if (element instanceof HTMLDetailsElement) element.open = true;
      element.scrollIntoView({ block: "start" });
    },
    [focused],
  );
}
