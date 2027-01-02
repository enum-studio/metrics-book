import type { MenuFolder } from "../../pages/data";
import { shellIcons } from "../../pages/shell-icons";
import type { NavEntry, NavFolder } from "./types";
import { WORDS } from "./words";

/*
 * The folders of a menu group. A folder is open while the open page is in it,
 * unless the person folded or unfolded it by hand since they came to this
 * address (`folder-folds.tsx`).
 */

/** The group's name is part of it, so two groups may each have a folder of one name. */
export const folderId = (group: string, folder: string) =>
  `folder:${encodeURIComponent(group)}/${encodeURIComponent(folder)}`;

/** The folders these entries stand in, as the person sees them now. */
export function foldersOf(
  named: ReadonlyMap<string, MenuFolder>,
  entries: readonly NavEntry[],
  folds: ReadonlyMap<string, boolean> = new Map(),
): NavFolder[] {
  return [...named].map(([id, { name, icon }]) => {
    const inside = entries.filter(({ folder }) => folder === id);
    const holds = inside.some(({ current }) => current !== undefined);
    const open = folds.get(id) ?? holds;
    const counted = inside.some(
      ({ count }) =>
        count !== undefined && "value" in count && count.value !== 0,
    );
    return {
      id,
      label: name,
      icon: icon !== undefined && shellIcons.has(icon) ? icon : "folder",
      open,
      ...(holds && { current: "parent" as const }),
      ...(!open && counted && { dot: { says: WORDS.countsInside } }),
    };
  });
}
