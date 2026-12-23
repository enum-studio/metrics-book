/**
 * shell.yml `parts` as the web shell's answer carries it
 * (docs/specs/2026-12-23-parts-and-templates.md, D1 and D5): the navigation's
 * choices, and each front screen the person may open. A screen they may not
 * open is left out, so the web app draws ours and they learn nothing of it.
 */
import type { PageCatalog } from "../access/page-catalog.js";
import { type OpenedApp, shellAppEntry } from "./apps.js";
import { served } from "./ui.js";
import type { Ui } from "./ui-core.js";

const FRONT_SCREENS = [
  "home",
  "catalog",
  "goals",
  "questions",
  "reports",
] as const;

export type FrontScreen =
  | { page: string }
  | { app: string; screen: string; path: string; label: string };

type Parts = NonNullable<PageCatalog["shell"]["parts"]>;

export type ShellParts = {
  nav?: Parts["nav"];
  screens?: Partial<Record<(typeof FRONT_SCREENS)[number], FrontScreen>>;
};

/** The front screens a project replaced, of the sections that are served. */
const chosenScreens = (parts: Parts | undefined, ui: Ui) =>
  FRONT_SCREENS.flatMap((section) => {
    const screen = parts?.screens?.[section];
    return screen !== undefined && served(ui, section)
      ? [{ section, screen }]
      : [];
  });

/** The pages at a front screen, to be decided with the shell's other pages. */
export const frontPagePaths = (parts: Parts | undefined, ui: Ui): string[] =>
  served(ui, "pages")
    ? chosenScreens(parts, ui).flatMap(({ screen }) =>
        "page" in screen ? [screen.page] : [],
      )
    : [];

/**
 * The answer's `parts`, or undefined when there is nothing to say. `mayView`
 * holds the Cerbos decision on a page, and `opened` the apps this person may
 * open, as the app entries of the same answer read them.
 */
export function shellParts(
  parts: Parts | undefined,
  ui: Ui,
  mayView: (path: string) => boolean,
  opened: readonly OpenedApp[],
): ShellParts | undefined {
  const screens = chosenScreens(parts, ui).flatMap(
    ({ section, screen }): [string, FrontScreen][] => {
      if ("page" in screen)
        return served(ui, "pages") && mayView(screen.page)
          ? [[section, { page: screen.page }]]
          : [];
      return shellAppEntry(screen, opened).map(({ label, path }) => [
        section,
        { app: screen.app, screen: screen.screen, path, label },
      ]);
    },
  );
  const answer: ShellParts = {
    ...(parts?.nav !== undefined && { nav: parts.nav }),
    ...(screens.length > 0 && { screens: Object.fromEntries(screens) }),
  };
  return Object.keys(answer).length > 0 ? answer : undefined;
}
