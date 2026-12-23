/*
 * A script that loops without an end freezes the tab in some browsers, and no
 * timer of ours runs then. So a note is kept while a drawing starts, and one
 * still there on the next load means that start never ended: ours is drawn until
 * the script changes (docs/specs/2026-12-23-parts-and-templates.md, D4).
 */

/**
 * Kept twice. The tab's own note is read when that tab is reloaded. The
 * browser's carries when, for a new tab: another may be starting right now. Each
 * page load writes its own, so no tab clears the note of one that hangs.
 */
const KEY = "mb-nav-starting";
const OWN_NOTE = `${KEY}:${Math.random().toString(36).slice(2)}`;
/** A page that runs has drawn or given up well within this. */
const HUNG_AFTER_MS = 15_000;

/** Whether a start of this script has stood unfinished for too long anywhere. */
function leftHanging(script: string): boolean {
  const keys = Array.from({ length: localStorage.length }, (_, index) =>
    localStorage.key(index),
  );
  return keys.some((key) => {
    if (key === null || !key.startsWith(`${KEY}:`)) return false;
    const [noted, at] = (localStorage.getItem(key) ?? "").split(" ");
    return noted === script && Date.now() - Number(at) > HUNG_AFTER_MS;
  });
}

const judged = new Map<string, boolean>();

/** Whether the last start of this script hung; asked once a load. */
export function hungBefore(script: string): boolean {
  let hung = judged.get(script);
  if (hung !== undefined) return hung;
  try {
    hung = sessionStorage.getItem(KEY) === script || leftHanging(script);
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
    localStorage.setItem(OWN_NOTE, `${script} ${String(Date.now())}`);
  } catch {
    // Storage that is blocked or full keeps no note.
  }
}

function forget() {
  try {
    sessionStorage.removeItem(KEY);
    localStorage.removeItem(OWN_NOTE);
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
