import { useEffect, useRef, type PointerEvent, type RefObject } from "react";

/** Where the list stands on a narrow block: its search only, half the block, or nearly all of it. */
export type Stand = "peek" | "half" | "full";
const STANDS: readonly Stand[] = ["peek", "half", "full"];

/** The grip and the search under it. */
const PEEK = 86;
/** The row of the city and the types, and the credit under it, stay free above a full list. */
const ABOVE = 74;
/** An open point's page has the block to itself, short of a strip of map. */
const ABOVE_OPEN = 12;
/** A finger this much off its start, in px, drags; less is a tap. */
const SLACK = 5;
/** What follows a finger that landed. */
const TOUCHES = ["touchmove", "touchend", "touchcancel"] as const;
/** A flick this fast, in px per ms, goes on to the next stand. */
const FLICK = 0.4;

/** A stand's height in px, in a block this high, under the list or an open point. */
export function sheetHeight(stand: Stand, block: number, open = false): number {
  if (stand === "peek") return PEEK;
  return stand === "half"
    ? Math.round(block / 2)
    : Math.max(PEEK, block - (open ? ABOVE_OPEN : ABOVE));
}

/** The stand a sheet let go at this height comes to rest at; `speed` is upwards. */
export function restingStand(
  height: number,
  speed: number,
  block: number,
  open = false,
): Stand {
  const away = (stand: Stand) => sheetHeight(stand, block, open) - height;
  if (speed > FLICK) return STANDS.find((stand) => away(stand) > 0) ?? "full";
  if (speed < -FLICK)
    return STANDS.findLast((stand) => away(stand) < 0) ?? "peek";
  return STANDS.reduce((nearest, stand) =>
    Math.abs(away(stand)) < Math.abs(away(nearest)) ? stand : nearest,
  );
}

type SheetProps = {
  stand: Stand;
  /** The block's height in px. */
  block: number;
  /** A point's page stands in the sheet, not the list. */
  open: boolean;
  /** The sheet's height under the finger. */
  onDrag: (height: number) => void;
  onStand: (stand: Stand) => void;
};

/**
 * A finger on what the sheet holds moves the sheet first: up until it stands
 * full, and only then does what it holds scroll; down again once that is back
 * at its top. So there is one thing to scroll, as in a maps app.
 */
export function useSheetSwipe(
  panel: RefObject<HTMLElement | null>,
  on: boolean,
  props: SheetProps,
) {
  const latest = useRef(props);
  useEffect(() => {
    latest.current = props;
  });
  useEffect(() => {
    const element = panel.current;
    if (!on || element === null) return;
    let held: {
      x: number;
      y: number;
      target: Node | null;
      from: number;
      drags: boolean | undefined;
      last: { y: number; at: number; speed: number };
    } | null = null;
    const heightAt = (from: number, up: number) => {
      const { block, open } = latest.current;
      return Math.min(
        sheetHeight("full", block, open),
        Math.max(PEEK, from + up),
      );
    };
    /** Whether something between the finger and the sheet can scroll back up. */
    const scrolled = (target: EventTarget | null) => {
      for (
        let at = target instanceof Element ? target : null;
        at !== null && at !== element;
        at = at.parentElement
      )
        if (at.scrollTop > 0) return true;
      return false;
    };
    const end = (event: TouchEvent) => {
      const was = held;
      held = null;
      for (const type of TOUCHES)
        was?.target?.removeEventListener(type, orphaned);
      if (was?.drags !== true) return;
      const { stand, block, open, onStand } = latest.current;
      if (Math.abs(was.y - was.last.y) < SLACK) {
        onStand(stand);
        return;
      }
      const rested = event.timeStamp - was.last.at > 80;
      onStand(
        restingStand(
          heightAt(was.from, was.y - was.last.y),
          rested ? 0 : was.last.speed,
          block,
          open,
        ),
      );
    };
    // A touch stays with the element it began on. When a place's page arrives
    // under the finger, that element leaves the sheet, and its events no longer
    // reach it.
    const orphaned = (event: Event) => {
      if (!(event instanceof TouchEvent)) return;
      if (event.target instanceof Node && element.contains(event.target))
        return;
      if (event.type === "touchmove") move(event);
      else end(event);
    };
    const start = (event: TouchEvent) => {
      const [touch, second] = event.touches;
      const { target } = event;
      // A second finger ends a drag: the sheet comes to rest where it is.
      end(event);
      if (
        touch === undefined ||
        second !== undefined ||
        // The grip drags by itself, a slider keeps its finger, and what opens
        // over the page from here has a scroll of its own.
        (target instanceof Element &&
          target.closest(".city-grip, input[type=range], dialog, [popover]") !==
            null)
      )
        return;
      const { stand, block, open } = latest.current;
      const under = target instanceof Node ? target : null;
      for (const type of TOUCHES)
        under?.addEventListener(type, orphaned, { passive: false });
      held = {
        x: touch.clientX,
        y: touch.clientY,
        target: under,
        from: sheetHeight(stand, block, open),
        drags: undefined,
        last: { y: touch.clientY, at: event.timeStamp, speed: 0 },
      };
    };
    const move = (event: TouchEvent) => {
      const [touch] = event.touches;
      if (held === null || touch === undefined) return;
      const up = held.y - touch.clientY;
      if (held.drags === undefined) {
        const across = Math.abs(touch.clientX - held.x);
        if (up === 0 && across === 0) return;
        const { stand } = latest.current;
        held.drags =
          event.cancelable &&
          Math.abs(up) > across &&
          (up > 0
            ? stand !== "full"
            : stand !== "peek" && !scrolled(event.target));
      }
      if (!held.drags) return;
      event.preventDefault();
      const { last } = held;
      held.last = {
        y: touch.clientY,
        at: event.timeStamp,
        speed:
          (last.y - touch.clientY) / Math.max(1, event.timeStamp - last.at),
      };
      latest.current.onDrag(heightAt(held.from, up));
    };
    element.addEventListener("touchstart", start, { passive: true });
    element.addEventListener("touchmove", move, { passive: false });
    element.addEventListener("touchend", end);
    element.addEventListener("touchcancel", end);
    return () => {
      for (const type of TOUCHES)
        held?.target?.removeEventListener(type, orphaned);
      element.removeEventListener("touchstart", start);
      element.removeEventListener("touchmove", move);
      element.removeEventListener("touchend", end);
      element.removeEventListener("touchcancel", end);
    };
  }, [panel, on]);
}

