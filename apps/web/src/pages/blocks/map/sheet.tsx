import { useRef, type PointerEvent } from "react";

/** Where the list stands on a narrow block: its search only, half the block, or nearly all of it. */
export type Stand = "peek" | "half" | "full";
const STANDS: readonly Stand[] = ["peek", "half", "full"];

/** The grip and the search under it. */
const PEEK = 86;
/** The row of the city and the types, and the credit under it, stay free above a full sheet. */
const ABOVE = 74;
/** A finger this much off its start, in px, drags; less is a tap. */
const SLACK = 5;
/** A flick this fast, in px per ms, goes on to the next stand. */
const FLICK = 0.4;

/** A stand's height in px, in a block this high. */
export function sheetHeight(stand: Stand, block: number): number {
  if (stand === "peek") return PEEK;
  return stand === "half"
    ? Math.round(block / 2)
    : Math.max(PEEK, block - ABOVE);
}

/** The stand a sheet let go at this height comes to rest at; `speed` is upwards. */
export function restingStand(
  height: number,
  speed: number,
  block: number,
): Stand {
  const away = (stand: Stand) => sheetHeight(stand, block) - height;
  if (speed > FLICK) return STANDS.find((stand) => away(stand) > 0) ?? "full";
  if (speed < -FLICK)
    return STANDS.findLast((stand) => away(stand) < 0) ?? "peek";
  return STANDS.reduce((nearest, stand) =>
    Math.abs(away(stand)) < Math.abs(away(nearest)) ? stand : nearest,
  );
}

/** The sheet's grip: drag it, tap it, or use the arrow keys. */
export function Grip({
  stand,
  block,
  onDrag,
  onStand,
}: {
  stand: Stand;
  /** The block's height in px. */
  block: number;
  /** The sheet's height under the finger. */
  onDrag: (height: number) => void;
  onStand: (stand: Stand) => void;
}) {
  const drag = useRef<{
    from: number;
    y: number;
    last: { y: number; at: number; speed: number };
    moved: boolean;
  } | null>(null);
  // The browser sends a click after a drag too.
  const dragged = useRef(false);
  const heightAt = (from: number, up: number) =>
    Math.min(sheetHeight("full", block), Math.max(PEEK, from + up));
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
          from: sheetHeight(stand, block),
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
