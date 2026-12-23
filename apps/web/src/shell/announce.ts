/*
 * A short message after an action, read out by screen readers. It stands apart
 * from the command menu, whose region shows it, so that a block of a page can
 * say one without bringing the menu and the navigation's requests with it.
 */
const NOTICE_MS = 4000;

let notice = "";
let noticeTimer: number | undefined;
const noticeListeners = new Set<() => void>();

export function subscribeNotice(listener: () => void) {
  noticeListeners.add(listener);
  return () => {
    noticeListeners.delete(listener);
  };
}

export const currentNotice = () => notice;

/** Shows a short message at the bottom of the screen and reads it out. */
export function announce(message: string) {
  notice = message;
  window.clearTimeout(noticeTimer);
  noticeTimer = window.setTimeout(() => {
    notice = "";
    for (const listener of noticeListeners) listener();
  }, NOTICE_MS);
  for (const listener of noticeListeners) listener();
}