/** The sheet's grip: drag it, tap it, or use the arrow keys. */
export function Grip({ stand, block, open, onDrag, onStand }: SheetProps) {
  const drag = useRef<{
    from: number;
    y: number;
    last: { y: number; at: number; speed: number };
    moved: boolean;
  } | null>(null);
  // The browser sends a click after a drag too.
  const dragged = useRef(false);
  const heightAt = (from: number, up: number) =>
    Math.min(sheetHeight("full", block, open), Math.max(PEEK, from + up));
  const release = (event: PointerEvent) => {
    const held = drag.current;
    drag.current = null;
    if (!held?.moved) return;
    dragged.current = true;
    const rested = event.timeStamp - held.last.at > 80;
    onStand(
      restingStand(
        heightAt(held.from, held.y - event.clientY),
        rested ? 0 : held.last.speed,
        block,
        open,
      ),
    );
  };
  return (
    <button
      type="button"
      className="city-grip"
      aria-label={stand === "peek" ? "Show the list" : "Hide the list"}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        dragged.current = false;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = {
          from: sheetHeight(stand, block, open),
          y: event.clientY,
          last: { y: event.clientY, at: event.timeStamp, speed: 0 },
          moved: false,
        };
      }}
      onPointerMove={(event) => {
        const held = drag.current;
        if (held === null) return;
        const up = held.y - event.clientY;
        if (!held.moved && Math.abs(up) < SLACK) return;
        held.moved = true;
        const { last } = held;
        held.last = {
          y: event.clientY,
          at: event.timeStamp,
          speed:
            (last.y - event.clientY) / Math.max(1, event.timeStamp - last.at),
        };
        onDrag(heightAt(held.from, up));
      }}
      onPointerUp={release}
      onPointerCancel={release}
      onClick={({ detail }) => {
        // A finger's drag sends no click, and the keyboard's click has no count.
        const after = dragged.current && detail > 0;
        dragged.current = false;
        if (!after) onStand(stand === "peek" ? "half" : "peek");
      }}
      onKeyDown={(event) => {
        const step =
          event.key === "ArrowUp" ? 1 : event.key === "ArrowDown" ? -1 : 0;
        const next = STANDS[STANDS.indexOf(stand) + step];
        if (step === 0) return;
        event.preventDefault();
        if (next !== undefined) onStand(next);
      }}
    />
  );
}
