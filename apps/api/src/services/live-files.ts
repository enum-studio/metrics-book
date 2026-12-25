/*
 * What a file says of what an app answers (D17). Apart from live-columns.ts,
 * which decides who is told: this is words alone, and a unit test of the
 * Markdown loads it with no policy engine behind it.
 */
import type { LiveColumns } from "./live-columns.js";

/**
 * What a file or an assistant is told of a block's live columns or figures,
 * which it does not hold: one line for each app, by its label as the page's answer gives it.
 */
export function notInTheFile(
  live: readonly { from: string }[],
  { live_parts: parts, live_left_out: leftOut }: LiveColumns,
  written: (label: string) => string,
): string[] {
  const labels = new Set(
    live.flatMap(({ from }) => {
      const [app] = from.split(".");
      const label =
        parts?.[from]?.label ??
        leftOut?.find((other) => other.app === app)?.label;
      return label === undefined ? [] : [label];
    }),
  );
  return [...labels].map(
    (label) => `Live columns from ${written(label)} are not in this file.`,
  );
}

/**
 * The line a file or an assistant gets in place of a view, by the app's label
 * as the page's answer gives it; none where the page names no app (apps off).
 */
export function viewNotInTheFile(
  view: string,
  { live_views: views, live_left_out: leftOut }: LiveColumns,
  written: (label: string) => string,
): { app: string; line: string } | undefined {
  const [app = ""] = view.split(".");
  const label =
    views?.[view]?.label ?? leftOut?.find((other) => other.app === app)?.label;
  return label === undefined
    ? undefined
    : { app, line: `A view from ${written(label)} is not in this file.` };
}
