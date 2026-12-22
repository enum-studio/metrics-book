import { createPortal } from "react-dom";
import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { MetricLink } from "../catalog/metric/sheet-link";
import { useTopLayer } from "./hint";
import { KindLink, useOpens } from "./ui";

/** How long the pointer rests on a name before its text opens; leaving closes it at once. */
const REST_MS = 150;
/** How long a finger holds a name whose tap does something else. */
const HOLD_MS = 500;
/** How far a holding finger may slip before it is a scroll. */
const SLIP = 10;
/** How long after a card opens a click on its link is still the press that opened it. */
const LINK_READY_MS = 500;

/**
 * What a name on a page means: its governed label and one sentence, and, for a
 * metric a reader may open, the page that holds the whole definition.
 */
export type Meaning = {
  name: string;
  text: string;
  opens?: { dataset: string; metric: string };
};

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
  /** A press, a tap or a held finger keeps the card open when the pointer leaves. */
  const kept = useRef(false);
  /** The keyboard is on the control: its words show, and the pointer leaving does not close them. */
  const looking = useRef(false);
  /** What a name's press target is for the keyboard and the finger. */
  const control = useRef<HTMLElement | null>(null);

  const close = useCallback((back = false) => {
    clearTimeout(timer.current);
    kept.current = false;
    setOpen(false);
    // Escape or Tab out of the card: the reader is back on the name they pressed.
    if (back) control.current?.focus({ preventScroll: true });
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
    const around = alone
      ? name.current
      : (wrapper.current?.closest<HTMLElement>("a[href], button") ??
        wrapper.current?.closest("label")?.control);
    if (around == null) return;
    control.current = around;
    // A card's label repeats its column's heading, out of a screen reader's way:
    // a finger reaches it, the keyboard passes it by.
    if (alone && around.closest('[aria-hidden="true"]') !== null)
      around.tabIndex = -1;
    if (focus) around.setAttribute("aria-description", said);
    let held = false;
    let from: { x: number; y: number } | null = null;
    let holding: ReturnType<typeof setTimeout> | undefined;
    let letGo: ReturnType<typeof setTimeout> | undefined;
    // The keyboard arriving shows the words, as pointing does: a press opens
    // the card, which is a thing to read and press in.
    const focused = () => {
      if (!focus || !around.matches(":focus-visible")) return;
      clearTimeout(timer.current);
      looking.current = true;
      setOpen((now) => (now === "kept" ? now : "pointed"));
    };
    // The focus going into the card it opened is no leaving.
    const left = () => {
      looking.current = false;
      if (!kept.current) close();
    };
    const down = (event: PointerEvent) => {
      clearTimeout(letGo);
      held = false;
      // A tap opens a name that stands alone, and a link's long press is the
      // browser's own menu.
      if (event.pointerType === "mouse" || alone || around.tagName === "A")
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
    around.addEventListener("focus", focused);
    around.addEventListener("blur", left);
    around.addEventListener("pointerdown", down);
    around.addEventListener("pointermove", move);
    around.addEventListener("pointerup", up);
    around.addEventListener("pointercancel", up);
    around.addEventListener("click", click, true);
    around.addEventListener("contextmenu", menu);
    return () => {
      clearTimeout(holding);
      clearTimeout(letGo);
      if (focus) around.removeAttribute("aria-description");
      around.removeEventListener("focus", focused);
      around.removeEventListener("blur", left);
      around.removeEventListener("pointerdown", down);
      around.removeEventListener("pointermove", move);
      around.removeEventListener("pointerup", up);
      around.removeEventListener("pointercancel", up);
      around.removeEventListener("click", click, true);
      around.removeEventListener("contextmenu", menu);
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
        if (event.pointerType === "mouse" && !kept.current && !looking.current)
          close();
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
        <ExplainedBox
          panel={panel}
          state={open}
          meaning={meaning}
          note={note}
          close={close}
          host={wrapper.current?.closest("dialog[open]") ?? document.body}
        />
      )}
    </span>
  );
}

/**
 * The box itself, one for every name that says what it means, and for a
 * drawing's. Two states, never mixed. Pointing (or the keyboard arriving) shows
 * the words: no link, no clicks, gone when the pointer leaves. A press opens a
 * card the page owns: the words and the way to the metric's page, with the focus
 * moved into it; Escape or a press outside closes it and gives the focus back.
 * It stands in the body, outside any button the name sits in, so its link never
 * sorts a heading and needs no focus on the name.
 */
