import { failed } from "../api/client";

/**
 * The page's definition the HTML carried (apps/api/src/spa/page-inline.ts):
 * the API's answer to the app's own request for it, asked for the person
 * while the HTML was sent. Taken once, by the page the document opened at,
 * so a later ask, or another page, asks the API as always.
 */
export const PAGE_INLINE_ID = "mb-page";

/** The carried answer for `path`, or undefined when there is none to take. */
export function takeInlineDefinition(
  path: string,
): { answer: unknown } | { error: Error } | undefined {
  const block =
    typeof document === "undefined"
      ? null
      : document.getElementById(PAGE_INLINE_ID);
  if (block === null) return undefined;
  let inline: unknown;
  try {
    inline = JSON.parse(block.textContent);
  } catch {
    block.remove();
    return undefined;
  }
  if (
    typeof inline !== "object" ||
    inline === null ||
    Reflect.get(inline, "path") !== path
  )
    return undefined;
  block.remove();
  const status: unknown = Reflect.get(inline, "status");
  const answer: unknown = Reflect.get(inline, "answer");
  if (typeof status !== "number") return undefined;
  return status === 200 ? { answer } : { error: failed(status, answer) };
}
