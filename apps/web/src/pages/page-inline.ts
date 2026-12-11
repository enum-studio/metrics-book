import { failed } from "../api/client";

/**
 * The page's definition the HTML carried (apps/api/src/spa/page-inline.ts):
 * the API's answer to the app's own request for it, asked for the person
 * while the HTML was sent. Read out of the document at the first ask, so no
 * element a page draws later can stand in for it, and given only to the page
 * the browser is still at, once: a later ask, or another page, asks the API.
 */
export const PAGE_INLINE_ID = "mb-page";

type Carried = { path: string; status: number; answer: unknown };
let carried: Carried | null = null;
let read = false;

function readCarried(): Carried | null {
  if (typeof document === "undefined") return null;
  const block = document.getElementById(PAGE_INLINE_ID);
  if (block === null) return null;
  block.remove();
  try {
    const inline: unknown = JSON.parse(block.textContent);
    if (
      typeof inline !== "object" ||
      inline === null ||
      !("path" in inline) ||
      typeof inline.path !== "string" ||
      !("status" in inline) ||
      typeof inline.status !== "number"
    )
      return null;
    return {
      path: inline.path,
      status: inline.status,
      answer: "answer" in inline ? inline.answer : undefined,
    };
  } catch {
    return null;
  }
}

/** The page the browser is at, decoded as the api decoded it for the block. */
function openPath(): string {
  const at = location.pathname.slice("/pages/".length);
  try {
    return decodeURIComponent(at);
  } catch {
    return at;
  }
}

/** The carried answer for `path`, or undefined when there is none to take. */
export function takeInlineDefinition(
  path: string,
): { answer: unknown } | { error: Error } | undefined {
  if (!read) {
    read = true;
    carried = readCarried();
  }
  if (carried === null || carried.path !== path || openPath() !== path)
    return undefined;
  const { status, answer } = carried;
  carried = null;
  return status === 200 ? { answer } : { error: failed(status, answer) };
}

/** For tests: forget what was read, as a new document would. */
export function forgetInlineDefinition() {
  carried = null;
  read = false;
}