function ExplainedBox({
  panel,
  state,
  meaning,
  note,
  close,
  host,
  swap,
}: {
  panel: RefObject<HTMLSpanElement | null>;
  state: "pointed" | "kept";
  meaning: Meaning;
  note?: string;
  /** Closes the card; true gives the focus back to what opened it. */
  close: (back?: boolean) => void;
  /**
   * Where the box stands in the document: the body, or the modal dialog the
   * name is in (the large view), which makes everything outside it inert.
   */
  host: Element;
  /**
   * What the card is about and where: a card that is swapped for another while
   * it stays open (the same state, other words or another spot) is a new card,
   * which is held and takes the focus as a first one does.
   */
  swap?: string;
}) {
  const card = state === "kept";
  /**
   * When the card opened: a click on its link just after is the press that
   * opened it. Until it is set the link is held, so a click that lands before
   * the commit is kept is held too.
   */
  const opened = useRef(Number.POSITIVE_INFINITY);
  useLayoutEffect(() => {
    if (card) opened.current = performance.now();
  }, [card, swap]);
  // The focus goes in once the card is in the top layer (useTopLayer shows it
  // in a layout effect of its owner, which runs after this component's own).
  useEffect(() => {
    if (card) panel.current?.focus({ preventScroll: true });
  }, [card, panel, swap]);
  const words = (
    <>
      <span className="explained-title">{meaning.name}</span>
      {meaning.text}
      {note !== undefined && <span className="explained-note">{note}</span>}
    </>
  );
  return createPortal(
    <span
      ref={panel}
      popover="manual"
      // Pointed, the control's description says it: here it would join its
      // name. A card is read on its own.
      aria-hidden={card ? undefined : "true"}
      role={card ? "dialog" : undefined}
      aria-label={card ? meaning.name : undefined}
      tabIndex={card ? -1 : undefined}
      data-explained={state}
      className="mb-tooltip hint-panel"
      // The card is in the body but in the React tree of the heading it
      // explains: a press in it is no press on that heading. The link's own
      // click goes to the link.
      // A second click of a double click, or a script that put the card under a
      // press, is no choice of the link: it waits as long as a dialog's Confirm
      // does. Before the link's own handler hears it. Only a pointer's click
      // is held: Enter on the link is a click with no detail, and a key is
      // never held (Enter on the name, Tab, Enter opens the link at once).
      onClickCapture={(event) => {
        if (
          event.detail > 0 &&
          event.target instanceof Element &&
          event.target.closest("a") !== null &&
          performance.now() - opened.current < LINK_READY_MS
        ) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onClick={(event) => {
        event.stopPropagation();
        if (event.target instanceof Element && event.target.closest("a"))
          return;
        event.preventDefault();
      }}
      onKeyDown={(event) => {
        if (!card || event.key !== "Tab") return;
        const link = panel.current?.querySelector("a");
        // Tab leaves the card from its last stop, and Shift+Tab from its first
        // (the link, or the card itself where there is none), back to the name.
        if (
          event.shiftKey
            ? event.target === panel.current || event.target === link
            : event.target === (link ?? panel.current)
        ) {
          event.preventDefault();
          close(true);
        }
      }}
    >
      {card ? (
        <>
          {words}
          {meaning.opens !== undefined && <OpenMetric {...meaning.opens} />}
        </>
      ) : (
        words
      )}
    </span>,
    host,
  );
}

/** The way to the metric's own page: in the app, or the project's own template. */
function OpenMetric({ dataset, metric }: { dataset: string; metric: string }) {
  // Where the project serves no page for it and has no template, no link.
  const opens = useOpens("metric", { dataset, name: metric });
  if (!opens) return null;
  return (
    <KindLink
      kind="metric"
      values={{ dataset, name: metric }}
      className="explained-open"
      render={(content) => (
        <MetricLink
          dataset={dataset}
          metric={metric}
          className="explained-open"
        >
          {content}
        </MetricLink>
      )}
    >
      Open the metric page
    </KindLink>
  );
}

/** Where a drawing's name stands in its own frame, in the frame's pixels. */
export type NameBox = {
  left: number;
  top: number;
  width: number;
  height: number;
};

/**
 * The same box for a name drawn inside a frame, which this document cannot
 * point at: the frame says where the name is, the host puts the box under it,
 * as it does for every other name, and fixes the place to the frame, so a
 * script can name only a spot inside its own block. The text is the metric's
 * own, never the script's. It follows the frame as the page scrolls.
 */
export function ExplainedAt({
  meaning,
  box,
  where,
  state,
  close,
  host,
  allowed,
}: {
  meaning: Meaning;
  box: NameBox;
  /** Where the drawing stands on the page now; null once it is gone. */
  where: () => DOMRect | null;
  state: "pointed" | "kept";
  close: (back?: boolean) => void;
  /** The modal dialog the drawing is in, if any; else the body. */
  host: Element;
  /** False while a dialog the drawing is not in is open: nothing is drawn over it. */
  allowed: () => boolean;
}) {
  const wrapper = useRef<HTMLSpanElement>(null);
  const name = useRef<HTMLSpanElement>(null);
  const panel = useRef<HTMLSpanElement>(null);
  // Before the box is placed under the name: scrolling moves the frame first.
  useLayoutEffect(() => {
    const follow = () => {
      const at = where();
      if (at === null) return;
      const left = Math.min(Math.max(box.left, 0), at.width);
      const top = Math.min(Math.max(box.top, 0), at.height);
      const element = name.current;
      if (element === null) return;
      element.style.left = `${String(at.left + left)}px`;
      element.style.top = `${String(at.top + top)}px`;
      element.style.width = `${String(Math.min(box.width, at.width - left))}px`;
      element.style.height = `${String(Math.min(box.height, at.height - top))}px`;
      // The drawing scrolled away: nothing is left to explain, and a card
      // over other parts of the page is none the reader asked for.
      const seen = element.getBoundingClientRect();
      if (
        seen.bottom <= 0 ||
        seen.top >= window.innerHeight ||
        seen.right <= 0 ||
        seen.left >= window.innerWidth
      )
        close();
    };
    follow();
    window.addEventListener("scroll", follow, true);
    window.addEventListener("resize", follow);
    return () => {
      window.removeEventListener("scroll", follow, true);
      window.removeEventListener("resize", follow);
    };
  }, [box, where, close]);
  useTopLayer(true, close, { wrapper, anchor: name, panel }, false, allowed);
  return (
    <span ref={wrapper} className="explained explained-at">
      <span ref={name} className="explained-name explained-anchor" />
      <ExplainedBox
        panel={panel}
        state={state}
        meaning={meaning}
        close={close}
        host={host}
        swap={[meaning.name, box.left, box.top, box.width, box.height].join(
          "|",
        )}
      />
    </span>
  );
}
