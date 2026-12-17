import type { FocusEvent } from "react";

/** Keep a split button in view when Tab reaches a partially visible edge. */
export function revealFocusedSplit(event: FocusEvent<HTMLButtonElement>): void {
  const button = event.currentTarget;
  const group = button.parentElement;
  if (group === null || !button.matches(":focus-visible")) return;

  // On a phone the outer strip scrolls and its segmented group overflows
  // visibly. At wider sizes the group itself can scroll.
  const wrapper = group.parentElement;
  const strip =
    wrapper?.classList.contains("edge-strip") &&
    getComputedStyle(wrapper).overflowX === "auto"
      ? wrapper
      : group;
  if (strip.scrollWidth <= strip.clientWidth) return;

  const left = strip.getBoundingClientRect().left + strip.clientLeft;
  const right = left + strip.clientWidth;
  const bounds = button.getBoundingClientRect();
  if (bounds.left >= left && bounds.right <= right) return;

  // Scroll only this strip. The signed distance works in either direction.
  strip.scrollBy({
    left: (bounds.left + bounds.right - left - right) / 2,
    behavior: "instant",
  });
}
