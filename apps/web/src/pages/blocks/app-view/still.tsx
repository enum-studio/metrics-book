/*
 * A view as a file holds it (D17): the sentence that it is not in this file.
 * No frame, call or gate is here, so the renderer draws this alone and carries
 * none of an app's bridge. The app's own screens draw index.tsx.
 */
import type { ReactNode } from "react";
import { useVacant } from "../../../shell/states";
import { usePageDefinition } from "../records/data";
import type { BlockProps } from "../types";
import type { ViewPage } from "./data";

export const said = (children: ReactNode) => (
  <p className="text-meta text-ink-secondary" data-live-note>
    {children}
  </p>
);

/** The view the block names, as the page answer holds it. */
export function useNamedView(inputs: BlockProps["inputs"]) {
  // Nothing here is a figure to download.
  useVacant();
  const page: (ViewPage & { sections: unknown }) | undefined =
    usePageDefinition();
  const { view: from } = inputs;
  if (typeof from !== "string")
    throw new Error("A view's block names `view`, as <app>.<view>.");
  const view =
    page?.live_views !== undefined && Object.hasOwn(page.live_views, from)
      ? page.live_views[from]
      : undefined;
  const app = from.split(".", 1)[0];
  const label =
    view?.label ?? page?.live_left_out?.find((each) => each.app === app)?.label;
  return { page, from, view, app, label };
}

/** What a file says of the view: once for each app, at its first view. */
export function saidInFile({
  page,
  from,
  app,
  label,
}: ReturnType<typeof useNamedView>) {
  // A page that names no app at all: the project has apps off.
  if (label === undefined) return null;
  return firstOf(page?.sections, app) === from
    ? said(`A view from ${label} is not in this file.`)
    : null;
}

/** The first view of this app among the page's blocks. */
function firstOf(sections: unknown, app: string | undefined) {
  const held = Array.isArray(sections)
    ? (sections as { blocks: { app?: { view?: unknown } }[] }[])
    : [];
  return held
    .flatMap((section) => section.blocks)
    .map((block) => block.app?.view)
    .find(
      (view): view is string =>
        typeof view === "string" && view.split(".", 1)[0] === app,
    );
}

export default function AppViewStill({ inputs }: BlockProps) {
  return saidInFile(useNamedView(inputs));
}
