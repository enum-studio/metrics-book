import {
  type RefObject,
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useTopLayer } from "../../../shell/hint";
import { TIP_QUIET_MS, type ShowTip, type TipShown } from "./tip";

/** How far the box stands from the pointer, and from a finger, which covers more. */
const GAP = 12;
const FINGER = 28;
/** How near the window's edge it may come. */
const EDGE = 8;
/** The longest a press on the box keeps it: past this a browser makes no tap of it. */
const HELD_MS = 1000;
/** How long after its click the box takes another: the second of a double click. */
const AGAIN_MS = 500;

const between = (value: number, least: number, most: number) =>
  Math.max(least, Math.min(value, most));

/**
 * Puts the box beside its spot, which is held to the drawing's frame: above and
 * to the right, or the other way where the window ends, and always whole in it.
 */
export function placeTip(
  element: HTMLElement,
  { x, y, touch }: Pick<TipShown, "x" | "y" | "touch">,
  frame: Pick<DOMRect, "left" | "top" | "width" | "height">,
) {
  const width = element.offsetWidth;
  const height = element.offsetHeight;
  const across = frame.left + between(x, 0, frame.width);
  const down = frame.top + between(y, 0, frame.height);
  const gap = touch ? FINGER : GAP;
  const right = across + gap;
  const left = touch
    ? across - width / 2
    : right + width <= window.innerWidth - EDGE
      ? right
      : across - gap - width;
  const above = down - gap - height;
  const top = above >= EDGE ? above : down + gap;
  const fit = (at: number, size: number, room: number) =>
    between(at, EDGE, Math.max(EDGE, room - size - EDGE));
  element.style.setProperty(
    "--pop-left",
    `${String(fit(left, width, window.innerWidth))}px`,
  );
  element.style.setProperty(
    "--pop-top",
    `${String(fit(top, height, window.innerHeight))}px`,
  );
}

const inWindow = (at: DOMRect) =>
  at.bottom > 0 &&
  at.right > 0 &&
  at.top < window.innerHeight &&
  at.left < window.innerWidth;

/**
 * The hover box of a drawing (`mb.tip`), which the page draws over everything,
 * so the edge of a low frame does not cut it. The script gives words and a spot,
 * and nothing else: the page draws them as its own tooltip, takes no focus for
 * them, and closes the box once the reader has left the drawing. A mouse over the
 * drawing passes through the box. A box shown for a finger or the keyboard takes
 * the tap on it, and a double one, and closes, so neither reaches what it covers.
 * It holds its own state, as a pointer moving over a drawing asks for a new box each
 * frame and nothing around it changes.
 *
 * A screen reader hears nothing here: the mark in the drawing has its own label.
 */
