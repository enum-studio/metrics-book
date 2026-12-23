import type { Authorizer } from "../access/authorize.js";
import type { PageCatalog, ProjectApp } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { openApps } from "./apps.js";
import type { ReadPool } from "./catalog.js";
import { keysMayLeave } from "./part-keys.js";

type Provided = NonNullable<ProjectApp["provides"]>[string];

/** One part of an app a page's table takes columns from, as the browser asks it. */
export type LivePart = {
  app: string;
  part: string;
  label: string;
  origin: string;
  url: string;
  contract: string;
  by: string;
  columns: Provided["columns"];
};
export type LiveColumns = {
  /** By `app.part`, as a table's `live` names it. */
  live_parts?: Record<string, LivePart>;
  /** The apps with a column on the page that is not asked for this reader. */
  live_left_out?: { app: string; label: string }[];
  /** The `app.part` left out because what names its rows is tagged. */
  live_tagged?: string[];
};

/** Each `app.part` the tables of these sections take, and its columns. */
function asked(sections: PageCatalog["pages"][number]["sections"]) {
  const found = new Map<string, Set<string>>();
  for (const section of sections)
    for (const block of section.blocks)
      for (const { from, column } of block.table?.live ?? [])
        found.set(from, (found.get(from) ?? new Set()).add(column));
  return found;
}

/**
 * What a page tells this reader of its tables' live columns. A part is given
 * to a person's own signed-in browser session alone, for an app they may open
 * and whose permission they hold (openApps), and only while what names its rows
 * may leave (keysMayLeave); everyone else is told only which apps are left
 * out. No key of these is there for a page without live columns, or
 * while the project's apps are off (`apps` is then empty).
 */
export async function liveColumns(
  { authorizer, pool }: { authorizer: Authorizer; pool: ReadPool },
  principal: Principal,
  apps: readonly ProjectApp[],
  sections: PageCatalog["pages"][number]["sections"],
): Promise<LiveColumns> {
  const wanted = asked(sections);
  const byName = new Map(apps.map((app) => [app.name, app]));
  const refs = [...wanted].flatMap(([from, columns]) => {
    const [name = "", part = ""] = from.split(".");
    const app = byName.get(name);
    return app === undefined ? [] : [{ from, app, part, columns }];
  });
  if (refs.length === 0) return {};
  const opened = new Map(
    (
      await openApps(authorizer, principal, [
        ...new Set(refs.map(({ app }) => app)),
      ])
    ).map(({ app, held }) => [app.name, held]),
  );
  const parts: Record<string, LivePart> = {};
  const leftOut = new Map<string, string>();
  const tagged: string[] = [];
  for (const { from, app, part, columns } of refs) {
    const declared = Object.hasOwn(app.provides ?? {}, part)
      ? app.provides?.[part]
      : undefined;
    if (
      declared?.by === undefined ||
      opened.get(app.name)?.includes(declared.permission) !== true
    ) {
      leftOut.set(app.name, app.label);
      continue;
    }
    if (!(await keysMayLeave({ pool, authorizer }, principal, declared))) {
      leftOut.set(app.name, app.label);
      tagged.push(from);
      continue;
    }
    parts[from] = {
      app: app.name,
      part,
      label: app.label,
      origin: app.origin,
      url: `${app.origin}${declared.path}`,
      contract: app.contract,
      by: declared.by,
      columns: Object.fromEntries(
        Object.entries(declared.columns).filter(([name]) => columns.has(name)),
      ),
    };
  }
  return {
    ...(Object.keys(parts).length > 0 && { live_parts: parts }),
    ...(leftOut.size > 0 && {
      live_left_out: [...leftOut].map(([app, label]) => ({ app, label })),
    }),
    ...(tagged.length > 0 && { live_tagged: tagged }),
  };
}

/**
 * What a file or an assistant is told of a table's live columns, which it does
 * not hold: one line for each app, by its label as the page's answer gives it.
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
