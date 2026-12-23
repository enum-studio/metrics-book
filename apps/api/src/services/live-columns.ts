import type { Authorizer } from "../access/authorize.js";
import type { PageCatalog, ProjectApp } from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import { type OpenedApp, openApps } from "./apps.js";
import type { ReadPool } from "./catalog.js";
import { keysMayLeave, viewMayLeave } from "./part-keys.js";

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
/** One view of an app a page's `app` block frames. */
export type LiveView = {
  app: string;
  view: string;
  label: string;
  origin: string;
  path: string;
  contract: string;
  entity?: string;
  takes?: string[];
  permission: string;
  permission_label: string;
  links?: string[];
};
export type LiveColumns = {
  /** By `app.part`, as a table's `live` names it. */
  live_parts?: Record<string, LivePart>;
  /** By `app.view`, as an `app` block's `view` names it. */
  live_views?: Record<string, LiveView>;
  /** The apps with a column or a view on the page that this reader is not given. */
  live_left_out?: { app: string; label: string }[];
  /** The `app.part` and `app.view` left out because what names them is tagged. */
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

/** Each `app.view` the `app` blocks of these sections frame. */
const framed = (sections: PageCatalog["pages"][number]["sections"]) =>
  new Set(
    sections.flatMap(({ blocks }) =>
      blocks.flatMap(({ app }) => (app?.view === undefined ? [] : [app.view])),
    ),
  );

/** A view as the person who holds its permission gets it, with the links they may follow. */
function viewOf(
  { app }: OpenedApp,
  name: string,
  declared: NonNullable<ProjectApp["views"]>[string],
  linked: ReadonlySet<string>,
): LiveView {
  return {
    app: app.name,
    view: name,
    label: app.label,
    origin: app.origin,
    path: declared.path,
    contract: app.contract,
    ...(declared.entity !== undefined && { entity: declared.entity }),
    ...(declared.takes !== undefined && { takes: declared.takes }),
    permission: declared.permission,
    permission_label:
      app.permissions[declared.permission]?.label ?? declared.permission,
    ...(app.links !== undefined && {
      links: app.links.filter((path) => linked.has(path)),
    }),
  };
}

/**
 * What a page tells this reader of its tables' live columns and its views. A
 * part or a view is given to a person's own signed-in browser session alone,
 * for an app they may open and whose permission they hold (openApps), and only
 * while what names it may leave (keysMayLeave, viewMayLeave); everyone else is
 * told only which apps are left out. No key of these is there for a page
 * without either, or while the project's apps are off (`apps` is then empty).
 */
export async function liveColumns(
  {
    authorizer,
    pool,
    filters,
    mayOpen,
  }: {
    authorizer: Authorizer;
    pool: ReadPool;
    filters: PageCatalog["shell"]["filters"];
    /** Which of these pages this reader may open (a view's `links`). */
    mayOpen: (paths: readonly string[]) => Promise<ReadonlySet<string>>;
  },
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
  const viewRefs = [...framed(sections)].flatMap((from) => {
    const [name = "", view = ""] = from.split(".");
    const app = byName.get(name);
    return app === undefined ? [] : [{ from, app, view }];
  });
  if (refs.length === 0 && viewRefs.length === 0) return {};
  const opened = new Map(
    (
      await openApps(authorizer, principal, [
        ...new Set([...refs, ...viewRefs].map(({ app }) => app)),
      ])
    ).map((each) => [each.app.name, each]),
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
      opened.get(app.name)?.held.includes(declared.permission) !== true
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
  const granted: {
    from: string;
    opened: OpenedApp;
    view: string;
    declared: NonNullable<ProjectApp["views"]>[string];
  }[] = [];
  for (const { from, app, view } of viewRefs) {
    const declared = Object.hasOwn(app.views ?? {}, view)
      ? app.views?.[view]
      : undefined;
    const held = opened.get(app.name);
    if (
      declared === undefined ||
      held?.held.includes(declared.permission) !== true
    ) {
      leftOut.set(app.name, app.label);
      continue;
    }
    if (
      !(await viewMayLeave({ pool, authorizer }, principal, declared, filters))
    ) {
      leftOut.set(app.name, app.label);
      tagged.push(from);
      continue;
    }
    granted.push({ from, opened: held, view, declared });
  }
  const links = granted.flatMap(({ opened: { app } }) => app.links ?? []);
  const linked =
    links.length === 0 ? new Set<string>() : await mayOpen([...new Set(links)]);
  const views = Object.fromEntries(
    granted.map(({ from, opened: each, view, declared }) => [
      from,
      viewOf(each, view, declared, linked),
    ]),
  );
  return {
    ...(Object.keys(parts).length > 0 && { live_parts: parts }),
    ...(granted.length > 0 && { live_views: views }),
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
