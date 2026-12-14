import { failed } from "../api/client";
import { hearReader } from "../api/reader";

/**
 * The page's definition the HTML carried (apps/api/src/spa/page-inline.ts):
 * the API's answer to the app's own request for it, asked for the person
 * while the HTML was sent. Read once, so no element a page draws later can
 * stand in for it, and given only to the page the browser is still at,
 * once: a later ask, or another page, asks the API. The block stays in the
 * document: the boot script reads it too, and may come second (boot.ts).
 *
 * The app's script is async (vite.config.ts), so it can run while the
 * document is still arriving: the block follows the app's scripts in the
 * HTML and comes when the definition is ready. An ask for the open page then
 * waits for the document. The block is taken only as a direct child of
 * <body>, where the parser puts it, never from inside what the app draws.
 */
export const PAGE_INLINE_ID = "mb-page";

type Carried = {
  path: string;
  status: number;
  answer: unknown;
  reader: string | null;
};
let carried: Carried | null = null;
let read: Promise<void> | null = null;

/** The parser's data block: a JSON script that is a child of <body> itself. */
function carriedBlock(): Element | null {
  for (const child of document.body.children)
    if (
      child.id === PAGE_INLINE_ID &&
      child.tagName === "SCRIPT" &&
      child.getAttribute("type") === "application/json"
    )
      return child;
  return null;
}

function readCarried(): Carried | null {
  const block = carriedBlock();
  if (block === null) return null;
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
      reader:
        "reader" in inline && typeof inline.reader === "string"
          ? inline.reader
          : null,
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

/** Reads the block once, after the document has arrived. */
function readOnce(): Promise<void> {
  read ??= new Promise<void>((resolve) => {
    const take = () => {
      carried = readCarried();
      resolve();
    };
    if (document.readyState === "loading")
      document.addEventListener("DOMContentLoaded", take, { once: true });
    else take();
  });
  return read;
}

/** The carried answer for `path`, or undefined when there is none to take. */
export async function takeInlineDefinition(
  path: string,
): Promise<{ answer: unknown } | { error: Error } | undefined> {
  if (typeof document === "undefined") return undefined;
  // Another page's ask never waits; once the document is in, it still takes
  // the block out, so nothing drawn later can stand in for it.
  if (openPath() !== path) {
    if (document.readyState !== "loading") void readOnce();
    return undefined;
  }
  await readOnce();
  if (carried === null || carried.path !== path || openPath() !== path)
    return undefined;
  const { status, answer, reader } = carried;
  carried = null;
  // Heard before the answer is drawn, as an answer's header is (reader.ts).
  hearReader(reader);
  return status === 200 ? { answer } : { error: failed(status, answer) };
}

/** For tests: forget what was read, as a new document would. */
export function forgetInlineDefinition() {
  carried = null;
  read = null;
}
