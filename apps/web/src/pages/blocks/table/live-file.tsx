/*
 * What a file says of live values (D17): a printed page, a picture or a CSV
 * holds the governed part alone. Nothing here asks an app.
 */
import type { ReactNode } from "react";
import { appOf, type LivePage, type LiveRef } from "./live-data";

export const liveLine = (key: string, children: ReactNode) => (
  <p key={key} className="text-meta text-ink-secondary" data-live-note>
    {children}
  </p>
);

/** What names an app to this reader, or nothing where the page names none. */
export function liveLabels(
  page: LivePage | undefined,
  froms: readonly string[],
) {
  const labelOfApp = (app: string) =>
    page?.live_left_out?.find((entry) => entry.app === app)?.label ??
    Object.values(page?.live_parts ?? {}).find((part) => part.app === app)
      ?.label;
  return [...new Set(froms.flatMap((each) => labelOfApp(appOf(each)) ?? []))];
}

/** What a printed page, a picture or a CSV says of the live columns it never holds. */
export const liveMissing = (
  page: LivePage | undefined,
  refs: readonly LiveRef[],
) =>
  liveLabels(
    page,
    refs.map((ref) => ref.from),
  ).map((label) => `Live columns from ${label} are not in this file.`);
