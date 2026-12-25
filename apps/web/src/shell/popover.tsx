import { X } from "lucide-react";
import {
  type FocusEvent,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
import { createPortal } from "react-dom";

/** Below this width a popover is a bottom sheet, as the prototype's phone layout. */
export const SHEET_QUERY = "(max-width: 639px)";
/** How far a sheet is pulled down before letting go closes it. */
const SWIPE_CLOSE = 80;
const GAP = 6;
const EDGE = 12;
/** The rows arrow keys move between: a choice button, or a checkbox in a row. */
const ROWS = "button.opt-row, a.opt-row, .opt-row input";
/** What Tab stops on inside the anchored panel. */
const FOCUSABLE =
  "a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex='-1'])";

/** Arrow keys move between the `.opt-row`s of a list, from a field above it too. */
export function moveBetweenRows(event: KeyboardEvent<HTMLElement>) {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>(ROWS)];
  if (rows.length === 0) return;
  event.preventDefault();
  const index = rows.findIndex((row) => row === document.activeElement);
  const next =
    event.key === "ArrowDown"
      ? (index + 1) % rows.length
      : (index - 1 + rows.length) % rows.length;
  rows[next]?.focus();
}

/**
 * A choice list or small panel opened from a control. At 640px and wider it is
 * a panel anchored under `anchor`; below that it is a modal bottom sheet with
 * 48px rows that a swipe down, a tap outside or Escape closes. Focus moves in on
 * open and back to the anchor on close; arrow keys move between `.opt-row`s.
 * Placement goes through the CSSOM, since the CSP refuses a style attribute.
 */
