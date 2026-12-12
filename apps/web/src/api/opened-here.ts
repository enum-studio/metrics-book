/**
 * Sent on every request of a document the person opened themself, which the
 * api marks `data-opened-here` on its `<html>`: its answers may then be
 * compressed. A document another site opened sends none, and what it stores
 * is not read back by one the person opened (apps/api/src/http/compression.ts).
 */
export const OPENED_HERE_HEADER = "x-opened-here";

/** Whether the api marked this document as one the person opened. */
export function openedHere(): boolean {
  return (
    typeof document !== "undefined" &&
    document.documentElement.hasAttribute("data-opened-here")
  );
}
