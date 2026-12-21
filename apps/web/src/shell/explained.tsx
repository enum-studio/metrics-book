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
 * a click or a tap opens the text. Either way the control is described by it.
 */
export function Explained({
  meaning,
  note,
  alone = false,
  focus = true,
  over = false,
  children,
}: {
  meaning: Meaning | undefined;
  /** One line more, such as what a limited figure is limited to. */
  note?: string;
  alone?: boolean;
  /** Off where the control says the text itself when the keyboard reaches it. */
  focus?: boolean;
  /** Opens over the name, where the number under it has to stay in view. */
  over?: boolean;
  children: ReactNode;
}) {
  if (meaning === undefined) return children;
  return (
    <Name meaning={meaning} note={note} alone={alone} focus={focus} over={over}>
      {children}
    </Name>
  );
}

function Name({
  meaning,
  note,
  alone,
  focus,
  over,
  children,
}: {
  meaning: Meaning;
  note?: string;
  alone: boolean;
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
      if (!held) return;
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
  }, [alone, focus, said, keep, close]);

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
        <ExplainedBox
          panel={panel}
          state={open}
          meaning={meaning}
          note={note}
        />
      )}
    </span>
  );
}

/** The box itself, one for every name that says what it means (and for a drawing's). */
function ExplainedBox({
  panel,
  state,
  meaning,
  note,
  sheet = false,
}: {
  panel: RefObject<HTMLSpanElement | null>;
  state: "pointed" | "kept";
  meaning: Meaning;
  note?: string;
  /** On a phone, at the foot of the screen, where a finger does not cover it. */
  sheet?: boolean;
}) {
  // Only a text that stays (a tap, a key, a hold) can be pressed: one opened
  // by pointing lets the pointer through, and would show a link it cannot take.
  const opens = state === "kept" ? meaning.opens : undefined;
  const words = (
    <>
      <span className="explained-title">{meaning.name}</span>
      {meaning.text}
      {note !== undefined && <span className="explained-note">{note}</span>}
    </>
  );
  return (
    <span
      ref={panel}
      popover="manual"
      // The control's description says it: here it would join its name. A
      // link beside the words is no thing to hide from a screen reader, so
      // there the words are hidden alone.
      aria-hidden={opens === undefined ? "true" : undefined}
      data-explained={state}
      data-sheet={sheet ? "" : undefined}
      className="mb-tooltip hint-panel"
      // Reading or copying the text is not a click on the control; the link's
      // click is its own.
      onClick={(event) => {
        if (event.target instanceof Element && event.target.closest("a"))
          return;
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      {opens !== undefined ? (
        <>
          <span aria-hidden="true">{words}</span>
          <OpenMetric {...opens} />
        </>
      ) : (
        words
      )}
    </span>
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
}: {
  meaning: Meaning;
  box: NameBox;
  /** Where the drawing stands on the page now; null once it is gone. */
  where: () => DOMRect | null;
  state: "pointed" | "kept";
  close: () => void;
}) {
  const wrapper = useRef<HTMLSpanElement>(null);
  const name = useRef<HTMLSpanElement>(null);
  const panel = useRef<HTMLSpanElement>(null);
  const phone = useCoarse();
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
    };
    follow();
    window.addEventListener("scroll", follow, true);
    window.addEventListener("resize", follow);
    return () => {
      window.removeEventListener("scroll", follow, true);
      window.removeEventListener("resize", follow);
    };
  }, [box, where]);
  useTopLayer(true, close, { wrapper, anchor: name, panel });
  return (
    <span ref={wrapper} className="explained explained-at">
      <span ref={name} className="explained-name explained-anchor" />
      <ExplainedBox
        panel={panel}
        state={state}
        meaning={meaning}
        sheet={phone}
      />
    </span>
  );
}

/** A phone: a finger that points, or a narrow window. */
function useCoarse() {
  const query = "(pointer: coarse), (width < 640px)";
  const [coarse, setCoarse] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const list = window.matchMedia(query);
    const change = () => {
      setCoarse(list.matches);
    };
    list.addEventListener("change", change);
    return () => {
      list.removeEventListener("change", change);
    };
  }, []);
  return coarse;
}
