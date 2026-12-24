import { useLocation } from "@tanstack/react-router";
import { useEffect } from "react";
import { arrived, hold, READERS } from "../shell/left-place";
import "./arrival.css";

// A link may name a block of a page, `#block=<section>.<block>-<key>`. The page
// scrolls there once it is laid out, marks the block and gives it the focus.
// Whatever the reader does ends it, so it never pulls a page from under them.

const ADDRESS = /^block=(\d+)\.(\d+)-([0-9a-f]{12})$/u;
/** Room left above the block: enough for its section's heading under the top bar. */
const HEAD_ROOM = 112;
/** The page is laid out once nothing has moved for this long. */
const LAID_OUT_MS = 300;
/** It goes this long after the block is there, however much still moves. */
const LAY_OUT_LIMIT_MS = 3_000;
/** A block that is not there by now is not going to be. */
const GIVE_UP_MS = 10_000;
/** A smooth scroll that never says it ended. */
const SCROLL_MS = 1_500;
const MARK_MS = 3_000;

/**
 * Where the addressed block is now: at its old place when the key is still
 * there, else the first place with the key, else null.
 */
export function blockPlace(
  keys: readonly (readonly string[])[],
  hash: string,
): string | null {
  const [, section, block, key] = ADDRESS.exec(hash) ?? [];
  if (section === undefined || block === undefined || key === undefined)
    return null;
  if (keys[Number(section)]?.[Number(block)] === key)
    return `${section}.${block}`;
  for (const [at, row] of keys.entries()) {
    const found = row.indexOf(key);
    if (found >= 0) return `${String(at)}.${String(found)}`;
  }
  return null;
}

/** Arrives at the block the address names, once for each visit. */
export function useBlockArrival(
  keys: readonly (readonly string[])[] | undefined,
) {
  const hash = useLocation({ select: (location) => location.hash });
  const entry = useLocation({
    select: (location) => location.state.__TSR_key,
  });
  const place = keys === undefined ? null : blockPlace(keys, hash);
  useEffect(() => {
    if (place === null || entry === undefined || arrived.has(entry)) return;
    return arrive(place, () => arrived.add(entry));
  }, [place, entry]);
}

/** Goes to the block at `place`. Returns how to give it up. */
function arrive(place: string, onArrive: () => void): () => void {
  const find = () =>
    document.querySelector<HTMLElement>(`main [data-block-id="${place}"]`);
  const listening = new AbortController();
  let quiet: ReturnType<typeof setTimeout> | undefined;
  let latest: ReturnType<typeof setTimeout> | undefined;
  let letGo: (() => void) | undefined;

  const wait = () => {
    if (find() === null) return;
    latest ??= setTimeout(go, LAY_OUT_LIMIT_MS);
    clearTimeout(quiet);
    quiet = setTimeout(go, LAID_OUT_MS);
  };
  const sizes = new ResizeObserver(wait);
  const arrivals = new MutationObserver(wait);
  const stopWaiting = () => {
    sizes.disconnect();
    arrivals.disconnect();
    clearTimeout(quiet);
    clearTimeout(latest);
  };
  const giveUp = () => {
    stopWaiting();
    clearTimeout(limit);
    listening.abort();
    letGo?.();
  };
  const limit = setTimeout(giveUp, GIVE_UP_MS);

  function go() {
    stopWaiting();
    clearTimeout(limit);
    const block = find();
    if (block === null) return;
    onArrive();
    // Before it is measured: a block of key numbers has a box only once marked.
    mark(block);
    const aim = () =>
      block.getBoundingClientRect().top + window.scrollY - HEAD_ROOM;
    const lowest = () =>
      document.documentElement.scrollHeight - window.innerHeight;
    const near = (a: number, b: number) => Math.abs(a - b) <= 2;
    let aimed = aim();
    let left = Math.max(0, Math.min(aimed, lowest()));
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    window.scrollTo({ top: left, behavior: still ? "instant" : "smooth" });

    const follow = () => {
      clearTimeout(quiet);
      removeEventListener("scrollend", follow);
      letGo = hold(
        () => {
          const now = aim();
          const at = window.scrollY;
          // Blocks arriving above move the block, and the browser may move the
          // screen with it. Any other move is the reader's, who keeps it.
          if (
            !near(at, left) &&
            !near(at - left, now - aimed) &&
            !near(at, lowest())
          ) {
            giveUp();
            return true;
          }
          aimed = now;
          left = Math.max(0, Math.min(now, lowest()));
          if (!near(at, left))
            window.scrollTo({ top: left, behavior: "instant" });
          return near(window.scrollY, left);
        },
        true,
        true,
      );
    };
    if (still) follow();
    else {
      addEventListener("scrollend", follow, { signal: listening.signal });
      quiet = setTimeout(follow, SCROLL_MS);
    }
  }

  for (const event of READERS)
    addEventListener(event, giveUp, {
      capture: true,
      passive: true,
      signal: listening.signal,
    });
  sizes.observe(document.body);
  arrivals.observe(document.body, { childList: true, subtree: true });
  wait();
  return giveUp;
}

/** Marks the block for a moment and moves the focus, and its name, to it. */
function mark(block: HTMLElement) {
  const name = (
    block.querySelector("[data-block-title]") ??
    block.closest("section")?.querySelector("h2")
  )?.textContent.trim();
  block.setAttribute("role", "group");
  if (name) block.setAttribute("aria-label", name);
  block.setAttribute("data-arrived", "");
  setTimeout(() => {
    block.removeAttribute("data-arrived");
  }, MARK_MS);
  block.focus({ preventScroll: true });
}
