/**
 * Whether a change of layout width would lose what a person is typing. A part
 * that moves between widths is mounted again, empty, so the width is held
 * while a field is in use or still holds what was typed in it.
 */
type Field = HTMLInputElement | HTMLTextAreaElement;

const FIELD = [
  "textarea",
  "input:not([type])",
  ...["text", "number", "email", "url"].map((type) => `input[type="${type}"]`),
].join();

/** The fields typed in; one that is emptied or gone is forgotten. */
const typed = new Set<Field>();

export const noteTyping = ({ target }: Event) => {
  if (target instanceof Element && target.matches(FIELD))
    typed.add(target as Field);
};

export function typing() {
  if (document.activeElement?.matches(FIELD) === true) return true;
  for (const field of typed)
    if (!field.isConnected || field.value === "") typed.delete(field);
  return typed.size > 0;
}
