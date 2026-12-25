/*
 * What `GET /api/v1/shell` says of the apps in `apps/<name>.yml`, and the few
 * questions the navigation asks of it. The sidebar loads this file on every
 * screen, so it holds types and small pure functions only; the screen that
 * draws an app is loaded when one is opened (page.tsx).
 */
import type { operations } from "../api/schema";

type ShellAnswer =
  operations["get_shell"]["responses"][200]["content"]["application/json"];

/** One app the person may open, with what they hold in it. */
export type ShellApp = NonNullable<ShellAnswer["apps"]>[number];
export type ShellAppScreen = ShellApp["screens"][number];
/** A metric of one of the app's reads, as this person may see it. */
export type ShellAppMetric =
  operations["read_app_metrics"]["responses"][200]["content"]["application/json"]["metrics"][number];
/** An app's screen among a shell group's pages. `screen` null opens the first. */
export type ShellAppEntry = Extract<
  ShellAnswer["groups"][number]["pages"][number],
  { screen: string | null }
>;

/** An app's screen, among entries that are pages or Goals. */
export const isAppEntry = (entry: object): entry is ShellAppEntry =>
  "screen" in entry;

/** The pages of a group: its apps have no page in this project. */
export const pagesOf = <T extends object>(
  entries: readonly (T | ShellAppEntry)[],
): T[] => entries.flatMap((entry) => (isAppEntry(entry) ? [] : [entry]));

/** The address of a path inside an app. */
export const appHref = (app: string, path: string) =>
  `/apps/${encodeURIComponent(app)}${path === "/" ? "" : path}`;

/** The app an address opens, by name. */
export const appAt = (
  apps: readonly ShellApp[] | undefined,
  address: string,
) => {
  const name = /^\/apps\/([^/?#]+)/u.exec(address)?.[1];
  return name === undefined
    ? undefined
    : apps?.find((app) => app.name === name);
};

/**
 * Whether the open address is an entry's own screen ("page") or below it
 * ("section"). An address below two screens belongs to the one whose path is
 * longest, so a screen at "/" does not light up beside the one that is open.
 */
function entryCurrent(
  entry: Pick<ShellAppEntry, "app" | "path">,
  screens: readonly Pick<ShellAppScreen, "path">[],
  address: string,
): "page" | "section" | undefined {
  const at = (path: string) => {
    const href = appHref(entry.app, path);
    return address === href
      ? "page"
      : address.startsWith(`${href}/`)
        ? "section"
        : undefined;
  };
  const here = at(entry.path);
  const nearer = screens.some(
    ({ path }) => path.length > entry.path.length && at(path) !== undefined,
  );
  return nearer ? undefined : here;
}

/**
 * The one entry the open address marks, of those the navigation shows, and how.
 * Two entries can lead to one screen, such as an app and its first screen: the
 * one that names the screen is marked, else the first.
 */
export function currentEntry(
  entries: readonly ShellAppEntry[],
  apps: readonly ShellApp[] | undefined,
  address: string,
): { entry: ShellAppEntry; as: "page" | "section" } | undefined {
  const marked = entries.flatMap((entry) => {
    const screens = apps?.find(({ name }) => name === entry.app)?.screens;
    const as = entryCurrent(entry, screens ?? [], address);
    return as === undefined ? [] : [{ entry, as }];
  });
  return marked.find(({ entry }) => entry.screen !== null) ?? marked[0];
}
