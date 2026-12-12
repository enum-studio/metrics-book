/**
 * Draws a screen's charts one at a time after the browser has painted, so the
 * figures and tables around them show first. A chart in or near the view
 * draws first, each in its own task; the rest draw in idle time, or as soon
 * as they come near the view. Drawing every chart in the render that mounts
 * them held a page's first figure back by the whole set's drawing time.
 *
 * Without IntersectionObserver, as in a test's DOM, a chart draws at once.
 */

/** How far outside the view a chart counts as near it. */
const NEAR = "200px";
/** The longest a chart out of view waits for idle time. */
const IDLE_WAIT_MS = 1000;

type Waiting = {
  element: Element;
  draw: () => void;
  /** Unknown until the observer has first reported where it is. */
  near: boolean | null;
};

const waiting = new Set<Waiting>();
let observer: IntersectionObserver | undefined;
let pumping = false;
let idling = false;

/** Queues `draw` for `element`; returns a cancel for a chart that goes first. */
export function drawWhenSeen(element: Element, draw: () => void): () => void {
  if (typeof IntersectionObserver === "undefined") {
    draw();
    return () => undefined;
  }
  const entry: Waiting = { element, draw, near: null };
  waiting.add(entry);
  observer ??= new IntersectionObserver(seen, { rootMargin: `${NEAR} 0px` });
  observer.observe(element);
  return () => {
    forget(entry);
  };
}

function seen(records: IntersectionObserverEntry[]) {
  for (const record of records)
    for (const entry of waiting)
      if (entry.element === record.target) entry.near = record.isIntersecting;
  pump();
}

function forget(entry: Waiting) {
  waiting.delete(entry);
  observer?.unobserve(entry.element);
}

function take(entry: Waiting) {
  forget(entry);
  entry.draw();
}

/** The most drawing one task does before it lets the browser paint and answer. */
const SLICE_MS = 40;

/**
 * Draws the charts near the view after the next paint: as many as fit in one
 * slice, then the rest in the tasks after it, so the page's settled time pays
 * for the drawing and not for a frame between every chart.
 */
function pump() {
  if (pumping) return;
  pumping = true;
  requestAnimationFrame(() => {
    // A frame's callbacks run before its paint; a task after them runs after it.
    setTimeout(drawNear, 0);
  });
}

function drawNear() {
  const start = performance.now();
  for (;;) {
    const near = [...waiting].find((entry) => entry.near === true);
    if (near === undefined) break;
    if (performance.now() - start >= SLICE_MS) {
      setTimeout(drawNear, 0);
      return;
    }
    take(near);
  }
  pumping = false;
  // The rest only once every chart's place is known: one not yet reported
  // may be in view.
  if (waiting.size > 0 && [...waiting].every((entry) => entry.near === false))
    idle();
}

/** Draws the charts out of view in idle time, as many as the idle time holds. */
function idle() {
  if (idling) return;
  idling = true;
  const next = (deadline?: IdleDeadline) => {
    idling = false;
    for (;;) {
      if ([...waiting].some((entry) => entry.near === true)) {
        pump();
        return;
      }
      const far = [...waiting].find((entry) => entry.near === false);
      if (far === undefined) return;
      take(far);
      if (deadline === undefined || deadline.timeRemaining() <= 0) break;
    }
    if (waiting.size > 0) idle();
  };
  if (typeof requestIdleCallback === "function")
    requestIdleCallback(next, { timeout: IDLE_WAIT_MS });
  else setTimeout(next, 50);
}
