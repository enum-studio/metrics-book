import type { Shell } from "../pages/data";

/* The shell's Guides tree, as `GET /api/v1/shell` names it under `guides`. */

/** The sections of Guides, in the order every screen shows them. */
export const GUIDE_SECTIONS = [
  { key: "start", title: "Get started" },
  { key: "book", title: "Metrics Book" },
  { key: "read", title: "Read the numbers" },
  { key: "plan", title: "Plan ahead" },
  { key: "follow", title: "Keep track" },
] as const;

export type GuideSectionKey = (typeof GUIDE_SECTIONS)[number]["key"];

/** One section of the shell's Guides tree, with the pages the reader may open. */
export type GuideSection = Shell["guides"][number];

/** A guide in a section: its `path` opens at `/pages/<path>`, and `*` in `screens` stands for a run of path segments. */
export type GuidePage = GuideSection["pages"][number];

/** The shell's Guides tree, empty before the shell has loaded. */
export function guidesOf(shell: Shell | undefined): GuideSection[] {
  return shell?.guides ?? [];
}
