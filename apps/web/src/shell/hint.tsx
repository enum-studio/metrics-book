import { CircleHelp } from "lucide-react";
import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { placeUnder } from "./popover";
import "./hint.css";

/** How long the pointer may take from the button to the text, and back. */
const LEAVE_MS = 150;

/** Closes the hint that is open, so one shows at a time. */
let closeShown: (() => void) | null = null;

/**
 * Keeps an open text under what it explains, in the browser's top layer, and
 * closes it on Escape, on a press anywhere else and when another one opens.
 */
export function useTopLayer(
  open: boolean,
  close: (back?: boolean) => void,
  {
    wrapper,
    anchor,
    panel,
  }: Record<"wrapper" | "anchor" | "panel", RefObject<HTMLElement | null>>,
  over = false,
  allowed?: () => boolean,
  /** Opened at another origin's word: it does not take the place of one that is open. */
  yields = false,
) {
  // Read when the text is about to be shown, not when the hook is called.
  const permit = useRef(allowed);
  permit.current = allowed;
  useLayoutEffect(() => {
    const element = panel.current;
    if (!open || element === null) return;
    // Where a modal dialog stands that it may not cover, it is not shown at all:
    // two things in the top layer stand in the order they were shown.
    if (permit.current !== undefined && !permit.current()) {
      close();
      return;
    }
    if (closeShown !== close) {
      if (yields && closeShown !== null) {
        close();
        return;
      }
      closeShown?.();
    }
    closeShown = close;
    // The top layer keeps the text after its button in the document, so Tab
    // reaches its links, and lets no ancestor clip it.
    if ("showPopover" in element) element.showPopover();
    const follow = () => {
      placeUnder(element, anchor.current, over);
    };
    follow();
    // Text that arrives late, such as a link's label, changes its size.
    const resized =
      "ResizeObserver" in window ? new ResizeObserver(follow) : undefined;
    resized?.observe(element);
    // The text may stand outside its wrapper (a card in the body, away from a
    // heading's button): a press in it is no press elsewhere.
    const outside = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        wrapper.current?.contains(event.target) !== true &&
        !element.contains(event.target)
      )
        close();
    };
    // Before a sheet or a drawer around it hears the key: Escape closes the
    // innermost thing first.
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close(true);
    };
    // A press inside a frame tells this document nothing but that it lost focus.
    const toFrame = () => {
      if (document.activeElement instanceof HTMLIFrameElement) close();
    };
    window.addEventListener("blur", toFrame);
    window.addEventListener("resize", follow);
    window.addEventListener("scroll", follow, true);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape, true);
    return () => {
      if (closeShown === close) closeShown = null;
      resized?.disconnect();
      window.removeEventListener("blur", toFrame);
      window.removeEventListener("resize", follow);
      window.removeEventListener("scroll", follow, true);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape, true);
    };
  }, [open, close, wrapper, anchor, panel, over, yields]);
}

/**
 * One to three sentences, and the same words for screen readers. Links are
 * fine: the keyboard reaches them after the button. Children that are not one
 * string, two pieces of text too, say their words in `description`, or null
 * where `about` already says them all.
 */
type Words =
  | { children: string; description?: string }
  | { children: ReactNode; description: string | null };

/**
 * A short explanation behind a small (?) beside a title, a column's name or
 * a value. It opens on hover, on keyboard focus and on a click or tap, and
 * closes on Escape, on a second click and on a press anywhere else. A click
 * keeps it open when the pointer leaves. Put it after the heading or the
 * toggle it explains, never inside, so its text joins neither's name.
 *
 * With `action` it stands where a button the reader cannot use would: the
 * button's words, drawn disabled, and the text says why. It stays in the tab
 * order, so the reason reaches the keyboard and a finger too.
 *
 * With `icon` it is a mark that says something of the figure it stands beside,
 * and `about` is the whole of what it says.
 */
