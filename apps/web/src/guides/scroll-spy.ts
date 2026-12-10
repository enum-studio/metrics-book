import { useLocation } from "@tanstack/react-router";
import { useEffect, useState } from "react";

/** How far below the viewport's top a heading counts as passed: the top band. */
export const TOP_BAND = 96;

/**
 * The band in use: at least TOP_BAND, and past the page's scroll padding, so
 * a heading an anchor scrolled to (below the top bar and the viewing banner)
 * counts as passed.
 */
function topBand(): number {
  const padding = Number.parseFloat(
    getComputedStyle(document.documentElement).scrollPaddingTop,
  );
  return Number.isFinite(padding) ? Math.max(TOP_BAND, padding + 8) : TOP_BAND;
}

/** The element that scrolls a heading: the nearest scrolling ancestor, else the page. */
function scrollerOf(element: Element): Element {
  for (
    let parent = element.parentElement;
    parent !== null;
    parent = parent.parentElement
  ) {
    const { overflowY } = getComputedStyle(parent);
    if (
      (overflowY === "auto" || overflowY === "scroll") &&
      parent.scrollHeight > parent.clientHeight
    )
      return parent;
  }
  return document.scrollingElement ?? document.documentElement;
}

/** Scrolled to its end: moved at all, and nothing left below. */
const atEnd = (scroller: Element) =>
  scroller.scrollTop > 0 &&
  scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2;

/**
 * The section in view, for "On this page": the last one whose heading has
 * passed the top band of the viewport, and the last section once the page is
 * scrolled to its end. Scroll is heard in capture phase, because on some
 * widths the sheet scrolls and not the window; resize is heard too, and both
 * stop on unmount.
 */
export function useSectionInView(anchors: readonly string[]) {
  const [current, setCurrent] = useState<string>();
  const key = anchors.join("\n");
  useEffect(() => {
    const ids = key === "" ? [] : key.split("\n");
    if (ids.length === 0) return;
    const update = () => {
      const headings = ids.map((id) => document.getElementById(id));
      let lit: string | undefined;
      const band = topBand();
      headings.forEach((heading, index) => {
        if (heading !== null && heading.getBoundingClientRect().top <= band)
          lit = ids[index];
      });
      const first = headings.find((heading) => heading !== null);
      if (first !== undefined && atEnd(scrollerOf(first))) lit = ids.at(-1);
      setCurrent(lit);
    };
    update();
    const options = { capture: true, passive: true } as const;
    window.addEventListener("scroll", update, options);
    window.addEventListener("resize", update);
    return () => {
      window.removeEventListener("scroll", update, options);
      window.removeEventListener("resize", update);
    };
  }, [key]);
  return current;
}

/**
 * A link to /pages/<guide>#anchor: the router scrolls to the hash once on
 * render, before the guide's sections exist. Once the page is drawn, bring
 * the section the hash names into view.
 */
export function useScrollToHash(ready: boolean) {
  const hash = useLocation({ select: (location) => location.hash });
  useEffect(() => {
    if (!ready || hash === "") return;
    document.getElementById(hash)?.scrollIntoView({ block: "start" });
  }, [ready, hash]);
}
