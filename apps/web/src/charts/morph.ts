import "./morph.css";

/**
 * The view transition between a KPI tile and its metric page. A tile's name
 * carries `data-morph="name"`, as does the metric header; the header shows no
 * value, so the name is the one part that morphs. Only the name of the one tile
 * or header being left, and then of the page being opened, is named, through
 * the CSSOM, and every name is cleared when the transition finishes, so no
 * name is ever on two elements.
 */
const NAME = "mb-morph-name";

let pending: string | null = null;
let arrived = false;
const tagged = new Set<HTMLElement>();

/** The metric a tile or header names: `dataset.metric`. */
export const morphKey = (dataset: string, metric: string) =>
  `${dataset}.${metric}`;

/** Name the `[data-morph]` parts inside `root` for the transition under way. */
export function tagMorph(root: ParentNode | null) {
  if (root === null) return;
  for (const element of root.querySelectorAll<HTMLElement>("[data-morph]")) {
    if (element.dataset.morph !== "name") continue;
    element.style.setProperty("view-transition-name", NAME);
    tagged.add(element);
  }
}

/** Start a morph from `root` to the metric `key`: the next page names its matching parts. */
export function startMorph(key: string, root: ParentNode | null) {
  clearMorph();
  pending = key;
  tagMorph(root);
}

/**
 * On the page being opened, name the parts of the first tile or header of
 * the metric `key` the morph goes to. A second one of the same metric stays
 * unnamed, so no name is on two elements.
 */
export function arriveMorph(key: string, root: ParentNode | null) {
  if (pending !== key || arrived || root === null) return;
  arrived = true;
  tagMorph(root);
}

/** A morph is under way. */
export const morphPending = () => pending !== null;

/** Clear every name this module set: the transition finished or never started. */
export function clearMorph() {
  for (const element of tagged)
    element.style.removeProperty("view-transition-name");
  tagged.clear();
  pending = null;
  arrived = false;
}

/** People who ask for less motion get none. */
export const reducedMotion = () =>
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;
