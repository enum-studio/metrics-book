import type { LucideIcon } from "lucide-react";
import {
  BookOpen,
  ChartColumn,
  Database,
  FileText,
  LayoutDashboard,
  SquareDashed,
  Table2,
} from "lucide-react";
import type { SavedFolder, SavedItem } from "../saved/queries";

/** What each kind of item in a space is called, and its icon. */
export const KINDS: Record<SavedItem["kind"], [string, LucideIcon]> = {
  metric: ["Metric", ChartColumn],
  dataset: ["Dataset", Database],
  model: ["dbt model", Table2],
  page: ["Page", LayoutDashboard],
  report: ["Report", FileText],
  term: ["Term", BookOpen],
  source: ["Source", Database],
  block: ["Block", SquareDashed],
};

/** A folder's items in the order the person put them. */
export const itemsIn = (items: readonly SavedItem[], folder: string | null) =>
  items
    .filter((item) => item.folder_id === folder)
    .toSorted(
      (a, b) =>
        a.position - b.position || a.created_at.localeCompare(b.created_at),
    );

/** A folder's sub-folders in their order. */
export const foldersIn = (
  folders: readonly SavedFolder[],
  parent: string | null,
) =>
  folders
    .filter((folder) => folder.parent_id === parent)
    .toSorted(
      (a, b) => a.position - b.position || a.name.localeCompare(b.name),
    );