export function Popover({
  anchor,
  open,
  onClose,
  title,
  view,
  children,
}: {
  anchor: RefObject<HTMLElement | null>;
  open: boolean;
  onClose: () => void;
  title: string;
  /** Which content the panel shows; a change moves focus into the new content. */
  view?: string;
  children: ReactNode;
}) {
  const sheet = useMemo(
    () => open && window.matchMedia(SHEET_QUERY).matches,
    [open],
  );
  // Nothing outside an open dialog or a part of the page in full screen shows
  // over it, and what is outside a dialog takes no click.
  const host = useMemo(
    () =>
      (open &&
        ([...document.querySelectorAll("dialog[open]")].at(-1) ??
          document.querySelector("[data-fills-screen]"))) ||
      document.body,
    [open],
  );
  const titleId = useId();
  const panel = useRef<HTMLElement | null>(null);
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  }, [onClose]);

  useLayoutEffect(() => {
    const element = panel.current;
    if (!open || element === null) return;
    if (element instanceof HTMLDialogElement) {
      if (!element.open) element.showModal();
    } else place(element, anchor.current);
    const chosen = element.querySelector<HTMLElement>(
      ".pop-body [aria-pressed='true'], .pop-body input:checked",
    );
    const first = element.querySelector<HTMLElement>(
      ".pop-body input, .pop-body button, .pop-body a",
    );
    (chosen ?? first ?? element).focus({ preventScroll: true });
    const back = anchor.current;
    return () => {
      const active = document.activeElement;
      if (
        active === null ||
        active === document.body ||
        !active.isConnected ||
        element.contains(active)
      )
        back?.focus({ preventScroll: true });
    };
  }, [open, anchor, view]);

  useEffect(() => {
    const element = panel.current;
    if (!open || sheet || element === null) return;
    const follow = () => {
      place(element, anchor.current);
    };
    const outside = (event: globalThis.PointerEvent) => {
      if (
        event.target instanceof Node &&
        !element.contains(event.target) &&
        !anchor.current?.contains(event.target)
      )
        close.current();
    };
    // A glass surface around the anchor can come or go while the panel is open,
    // as the filter bar sticks or lets go; the panel's own glass follows it.
    const layers = new MutationObserver(follow);
    for (let node = anchor.current; node !== null; node = node.parentElement)
      layers.observe(node, {
        attributes: true,
        attributeFilter: ["data-material-layer"],
      });
    // A press inside a frame tells this document nothing but that it lost focus.
    const toFrame = () => {
      if (document.activeElement instanceof HTMLIFrameElement) close.current();
    };
    window.addEventListener("blur", toFrame);
    window.addEventListener("resize", follow);
    window.addEventListener("scroll", follow, true);
    document.addEventListener("pointerdown", outside);
    return () => {
      layers.disconnect();
      window.removeEventListener("blur", toFrame);
      window.removeEventListener("resize", follow);
      window.removeEventListener("scroll", follow, true);
      document.removeEventListener("pointerdown", outside);
    };
  }, [open, sheet, anchor]);

  const drag = useRef<{ start: number; distance: number } | null>(null);
  if (!open) return null;

  const keys = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === "Tab" && !sheet) {
      leave(event);
      return;
    }
    moveBetweenRows(event);
  };

  // The anchored panel renders under body, so Tab from its last row would
  // leave the document. Leaving it either way closes it on the anchor.
  const leave = (event: KeyboardEvent<HTMLElement>) => {
    const stops = [
      ...event.currentTarget.querySelectorAll<HTMLElement>(FOCUSABLE),
    ];
    const edge = event.shiftKey ? stops[0] : stops.at(-1);
    const active = document.activeElement;
    if (edge !== undefined && active !== edge && active !== event.currentTarget)
      return;
    event.preventDefault();
    anchor.current?.focus({ preventScroll: true });
    onClose();
  };
  const focusOut = (event: FocusEvent<HTMLElement>) => {
    const next = event.relatedTarget;
    if (
      next instanceof Node &&
      !event.currentTarget.contains(next) &&
      !anchor.current?.contains(next)
    )
      onClose();
  };

  const startDrag = (event: PointerEvent<HTMLElement>) => {
    if (event.target instanceof Element && event.target.closest("button"))
      return;
    const element = panel.current;
    if (element === null) return;
    drag.current = { start: event.clientY, distance: 0 };
    element.setPointerCapture(event.pointerId);
    element.dataset.dragging = "";
  };
  const moveDrag = (event: PointerEvent<HTMLElement>) => {
    const state = drag.current;
    if (state === null) return;
    state.distance = Math.max(0, event.clientY - state.start);
    event.currentTarget.style.setProperty(
      "--pop-drag",
      `${String(state.distance)}px`,
    );
  };
  const endDrag = (event: PointerEvent<HTMLElement>) => {
    const state = drag.current;
    if (state === null) return;
    drag.current = null;
    delete event.currentTarget.dataset.dragging;
    event.currentTarget.style.removeProperty("--pop-drag");
    if (state.distance > SWIPE_CLOSE) onClose();
  };

  const head = (
    <div className="pop-head" data-pop-head>
      <span id={titleId}>{title}</span>
      {sheet && (
        <button
          type="button"
          className="icon-button pop-x"
          aria-label="Close"
          onClick={onClose}
        >
          <X size={18} aria-hidden="true" />
        </button>
      )}
    </div>
  );
  const body = <div className="pop-body">{children}</div>;

  // Both render under body, or over what fills the screen, so no sticky or
  // stacking ancestor traps the panel.
  if (sheet)
    return createPortal(
      <dialog
        ref={(element) => {
          panel.current = element;
        }}
        className="pop"
        data-sheet=""
        data-mb-sealed=""
        aria-labelledby={titleId}
        onKeyDown={keys}
        onCancel={(event) => {
          event.preventDefault();
          onClose();
        }}
        onClick={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
        onPointerDown={(event) => {
          if (
            event.target instanceof Element &&
            event.target.closest("[data-pop-grab], [data-pop-head]")
          )
            startDrag(event);
        }}
        onPointerMove={moveDrag}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        <div className="pop-grab" data-pop-grab aria-hidden="true" />
        {head}
        {body}
      </dialog>,
      document.body,
    );

  return createPortal(
    <div
      ref={(element) => {
        panel.current = element;
      }}
      role="dialog"
      aria-labelledby={titleId}
      tabIndex={-1}
      className="pop"
      data-panel=""
      data-mb-sealed=""
      onKeyDown={keys}
      onBlur={focusOut}
    >
      {head}
      {body}
    </div>,
    host,
  );
}

/**
 * Under the anchor, or above it when there is no room below, inside the
 * viewport: the element's CSS reads --pop-left and --pop-top.
 */
export function placeUnder(
  element: HTMLElement,
  anchor: HTMLElement | null,
  /** Over the anchor where there is room, so what stands under it stays in view. */
  over = false,
) {
  if (anchor === null) return;
  const box = anchor.getBoundingClientRect();
  const width = element.offsetWidth;
  const height = element.offsetHeight;
  const left = Math.max(
    EDGE,
    Math.min(box.left, window.innerWidth - width - EDGE),
  );
  const below = box.bottom + GAP;
  const above = box.top - height - GAP;
  const top =
    above > EDGE && (over || below + height > window.innerHeight - EDGE)
      ? above
      : below;
  element.style.setProperty("--pop-left", `${String(left)}px`);
  element.style.setProperty("--pop-top", `${String(top)}px`);
}

function place(element: HTMLElement, anchor: HTMLElement | null) {
  if (anchor === null) return;
  placeUnder(element, anchor);
  // Only the outermost floating thing is glass (K10): a panel opened from a glass
  // surface, such as the stuck filter bar, is solid. material.css draws the rest.
  if (anchor.closest("[data-material-layer]") === null)
    element.setAttribute("data-material-layer", "panel");
  else element.removeAttribute("data-material-layer");
}
