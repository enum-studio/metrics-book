import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useTopLayer } from "./hint";

/** How long the pointer rests on a name before its text opens; leaving closes it at once. */
const REST_MS = 150;
/** How long a finger holds a name whose tap does something else. */
const HOLD_MS = 500;
/** How far a holding finger may slip before it is a scroll. */
const SLIP = 10;

/** What a name on a page means: its governed label and one sentence. */
export type Meaning = { name: string; text: string };

/**
 * A name that says what it means: pointing at it opens the governed name and
 * one sentence, in the same box as a (?) (hint.tsx). A name without a meaning is drawn as it is.
 *
 * Inside a button or a link, such as a heading that sorts, the click stays
 * the control's: the text opens on hover, on keyboard focus and, on a button,
 * while a finger holds it. A label's control is its input. With `alone` the name is a button of its own, and
 * a click or a tap opens the text. So it does with `opens`, for a button that
 * has nothing left to do, such as the choice that is on. Either way the control
 * is described by it.
 */
export function Explained({
  meaning,
  note,
  alone = false,
  opens = false,
  focus = true,
  over = false,
  children,
}: {
  meaning: Meaning | undefined;
  /** One line more, such as what a limited figure is limited to. */
  note?: string;
  alone?: boolean;
  /** The button around the name does nothing now, so its click opens the text. */
  opens?: boolean;
  /** Off where the control says the text itself when the keyboard reaches it. */
  focus?: boolean;
  /** Opens over the name, where the number under it has to stay in view. */
  over?: boolean;
  children: ReactNode;
}) {
  if (meaning === undefined) return children;
  return (
    <Name
      meaning={meaning}
      note={note}
      alone={alone}
      opens={opens}
      focus={focus}
      over={over}
    >
      {children}
    </Name>
  );
}

function Name({
  meaning,
  note,
  alone,
  opens,
  focus,
  over,
  children,
}: {
  meaning: Meaning;
  note?: string;
  alone: boolean;
  opens: boolean;
  focus: boolean;
  over: boolean;
  children: ReactNode;
}) {
  const said = `${meaning.name}: ${meaning.text}${note === undefined ? "" : ` ${note}`}`;
  const [open, setOpen] = useState<false | "pointed" | "kept">(false);
  const wrapper = useRef<HTMLSpanElement>(null);
  const name = useRef<HTMLElement>(null);
  const panel = useRef<HTMLSpanElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** A tap, a key or a held finger keeps it open when the pointer leaves. */
  const kept = useRef(false);

  const close = useCallback(() => {
    clearTimeout(timer.current);
    kept.current = false;
    setOpen(false);
  }, []);
  const keep = useCallback(() => {
    clearTimeout(timer.current);
    kept.current = true;
    setOpen("kept");
  }, []);
  useEffect(
    () => () => {
      clearTimeout(timer.current);
    },
    [],
  );
  useTopLayer(open !== false, close, { wrapper, anchor: name, panel }, over);

  // The control around the name has the keyboard and the finger.
  useEffect(() => {
    // A row that is a label around a checkbox or radio has that input for its
    // control: the tap stays the input's.
    const control = alone
      ? name.current
      : (wrapper.current?.closest<HTMLElement>("a[href], button") ??
        wrapper.current?.closest("label")?.control);
    if (control == null) return;
    // A card's label repeats its column's heading, out of a screen reader's way:
    // a finger reaches it, the keyboard passes it by.
    if (alone && control.closest('[aria-hidden="true"]') !== null)
      control.tabIndex = -1;
    if (focus) control.setAttribute("aria-description", said);
    let held = false;
    let from: { x: number; y: number } | null = null;
    let holding: ReturnType<typeof setTimeout> | undefined;
    let letGo: ReturnType<typeof setTimeout> | undefined;
    const focused = () => {
      if (focus && control.matches(":focus-visible")) keep();
    };
    const down = (event: PointerEvent) => {
      clearTimeout(letGo);
      held = false;
      // A tap opens a name that stands alone, and a link's long press is the
      // browser's own menu.
      if (event.pointerType === "mouse" || alone || control.tagName === "A")
        return;
      from = { x: event.clientX, y: event.clientY };
      holding = setTimeout(() => {
        held = true;
        keep();
      }, HOLD_MS);
    };
    const move = (event: PointerEvent) => {
      if (
        from !== null &&
        Math.hypot(event.clientX - from.x, event.clientY - from.y) > SLIP
      )
        clearTimeout(holding);
    };
    const up = () => {
      clearTimeout(holding);
      from = null;
      // Not every browser sends a click after a hold: the next one is real.
      letGo = setTimeout(() => {
        held = false;
      }, HOLD_MS);
    };
    // The finger that held the name lets go: that is no tap.
    const click = (event: MouseEvent) => {
      if (!held) {
        if (!opens) return;
        if (kept.current) close();
        else keep();
        return;
      }
      held = false;
      event.preventDefault();
      event.stopPropagation();
    };
    const menu = (event: Event) => {
      if (from !== null) event.preventDefault();
    };
    control.addEventListener("focus", focused);
    control.addEventListener("blur", close);
    control.addEventListener("pointerdown", down);
    control.addEventListener("pointermove", move);
    control.addEventListener("pointerup", up);
    control.addEventListener("pointercancel", up);
    control.addEventListener("click", click, true);
    control.addEventListener("contextmenu", menu);
    return () => {
      clearTimeout(holding);
      clearTimeout(letGo);
      if (focus) control.removeAttribute("aria-description");
      control.removeEventListener("focus", focused);
      control.removeEventListener("blur", close);
      control.removeEventListener("pointerdown", down);
      control.removeEventListener("pointermove", move);
      control.removeEventListener("pointerup", up);
      control.removeEventListener("pointercancel", up);
      control.removeEventListener("click", click, true);
      control.removeEventListener("contextmenu", menu);
    };
  }, [alone, opens, focus, said, keep, close]);

  return (
    <span
      ref={wrapper}
      className="explained"
      onPointerEnter={(event) => {
        if (event.pointerType !== "mouse" || kept.current) return;
        clearTimeout(timer.current);
        timer.current = setTimeout(() => {
          setOpen("pointed");
        }, REST_MS);
      }}
      onPointerLeave={(event) => {
        if (event.pointerType === "mouse" && !kept.current) close();
      }}
    >
      {alone ? (
        <button
          ref={(element) => {
            name.current = element;
          }}
          type="button"
          className="explained-name"
          onClick={() => {
            if (kept.current) close();
            else keep();
          }}
        >
          {children}
        </button>
      ) : (
        <span
          ref={(element) => {
            name.current = element;
          }}
          className="explained-name"
        >
          {children}
        </span>
      )}
      {open !== false && (
        <span
          ref={panel}
          popover="manual"
          // The control's description says it: here it would join its name.
          aria-hidden="true"
          data-explained={open}
          className="mb-tooltip hint-panel"
          // Reading or copying the text is not a click on the control.
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
        >
          <span className="explained-title">{meaning.name}</span>
          {meaning.text}
          {note !== undefined && <span className="explained-note">{note}</span>}
        </span>
      )}
    </span>
  );
}