export function DrawingTip({
  show,
  outer,
  inner,
  where,
  allowed,
}: {
  show: RefObject<ShowTip | null>;
  /** The block's frame on the page, and the one inside it the script runs in. */
  outer: RefObject<HTMLIFrameElement | null>;
  inner: () => HTMLElement | undefined;
  /** Where the drawing stands on the page now; null once it is gone. */
  where: () => DOMRect | null;
  /** False in a view without a reader, and while a dialog waits for an answer. */
  allowed: () => boolean;
}) {
  const [tip, setTip] = useState<(TipShown & { through: boolean }) | null>(
    null,
  );
  const inside = useRef<() => boolean>(() => false);
  const quiet = useRef(Number.NEGATIVE_INFINITY);
  const held = useRef(false);
  const panel = useRef<HTMLSpanElement>(null);
  const nothing = useRef<HTMLElement>(null);
  const close = useCallback((escaped = false) => {
    if (escaped) quiet.current = performance.now() + TIP_QUIET_MS;
    if (!held.current) setTip(null);
  }, []);
  // Read as they are now, by listeners that stay while the box moves.
  const now = useRef({ inner, where, allowed });
  now.current = { inner, where, allowed };

  useImperativeHandle<ShowTip, ShowTip>(
    show,
    () =>
      (asked, reader, pointing = false) => {
        // Closed or moved under a finger, the tap would land on what it covers.
        if (held.current) return asked === null;
        const at = now.current.where();
        if (
          asked === null ||
          at === null ||
          !inWindow(at) ||
          !now.current.allowed() ||
          performance.now() < quiet.current ||
          !reader()
        ) {
          setTip(null);
          return asked === null;
        }
        inside.current = reader;
        setTip({ ...asked, through: pointing });
        return true;
      },
    [],
  );

  const open = tip !== null;
  const permitted = useCallback(() => now.current.allowed(), []);
  // It never takes the place of a hint or a card the reader has open.
  useTopLayer(
    open,
    close,
    { wrapper: nothing, anchor: nothing, panel },
    false,
    permitted,
    true,
  );
  useLayoutEffect(() => {
    const at = now.current.where();
    if (tip === null || panel.current === null) return;
    if (at === null) close();
    else placeTip(panel.current, tip, at);
  }, [tip, close]);
  useLayoutEffect(() => {
    if (!open) return;
    const gone = () => {
      close();
    };
    const left = (event: Event) => {
      // A finger that lifts leaves too, and its tap opened the box.
      if ((event as PointerEvent).pointerType !== "touch") close();
    };
    const moved = () => {
      if (!inside.current()) close();
    };
    // A dialog that opens is the reader's to answer, with nothing over it.
    const check = () => {
      if (!now.current.allowed()) close();
    };
    const dialogs = new MutationObserver(check);
    dialogs.observe(document.body, {
      subtree: true,
      attributes: true,
      attributeFilter: ["open"],
      childList: true,
    });
    check();
    // A press on the box is over a moment after its click, which goes no further:
    // the second click of a double one would land on what the box covers.
    const box = panel.current;
    let over: number | undefined;
    const release = () => {
      window.clearTimeout(over);
      held.current = false;
      close();
    };
    const holdFor = (ms: number) => {
      window.clearTimeout(over);
      held.current = true;
      over = window.setTimeout(release, ms);
    };
    const hold = () => {
      holdFor(HELD_MS);
    };
    const tapped = (event: Event) => {
      event.stopPropagation();
      holdFor(AGAIN_MS);
    };
    box?.addEventListener("pointerdown", hold);
    box?.addEventListener("pointercancel", release);
    box?.addEventListener("click", tapped);
    const frames = [outer.current, now.current.inner()];
    for (const frame of frames) frame?.addEventListener("pointerleave", left);
    window.addEventListener("scroll", gone, true);
    window.addEventListener("resize", gone);
    window.addEventListener("blur", moved);
    document.addEventListener("focusin", moved);
    return () => {
      window.clearTimeout(over);
      held.current = false;
      box?.removeEventListener("pointerdown", hold);
      box?.removeEventListener("pointercancel", release);
      box?.removeEventListener("click", tapped);
      dialogs.disconnect();
      for (const frame of frames)
        frame?.removeEventListener("pointerleave", left);
      window.removeEventListener("scroll", gone, true);
      window.removeEventListener("resize", gone);
      window.removeEventListener("blur", moved);
      document.removeEventListener("focusin", moved);
    };
  }, [open, close, outer]);

  if (tip === null) return null;
  return createPortal(
    <span
      ref={panel}
      popover="manual"
      aria-hidden="true"
      data-drawing-tip={tip.through ? "through" : ""}
      className="mb-tooltip hint-panel"
    >
      {tip.title !== "" && <span className="explained-title">{tip.title}</span>}
      {tip.rows.map(({ name, value, color }, index) => (
        <span key={index} className="drawing-tip-row">
          {color !== undefined && (
            <span
              className="drawing-tip-swatch"
              style={{ backgroundColor: color }}
            />
          )}
          <span className="drawing-tip-name">{name}</span>
          <span className="drawing-tip-value">{value}</span>
        </span>
      ))}
    </span>,
    outer.current?.closest("dialog[open]") ?? document.body,
  );
}
