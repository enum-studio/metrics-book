import type { Shell } from "../../pages/data";
import type { NavObject } from "../nav-contract/types";
import type { FrameNav } from "./mount";

/* A project's own drawing as the shell answer carries it. */

export const OWN = {
  template: "shell/tabs.js",
  place: "side" as "side" | "top",
  size: 300,
  hide: [] as string[],
  order: [] as string[],
  code: { text: "mb.onNav(() => {});", sha256: "a".repeat(64) },
};

/** `parts.nav` of a project with a drawing of its own. */
export const ownParts = (more: Partial<typeof OWN> = {}) =>
  ({ nav: { ...OWN, ...more } }) as unknown as NonNullable<Shell["parts"]>;

/** The object with what only a frame's has. */
export const framed = (nav: NavObject): FrameNav => ({
  ...nav,
  settings: { place: "side", size: 256, hide: [], order: [] },
});
