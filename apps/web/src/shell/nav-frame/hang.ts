/*
 * A script that loops without an end freezes the tab in some browsers, and no
 * timer of ours runs then. So a note is kept while a drawing starts, and one
 * still there on the next load means that start never ended: ours is drawn until
 * the script changes (docs/specs/2026-12-23-parts-and-templates.md, D4).
 */

/**
 * Kept twice. The tab's own note is read when that tab is reloaded. The
 * browser's carries when, for a new tab: another may be starting right now.
 */
const KEY = "mb-nav-starting";
/** A page that runs has drawn or given up well within this. */
const HUNG_AFTER_MS = 15_000;

type Note = { script: string; at: number };

function noted(): Note | null {
  const text = localStorage.getItem(KEY);
  if (text === null) return null;
  const [script = "", at = ""] = text.split(" ");
  return { script, at: Number(at) };
}

const judged = new Map<string, boolean>();

/** Whether the last start of this script hung; asked once a load. */
export function hungBefore(script: string): boolean {
  let hung = judged.get(script);
  if (hung !== undefined) return hung;
  try {
    const note = noted();
    hung =
      sessionStorage.getItem(KEY) === script ||
      (note?.script === script && Date.now() - note.at > HUNG_AFTER_MS);
  } catch {
    // Storage that is blocked keeps no note.
    hung = false;
  }
  judged.set(script, hung);
  return hung;
}

function note(script: string) {
  if (document.hidden) return;
  try {
    sessionStorage.setItem(KEY, script);
    // The first start's time stands, so reloading does not put it off.
    if (noted()?.script !== script)
      localStorage.setItem(KEY, `${script} ${String(Date.now())}`);
  } catch {
    // Storage that is blocked or full keeps no note.
  }
}

function forget() {
  try {
    sessionStorage.removeItem(KEY);
    localStorage.removeItem(KEY);
  } catch {
    // Nothing was kept.
  }
}

/**
 * A drawing of this script is about to run. Call what this returns once it has
 * drawn, was given up on or is taken down; leaving the page or putting it away
 * counts too, since neither is a hang.
 */
export function noteStart(script: string): () => void {
  note(script);
  const end = () => {
    window.removeEventListener("pagehide", end);
    document.removeEventListener("visibilitychange", end);
    forget();
  };
  window.addEventListener("pagehide", end);
  document.addEventListener("visibilitychange", end);
  return end;
}

/** What a reload forgets, for a test that loads the page again. */
export function forgetJudgement() {
  judged.clear();
}
