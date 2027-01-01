import {
  createContext,
  type RefObject,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";

/**
 * What a wide filter bar gives up for a line less, the first one first: the
 * buttons' words, the buttons themselves for one "More actions", the
 * comparison's dates, the words "Period" and "Compare", the period's dates.
 * dashboard.css draws each; the bar's `data-yield` lists those in force.
 */
const YIELDS = ["icons", "fold", "compare", "names", "period"] as const;

/** In px; no more apart than this is the same number of lines: a gap is 8. */
const SAME_LINES = 6;

/** A folded bar, for the parts of it that stand elsewhere then. */
export type BarFold = {
  /** The one button that opens the menu. */
  more: RefObject<HTMLButtonElement | null>;
  /** The place beside it, which Export keeps. */
  beside: Element;
  /** The place for Save view in the menu. */
  views: Element;
  close: () => void;
};
/** Null while the buttons stand in the bar. */
export const BarFoldContext = createContext<BarFold | null>(null);

/** Focuses the first button that takes it: Save is not drawn where the top bar has it. */
export function focusFirst(within: Element | null) {
  for (const each of within?.querySelectorAll<HTMLElement>(
    "[data-strip-items] :is(button:not(:disabled), a[href])",
  ) ?? []) {
    each.focus({ preventScroll: true });
    if (document.activeElement === each) break;
  }
}

/** The steps this bar has: one button in the place of one is no step, nor against a layout that asks for words. */
function stepsOf(bar: Element): readonly string[] {
  const end = bar.querySelector("[data-strip-end]");
  const folding = [
    ...bar.querySelectorAll(
      ".filter-actions :is(button, a[href]), .filter-chips .view-new, .filter-end > [data-filter-clear]",
    ),
  ].filter((each) => each.closest("[data-export-menu]") === null);
  return end === null ||
    folding.length < 2 ||
    end.querySelector('.filter-actions[data-labels="words"]') !== null
    ? YIELDS.filter((step) => step !== "fold")
    : YIELDS;
}

/** Shows the page's name, in a stuck bar, only in room that is left. */
function nameIfRoom(bar: HTMLElement) {
  const given = (bar.dataset.yield ?? "")
    .split(" ")
    .filter((each) => each !== "title" && each !== "");
  bar.dataset.yield = [...given, "title"].join(" ");
  if (bar.querySelector(":scope > .filter-bar-title") === null) return;
  const height = bar.offsetHeight;
  bar.dataset.yield = given.join(" ");
  if (bar.offsetHeight > height + SAME_LINES)
    bar.dataset.yield = [...given, "title"].join(" ");
}

/**
 * Gives up as little as leaves the bar the fewest lines it can have: one, or
 * with many filters more. It reads the bar's own height at a step, so it holds
 * in any window and for any words, and the same room always gives the same bar.
 * Returns the steps taken.
 */
function yieldToFit(bar: HTMLElement): string {
  const chips = bar.querySelector(":scope > .filter-chips");
  // The stylesheet says which bars are one line: those whose chips have a box.
  if (chips === null || getComputedStyle(chips).display !== "flex") {
    bar.removeAttribute("data-yield");
    return "";
  }
  const steps = stepsOf(bar);
  const at = (count: number) => {
    bar.dataset.yield = [...steps.slice(0, count), "title"].join(" ");
    return bar.offsetHeight;
  };
  const fewest = at(steps.length) + SAME_LINES;
  let low = 0;
  let high = steps.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (at(middle) <= fewest) high = middle;
    else low = middle + 1;
  }
  at(low);
  nameIfRoom(bar);
  return steps.slice(0, low).join(" ");
}

/**
 * Keeps a wide bar on one line by measuring it: when its room, its chips or its
 * buttons change, and before the change is painted. Holds the menu the buttons
 * fold into.
 */
