import type { ShellApp } from "./contract";

/*
 * The page's own policy names the apps it may frame, and it is fixed when the
 * document loads (D11), while the menu is read again as the person works. An
 * app they were given since then is in the menu and blocked by the policy
 * until the document is loaded again.
 */

/** The apps this tab has loaded its document again for, each with its version. */
const RELOADED_KEY = "metrics-book:app-reloads";

const originOf = (address: string) => {
  try {
    return new URL(address).origin;
  } catch {
    return undefined;
  }
};

/** Whether the policy of this document blocked a frame from this origin. */
export const framesBlocked = (
  event: Pick<
    SecurityPolicyViolationEvent,
    "blockedURI" | "disposition" | "effectiveDirective"
  >,
  origin: string,
) =>
  event.disposition === "enforce" &&
  event.effectiveDirective === "frame-src" &&
  originOf(event.blockedURI) === origin;

/**
 * Loads the document again, once in this tab for one origin and version, and
 * answers whether it does. An app that opened is not forgotten here: it could
 * send its frame to an address that is blocked, and that would never end.
 */
export function reloadOnce({
  origin,
  version,
}: Pick<ShellApp, "origin" | "version">): boolean {
  const mark = `${origin} ${version}`;
  try {
    const before = sessionStorage.getItem(RELOADED_KEY)?.split("\n") ?? [];
    if (before.includes(mark)) return false;
    sessionStorage.setItem(RELOADED_KEY, [...before, mark].join("\n"));
  } catch {
    // Nothing to remember it by, so it could not stop at one.
    return false;
  }
  location.reload();
  return true;
}
