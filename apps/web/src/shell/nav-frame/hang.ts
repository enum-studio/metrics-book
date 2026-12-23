/*
 * A script that loops without an end freezes the tab in some browsers, and no
 * timer of ours runs then. So a note is kept while a drawing starts, and one
 * still there on a later load means that start never ended. A browser also closes
 * tabs on its own, so one such note costs one load of ours and the drawing is
 * tried again; two in a row and ours stands for a day
 * (docs/specs/2026-12-23-parts-and-templates.md, D4).
 */

/**
 * The browser's notes, one for each page load so that no tab clears another's,
 * each the script and when. The tab also keeps which note is its own while its
 * drawing starts, to know it at once when it is reloaded. `mb shell preview` reads
 * that the tab's key is gone to tell that a drawing has drawn (nav_preview.py).
 */
const KEY = "mb-nav-starting";
const OWN_NOTE = `${KEY}:${Math.random().toString(36).slice(2)}`;
/** The script, how many of its starts in a row never ended, and when. */
const HUNG = "mb-nav-hung";
/** A page that runs has drawn or given up well within this. */
const HUNG_AFTER_MS = 15_000;
const HANGS_BEFORE_WAITING = 2;
const WAITS_MS = 24 * 60 * 60 * 1000;

/** The notes of starts of this script that never ended. */
function unfinished(script: string): string[] {
  const reloaded = sessionStorage.getItem(KEY);
  const keys = Array.from({ length: localStorage.length }, (_, index) =>
    localStorage.key(index),
  );
  return keys.filter((key): key is string => {
    if (key === null || !key.startsWith(`${KEY}:`)) return false;
    const [noted, at] = (localStorage.getItem(key) ?? "").split(" ");
    return (
      noted === script &&
      // Another tab's fresh note may be a drawing that is starting right now.
      (key === reloaded || Date.now() - Number(at) > HUNG_AFTER_MS)
    );
  });
}

const startedAt = (key: string) =>
  Number((localStorage.getItem(key) ?? "").split(" ")[1]);

/** Counts what never ended into the run of hangs, and says whether ours stands. */
function judge(script: string): boolean {
  const [last, count, at] = (localStorage.getItem(HUNG) ?? "").split(" ");
  // A run lasts until a drawing runs; a day's wait ends one that reached it.
  const counted =
    last === script &&
    (Number(count) < HANGS_BEFORE_WAITING ||
      Date.now() - Number(at) < WAITS_MS);
  const inARow = counted ? Number(count) : 0;
  const left = unfinished(script);
  // A start from before the last hang counted is part of it: tabs closed at once.
  const again = left.some(
    (key) => startedAt(key) >= (counted ? Number(at) : 0),
  );
  for (const key of left) localStorage.removeItem(key);
  if (!again) return inARow >= HANGS_BEFORE_WAITING;
  localStorage.setItem(
    HUNG,
    `${script} ${String(inARow + 1)} ${String(Date.now())}`,
  );
  return true;
}

const judged = new Map<string, boolean>();

/** Whether ours stands for this script after hangs; asked once a load. */
export function hungBefore(script: string): boolean {
  let hung = judged.get(script);
  if (hung !== undefined) return hung;
  try {
    hung = judge(script);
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
    localStorage.setItem(OWN_NOTE, `${script} ${String(Date.now())}`);
    sessionStorage.setItem(KEY, OWN_NOTE);
  } catch {
    // Storage that is blocked or full keeps no note.
  }
}

function forget(...keys: string[]) {
  try {
    for (const key of keys) localStorage.removeItem(key);
    sessionStorage.removeItem(KEY);
  } catch {
    // Nothing was kept.
  }
}

/**
 * A drawing of this script is about to run. Call what this returns with "ran"
 * once it has drawn or was given up on, which ends a run of hangs, and without
 * when it is taken down; leaving the page or putting it away counts as that too,
 * since neither is a hang.
 */
export function noteStart(script: string): (outcome?: "ran") => void {
  note(script);
  const takenDown = () => {
    window.removeEventListener("pagehide", takenDown);
    document.removeEventListener("visibilitychange", takenDown);
    forget(OWN_NOTE);
  };
  window.addEventListener("pagehide", takenDown);
  document.addEventListener("visibilitychange", takenDown);
  return (outcome) => {
    takenDown();
    if (outcome === "ran") forget(HUNG);
  };
}

/** What a reload forgets, for a test that loads the page again. */
export function forgetJudgement() {
  judged.clear();
}