export function Hint({
  about,
  action,
  icon,
  tabIndex,
  children,
  description,
}: Words & {
  /** What it explains, such as the title it stands beside: the button is "About <about>". */
  about: string;
  /** The words of the button this stands in for; `about` is then its whole name. */
  action?: string;
  /** Drawn in place of the (?); `about` is then the button's whole name. */
  icon?: ReactNode;
  /** -1 where the text repeats what a screen reader already has elsewhere. */
  tabIndex?: number;
}) {
  const [open, setOpen] = useState(false);
  /** A click keeps it open; hover and focus only show it while they last. */
  const pinned = useRef(false);
  /** The press that is about to focus the button, which its click answers. */
  const pressing = useRef(false);
  /** The keyboard is on the button or in the text, so the pointer does not close it. */
  const keyboard = useRef(false);
  /** The button kept its focus when the window lost it: coming back opens nothing. */
  const away = useRef(false);
  const leaving = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const wrapper = useRef<HTMLSpanElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLSpanElement>(null);
  const id = useId();
  const words =
    description ?? (typeof children === "string" ? children : undefined);

  const close = useCallback(() => {
    clearTimeout(leaving.current);
    pinned.current = false;
    // Focus in the text goes back to the button, not lost with the text.
    if (panel.current?.contains(document.activeElement) === true) {
      pressing.current = true;
      button.current?.focus({ preventScroll: true });
      pressing.current = false;
    }
    // Last: moving the focus above can read as the keyboard arriving.
    keyboard.current = false;
    setOpen(false);
  }, []);
  const show = () => {
    clearTimeout(leaving.current);
    setOpen(true);
  };
  useEffect(
    () => () => {
      clearTimeout(leaving.current);
    },
    [],
  );

  useTopLayer(open, close, { wrapper, anchor: button, panel });

  return (
    <span
      ref={wrapper}
      className="hint"
      onPointerEnter={(event) => {
        // A finger has no hover: its tap is the click.
        if (event.pointerType === "mouse") show();
      }}
      onPointerLeave={(event) => {
        pressing.current = false;
        if (
          event.pointerType !== "mouse" ||
          pinned.current ||
          keyboard.current ||
          panel.current?.contains(document.activeElement) === true
        )
          return;
        clearTimeout(leaving.current);
        leaving.current = setTimeout(close, LEAVE_MS);
      }}
      onBlur={(event) => {
        const next = event.relatedTarget;
        pressing.current = false;
        away.current =
          next === null && document.activeElement === button.current;
        if (away.current) return;
        if (next instanceof Node && event.currentTarget.contains(next)) return;
        keyboard.current = false;
        // No next element is another window or a press, which closes it itself.
        if (next instanceof Node) {
          clearTimeout(leaving.current);
          pinned.current = false;
          setOpen(false);
        }
      }}
    >
      <button
        ref={button}
        type="button"
        data-hint
        className={action === undefined ? "hint-button" : "mb-button"}
        tabIndex={tabIndex}
        aria-label={
          action === undefined && icon === undefined ? `About ${about}` : about
        }
        aria-disabled={action !== undefined || undefined}
        aria-expanded={open}
        aria-controls={open ? `${id}-text` : undefined}
        aria-describedby={words === undefined ? undefined : `${id}-words`}
        onPointerDown={() => {
          pressing.current = true;
        }}
        onFocus={() => {
          const back = away.current;
          away.current = false;
          if (pressing.current || back) return;
          keyboard.current = true;
          show();
        }}
        onClick={(event) => {
          pressing.current = false;
          // A key or a screen reader answers what it sees; a mouse that has
          // already opened it by hovering keeps it open.
          const byPointer = event.detail > 0;
          if (byPointer ? pinned.current : open) {
            close();
            return;
          }
          pinned.current = true;
          show();
        }}
      >
        {action ?? icon ?? (
          <CircleHelp size={15} strokeWidth={1.75} aria-hidden="true" />
        )}
      </button>
      {words !== undefined && (
        <span id={`${id}-words`} hidden>
          {words}
        </span>
      )}
      {open && (
        <span
          ref={panel}
          id={`${id}-text`}
          popover="manual"
          role="note"
          tabIndex={-1}
          // A press on the text keeps it open, to select or copy it.
          onPointerDown={() => {
            pinned.current = true;
          }}
          data-hint-text
          className="mb-tooltip hint-panel"
          onClick={(event) => {
            // A followed link leaves the text behind, also when it opens a sheet.
            if (event.target instanceof Element && event.target.closest("a"))
              close();
          }}
        >
          {children}
        </span>
      )}
    </span>
  );
}
