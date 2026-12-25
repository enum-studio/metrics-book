/**
 * Whether a change of layout width would lose what a person is typing. A part
 * that stands elsewhere at another width is mounted again, empty, so the width
 * is held while one of its fields is in use or still holds what was typed.
 */
import type { FocusEvent, SyntheticEvent } from "react";

type Field = HTMLInputElement | HTMLTextAreaElement;

const FIELD = [
  "textarea",
  "input:not([type])",
  ...["text", "number", "email", "url"].map((type) => `input[type="${type}"]`),
].join();

/**
 * What a move would lose while it has the focus: a field, anything in a popover
 * or a sheet, and the button of an open menu.
 */
const LOST = [
  FIELD,
  // Open ones: a phone strip's closed menu is a plain box around the buttons.
  'dialog[open], dialog[open] *, [role="dialog"], [role="dialog"] *',
  '[aria-expanded="true"]',
].join();

/** What has had the focus in a part that moves, and the fields typed in. */
const used = new WeakSet<Element>();
const typed = new Set<Field>();

const elementOf = ({ target }: SyntheticEvent) =>
  target instanceof Element ? target : null;

/**
 * For the element around a part that can stand elsewhere at another width.
 * React brings the events of the part's popovers here too, though they are
 * drawn under `body`.
 */
export const movable = {
  onFocusCapture: (event: FocusEvent) => {
    const element = elementOf(event);
    if (element !== null) used.add(element);
  },
  onInputCapture: (event: SyntheticEvent) => {
    const element = elementOf(event);
    // Text the address keeps comes back with the part.
    if (element?.matches(FIELD) && !element.matches("[data-kept-in-address]"))
      typed.add(element as Field);
  },
};

export function typing() {
  const active = document.activeElement;
  if (active !== null && used.has(active) && active.matches(LOST)) return true;
  // One that is emptied or gone is forgotten.
  for (const field of typed)
    if (!field.isConnected || field.value === "") typed.delete(field);
  return typed.size > 0;
}

export const forgetTyping = () => {
  typed.clear();
};
