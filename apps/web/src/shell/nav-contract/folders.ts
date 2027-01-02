import type { MenuFolder } from "../../pages/data";
import { shellIcons } from "../../pages/shell-icons";
import type { NavEntry, NavFolder, NavObject } from "./types";
import { WORDS } from "./words";

/*
 * The folders of a menu group. A folder stands open while the open page is in
 * it, so going to a page in another closes the one a person only passed through.
 * What they did by hand is kept by folder id as one word: "open" for good, or
 * "closed:" and the entry that was open in it. Going to another entry, or back
 * to that one later, opens the folder again, so a page is never opened out of
 * sight.
 */
const CLOSED = "closed:";

/** The group's name is part of it, so two groups may each have a folder of one name. */
export const folderId = (group: string, folder: string) =>
  `folder:${encodeURIComponent(group)}/${encodeURIComponent(folder)}`;

/** The entry in the folder that is open, or holds what is. */
const openIn = (entries: readonly NavEntry[], folder: string) =>
  entries.find((entry) => entry.folder === folder && entry.current)?.id;

/** The folders these entries stand in, as the person sees them now. */
export function foldersOf(
  named: ReadonlyMap<string, MenuFolder>,
  entries: readonly NavEntry[],
  folds: Readonly<Record<string, string>> = {},
): NavFolder[] {
  return [...named].map(([id, { name, icon }]) => {
    const holds = openIn(entries, id);
    const fold = folds[id];
    const open =
      fold === "open" || (holds !== undefined && fold !== CLOSED + holds);
    const counted = entries.some(
      ({ folder, count }) =>
        folder === id &&
        count !== undefined &&
        "value" in count &&
        count.value !== 0,
    );
    return {
      id,
      label: name,
      icon: icon !== undefined && shellIcons.has(icon) ? icon : "folder",
      open,
      ...(holds !== undefined && { current: "parent" as const }),
      ...(!open && counted && { dot: { says: WORDS.countsInside } }),
    };
  });
}

const groupOf = (nav: NavObject, folder: string) =>
  nav.entries.find(({ folders }) => folders?.some(({ id }) => id === folder));

/** What to keep when a person opens or closes a folder by hand; "" for nothing. */
export function keptFold(nav: NavObject, folder: string, open: boolean) {
  if (open) return "open";
  const holds = openIn(groupOf(nav, folder)?.entries ?? [], folder);
  return holds === undefined ? "" : CLOSED + holds;
}

/** The folders closed over an entry that is no longer the open one. */
export const passedFolds = (
  nav: NavObject,
  folds: Readonly<Record<string, string>>,
): string[] =>
  Object.entries(folds).flatMap(([id, fold]) => {
    const group = groupOf(nav, id);
    return group !== undefined &&
      fold.startsWith(CLOSED) &&
      fold !== CLOSED + (openIn(group.entries ?? [], id) ?? "")
      ? [id]
      : [];
  });
