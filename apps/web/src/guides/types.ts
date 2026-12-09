import type { Shell } from "../pages/data";

/*
 * The shell's Guides tree, as `GET /api/v1/shell` names it under `guides`.
 * Typed here from the contract until the generated schema carries the field;
 * at that merge `GuideSection` becomes `NonNullable<Shell["guides"]>[number]`.
 */

/** The sections of Guides, in the order every screen shows them. */
export const GUIDE_SECTIONS = [
  { key: "start", title: "Get started" },
  { key: "book", title: "Metrics Book" },
  { key: "read", title: "Read the numbers" },
  { key: "plan", title: "Plan ahead" },
  { key: "follow", title: "Keep track" },
] as const;

export type GuideSectionKey = (typeof GUIDE_SECTIONS)[number]["key"];

export type GuidePage = {
  /** The page's path, such as `help/goals`; the app opens it at `/pages/<path>`. */
  path: string;
  title: string;
  subtitle: string;
  /** The app routes this guide explains; `*` stands for a run of path segments. */
  screens: string[];
  reading_minutes: number | null;
  /** A guide the core ships, as opposed to one of the project's own. */
  core: boolean;
};

export type GuideSection = {
  key: GuideSectionKey;
  title: string;
  pages: GuidePage[];
};

/** The shell's Guides tree, empty for a shell that has none. */
export function guidesOf(shell: Shell | undefined): GuideSection[] {
  const tree: unknown =
    shell === undefined ? undefined : Reflect.get(shell, "guides");
  return Array.isArray(tree) ? (tree as GuideSection[]) : [];
}
