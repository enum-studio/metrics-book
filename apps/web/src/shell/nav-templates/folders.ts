import type { NavEntry, NavFolder } from "../nav-contract/types";

/** What a group draws in a row of its own: an entry, or a folder with its entries. */
export type GroupRow =
  { entry: NavEntry } | { folder: NavFolder; entries: NavEntry[] };

/** A group's rows in order, each folder where its first entry stands. */
export function groupRows({
  entries = [],
  folders = [],
}: NavEntry): GroupRow[] {
  const known = new Map(folders.map((folder) => [folder.id, folder]));
  return entries.flatMap((entry, index): GroupRow[] => {
    const folder =
      entry.folder === undefined ? undefined : known.get(entry.folder);
    if (folder === undefined) return [{ entry }];
    const inside = (each: NavEntry) => each.folder === folder.id;
    return entries.findIndex(inside) === index
      ? [{ folder, entries: entries.filter(inside) }]
      : [];
  });
}
