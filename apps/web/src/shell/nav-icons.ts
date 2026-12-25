/*
 * The drawing of each icon name the navigation object carries: the page icons
 * a project may name, and the core's own rows.
 */
import {
  Bell,
  Book,
  BookMarked,
  BookOpen,
  ChartColumn,
  ChartColumnIncreasing,
  CircleHelp,
  Database,
  FileCode2,
  FileText,
  Folder,
  FolderPlus,
  Funnel,
  History,
  House,
  Layers,
  LayoutDashboard,
  LayoutGrid,
  type LucideIcon,
  Repeat2,
  Search,
  Send,
  Sigma,
  SquareDashed,
  Table2,
  Tags,
  Target,
  UserRoundPlus,
} from "lucide-react";
import { shellIcons } from "../pages/shell-icons";

const own: Readonly<Record<string, LucideIcon>> = {
  house: House,
  search: Search,
  bell: Bell,
  target: Target,
  "layout-grid": LayoutGrid,
  "layout-dashboard": LayoutDashboard,
  book: Book,
  "book-open": BookOpen,
  "book-bookmark": BookMarked,
  sigma: Sigma,
  layers: Layers,
  "file-code-corner": FileCode2,
  database: Database,
  send: Send,
  history: History,
  tags: Tags,
  "chart-column": ChartColumn,
  "table-2": Table2,
  "file-text": FileText,
  "square-dashed": SquareDashed,
  folder: Folder,
  "folder-plus": FolderPlus,
  "repeat-2": Repeat2,
  "user-round-plus": UserRoundPlus,
  "circle-question-mark": CircleHelp,
  // Route guesses that shell.yml does not offer under these names.
  funnel: Funnel,
  "chart-column-increasing": ChartColumnIncreasing,
};

export const navIcon = (name: string): LucideIcon =>
  own[name] ?? shellIcons.get(name) ?? LayoutDashboard;