export function useBarFold(
  bar: RefObject<HTMLElement | null>,
  /** The bar is drawn. */
  drawn: boolean,
) {
  const [open, setOpen] = useState(false);
  const [given, setGiven] = useState("");
  /** Everything is drawn, for the stylesheet to take a step at a time. */
  const [whole, setWhole] = useState(true);
  const [beside, setBeside] = useState<Element | null>(null);
  const [views, setViews] = useState<Element | null>(null);
  const more = useRef<HTMLButtonElement>(null);
  /** What had the focus as the buttons folded or came back. */
  const held = useRef<Element | null>(null);
  const folded = given.split(" ").includes("fold");

  useLayoutEffect(() => {
    const element = bar.current;
    if (!drawn || open || element === null) return;
    if (typeof ResizeObserver === "undefined") return;
    let gone = false;
    const fit = () => {
      // A list open under a button keeps the button it stands under.
      if (
        gone ||
        element.querySelector(
          '.filter-end [aria-expanded="true"], .view-new[aria-expanded="true"]',
        )
      )
        return;
      const active = document.activeElement;
      held.current = element.contains(active) ? active : null;
      flushSync(() => {
        setWhole(true);
      });
      const next = yieldToFit(element);
      flushSync(() => {
        setGiven(next);
        setWhole(false);
      });
      // What this drew itself is nothing to measure again for.
      changes.takeRecords();
    };
    const area = element.closest("main") ?? document.documentElement;
    let width = area.clientWidth;
    const sizes = new ResizeObserver(() => {
      // It grows taller as the page loads.
      if (area.clientWidth === width) return;
      width = area.clientWidth;
      fit();
    });
    // The window and the sidebar give the bar its room. What is inside the
    // page's own box a project's stylesheet may size, and no such rule takes a
    // word from a chip (filter-chips.css).
    sizes.observe(area);
    const changes = new MutationObserver(fit);
    for (const part of element.querySelectorAll(
      ":scope > :is(.filter-chips, .filter-end)",
    ))
      changes.observe(part, {
        childList: true,
        subtree: true,
        characterData: true,
        // A list that closes may have kept the bar as it was.
        attributeFilter: ["aria-expanded"],
      });
    // The page's name comes and goes as the page scrolls, and moves nothing.
    const named = new MutationObserver(() => {
      if (element.dataset.yield !== undefined) nameIfRoom(element);
    });
    named.observe(element, { childList: true });
    // Words are measured again in the project's own font. jsdom has no fonts.
    if ("fonts" in document) void document.fonts.ready.then(fit);
    // Once this render is done, and still before it is painted.
    queueMicrotask(fit);
    return () => {
      gone = true;
      sizes.disconnect();
      changes.disconnect();
      named.disconnect();
    };
  }, [bar, drawn, open]);

  // The focus follows a button into the menu's own button, and out of it.
  useLayoutEffect(() => {
    const was = held.current;
    const element = bar.current;
    if (whole || was === null || element === null) return;
    held.current = null;
    if (was.isConnected && was.checkVisibility({ visibilityProperty: true }))
      return;
    if (was.closest("[data-export-menu]") !== null)
      // Export is drawn anew beside the one button, and back among the others.
      element
        .querySelector<HTMLElement>("[data-export-menu] button")
        ?.focus({ preventScroll: true });
    else if (folded) more.current?.focus({ preventScroll: true });
    else if (was === more.current) focusFirst(element);
  }, [bar, folded, whole]);

  const close = () => {
    setOpen(false);
  };
  const fold: BarFold | null =
    folded && beside !== null && views !== null
      ? { more, beside, views, close }
      : null;
  return {
    open,
    setOpen,
    folded,
    fold,
    /** What the bar draws of itself: nothing given up is left hidden in it. */
    shows: {
      /** The period's dates; the stylesheet takes those, as on a narrow window. */
      dates: !given.split(" ").includes("period"),
      names: whole || !given.split(" ").includes("names"),
      clear: whole || !folded,
    },
    more,
    setBeside,
    setViews,
  };
}
