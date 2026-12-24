import type { Authorizer } from "../access/authorize.js";
import {
  linksOf,
  type AppLink,
  type PageCatalog,
  type ProjectApp,
} from "../access/page-catalog.js";
import type { Principal } from "../access/principal.js";
import type { Logger } from "../log.js";
import { type OpenedApp, openableLinks, openApps } from "./apps.js";
import type { ReadPool } from "./catalog.js";
import { keysMayLeave, viewMayLeave } from "./part-keys.js";

type Provided = NonNullable<ProjectApp["provides"]>[string];

/**
 * One part of an app a page's table takes columns from, or a tile its figure,
 * as the browser asks it.
 */
export type LivePart = {
  app: string;
  part: string;
  label: string;
  origin: string;
  url: string;
  contract: string;
  /** Absent for a part that takes no key: a tile's one figure. */
  by?: string;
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
  app_links?: AppLink[];
};
export type LiveColumns = {
  /** By `app.part`, as a table's or a tile block's `live` names it. */
  live_parts?: Record<string, LivePart>;
  /** By `app.view`, as an `app` block's `view` names it. */
  live_views?: Record<string, LiveView>;
  /** The apps with a column, figure or view on the page left out for this reader. */
  live_left_out?: { app: string; label: string }[];
  /** The `app.part` and `app.view` left out because what names them is tagged. */
  live_tagged?: string[];
  /** The `app.part` and `app.view` left out because the api could not check what names them. */
  live_unchecked?: string[];
};

/**
 * Each `app.part` the tables and tiles of these sections take, its columns, and
 * whether a table is among them: only a table sends the keys of its rows.
 */
function asked(sections: PageCatalog["pages"][number]["sections"]) {
  const found = new Map<string, { columns: Set<string>; inTable: boolean }>();
  for (const section of sections)
    for (const { table, kpi_tiles: tiles } of section.blocks)
      for (const block of [table, tiles])
        for (const { from, column } of block?.live ?? []) {
          const part = found.get(from) ?? {
            columns: new Set<string>(),
            inTable: false,
          };
          part.columns.add(column);
          part.inTable ||= block === table;
          found.set(from, part);
        }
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
  openable: ReadonlyMap<string, OpenedApp>,
): LiveView {
  const others = openableLinks(app, openable);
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
      links: linksOf(app).pages.filter((path) => linked.has(path)),
    }),
    ...(others.length > 0 && { app_links: others }),
  };
}

/**
 * What a page tells this reader of its live columns and figures and its views. A
 * part or a view is given to a person's own signed-in browser session alone,
 * for an app they may open and whose permission they hold (openApps), and only
 * while what names it may leave (keysMayLeave, viewMayLeave); everyone else is
 * told only which apps are left out. No key of these is there for a page
 * without either, or while the project's apps are off (`apps` is then empty).
 * A tag check that fails leaves that part or view out and says so, so the
 * page's own numbers still come.
 */
export async function liveColumns(
  {
    authorizer,
    pool,
    filters,
    mayOpen,
    logger,
  }: {
    authorizer: Authorizer;
    pool: ReadPool;
    filters: PageCatalog["shell"]["filters"];
    /** Which of these pages this reader may open (a view's `links`). */
    mayOpen: (paths: readonly string[]) => Promise<ReadonlySet<string>>;
    logger?: Logger | undefined;
  },
  principal: Principal,
  apps: readonly ProjectApp[],
  sections: PageCatalog["pages"][number]["sections"],
): Promise<LiveColumns> {
  const wanted = asked(sections);
  const byName = new Map(apps.map((app) => [app.name, app]));
  const refs = [...wanted].flatMap(([from, taken]) => {
    const [name = "", part = ""] = from.split(".");
    const app = byName.get(name);
    return app === undefined ? [] : [{ from, app, part, ...taken }];
  });
  const viewRefs = [...framed(sections)].flatMap((from) => {
    const [name = "", view = ""] = from.split(".");
    const app = byName.get(name);
    return app === undefined ? [] : [{ from, app, view }];
  });
  if (refs.length === 0 && viewRefs.length === 0) return {};
  // A view is told of the apps it links to that this person may open.
  const linkedApps = viewRefs.flatMap(({ app }) =>
    linksOf(app).apps.flatMap((link) => byName.get(link.app) ?? []),
  );
  const opened = new Map(
    (
      await openApps(authorizer, principal, [
        ...new Set([
          ...[...refs, ...viewRefs].map(({ app }) => app),
          ...linkedApps,
        ]),
      ])
    ).map((each) => [each.app.name, each]),
  );
  const parts: Record<string, LivePart> = {};
  const leftOut = new Map<string, string>();
  const tagged: string[] = [];
  const unchecked: string[] = [];
  /** A check that fails names no address, as one that says no. */
  const mayLeave = async (from: string, check: () => Promise<boolean>) => {
    try {
      if (await check()) return true;
      tagged.push(from);
    } catch (error) {
      // A 503 wraps what failed: its code or name, never its own message.
      const cause = error instanceof Error ? error.cause : undefined;
      logger?.warn("what names a live part is not checked", {
        from,
        error: error instanceof Error ? error.message : "failed",
        cause:
          cause instanceof Error
            ? "code" in cause
              ? String(cause.code)
              : cause.name
            : undefined,
      });
      unchecked.push(from);
    }
    return false;
  };
  for (const { from, app, part, columns, inTable } of refs) {
    const declared = Object.hasOwn(app.provides ?? {}, part)
      ? app.provides?.[part]
      : undefined;
    // A table would send its rows' keys to a part that names no column to
    // check them by, so it gets none (mb check refuses the pair).
    if (
      declared === undefined ||
      (inTable && declared.by === undefined) ||
      opened.get(app.name)?.held.includes(declared.permission) !== true
    ) {
      leftOut.set(app.name, app.label);
      continue;
    }
    const keys = () => keysMayLeave({ pool, authorizer }, principal, declared);
    if (!(await mayLeave(from, keys))) {
      leftOut.set(app.name, app.label);
      continue;
    }
    parts[from] = {
      app: app.name,
      part,
      label: app.label,
      origin: app.origin,
      url: `${app.origin}${declared.path}`,
      contract: app.contract,
      ...(declared.by !== undefined && { by: declared.by }),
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
    const address = () =>
      viewMayLeave({ pool, authorizer }, principal, declared, filters);
    if (!(await mayLeave(from, address))) {
      leftOut.set(app.name, app.label);
      continue;
    }
    granted.push({ from, opened: held, view, declared });
  }
  const links = granted.flatMap(({ opened: { app } }) => linksOf(app).pages);
  const linked =
    links.length === 0 ? new Set<string>() : await mayOpen([...new Set(links)]);
  const views = Object.fromEntries(
    granted.map(({ from, opened: each, view, declared }) => [
      from,
      viewOf(each, view, declared, linked, opened),
    ]),
  );
  return {
    ...(Object.keys(parts).length > 0 && { live_parts: parts }),
    ...(granted.length > 0 && { live_views: views }),
    ...(leftOut.size > 0 && {
      live_left_out: [...leftOut].map(([app, label]) => ({ app, label })),
    }),
    ...(tagged.length > 0 && { live_tagged: tagged }),
    ...(unchecked.length > 0 && { live_unchecked: unchecked }),
  };
}
