/*
 * What `GET /api/v1/shell` says of the apps in `apps/<name>.yml`, and the few
 * questions the navigation asks of it. The sidebar loads this file on every
 * screen, so it holds types and small pure functions only; the screen that
 * draws an app is loaded when one is opened (page.tsx).
 */

/** An app's screen among a shell group's pages. `screen` null opens the first. */
export type ShellAppEntry = {
  app: string;
  screen: string | null;
  label: string;
  icon: string | null;
  /** The path inside the app, such as "/orders". */
  path: string;
};

export type ShellAppScreen = {
  name: string;
  label: string;
  icon: string | null;
  path: string;
};

/** One app the person may open, with what they hold in it. */
export type ShellApp = {
  name: string;
  label: string;
  origin: string;
  /** A digest over the app's declaration and what this person holds in it. */
  version: string;
  screens: ShellAppScreen[];
  /** The permissions the person holds. */
  permissions: string[];
  /** Every permission of the app, in words. */
  labels: Record<string, string>;
  actions: string[];
  records: string[];
  pages: string[];
  opens: Record<string, unknown>;
};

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
export function entryCurrent(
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
