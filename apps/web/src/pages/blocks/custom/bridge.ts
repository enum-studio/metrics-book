import {
  declaredDatasets,
  forbidden,
  type Plugin,
} from "../../../reports/host";
import {
  pageOpener,
  pastArrival,
  readRecordList,
  readRecords,
  record,
  runAction,
  type Confirm,
} from "../../../reports/calls";
import type { BlockProps } from "../types";
import { scriptCsv } from "./csv";
import {
  choiceRefusal,
  DRAWING_CONTRACT,
  FIT_LEAST,
  FIT_MOST,
  FIT_SETTLES_MS,
  offersChoice,
  type DrawingStream,
  type DrawnChoices,
  type FrameFigures,
  type MetricChange,
  type MetricFigure,
  type NameBox,
  type NameShown,
} from "../drawn-marks";
import { resolveMetricSource } from "./metric-figures";
import { tipOf, tipRate, tipReader, type ShowTip } from "./tip";

export { pageOpener };
export type { DrawnChoices, Offered } from "../drawn-marks";

export const runBlockAction = (
  actions: readonly string[],
  request: unknown,
  signal: AbortSignal,
  confirm?: Confirm,
  arrived: () => boolean = () => true,
) =>
  runAction(
    actions,
    request,
    signal,
    confirm,
    () => new Error("This action is not declared on the page"),
    arrived,
  );

/**
 * A block's inputs as its script reads them: without the script itself and the
 * questions written on the block, which the frame shows, and with the catalog's
 * pairs of settings as the map the page file holds. The `metrics` it names are
 * no input either: the script reads them with `mb.metric`, which tells it of
 * none the reader may not see, so a list of names here would say what a
 * withheld metric is called.
 */
export function scriptInputs(inputs: BlockProps["inputs"]) {
  const { settings } = inputs;
  return Object.fromEntries(
    Object.entries(inputs)
      .filter(([key]) => !["about", "code", "metrics"].includes(key))
      .map(([key, value]): [string, unknown] =>
        key === "settings" && Array.isArray(settings)
          ? [
              key,
              Object.fromEntries(
                settings
                  .filter(record)
                  .map(({ name, value }) => [String(name), value]),
              ),
            ]
          : [key, value],
      ),
  );
}

/**
 * The reader's latest press on the page: the drawing it landed in and whether a
 * choice was made from it, or undefined for a press on the page itself. One for
 * the page, as each press takes the turn from every other drawing.
 */
let latest: { drawing: object; used: boolean } | undefined;
/**
 * The drawing the reader is in: they pressed the pointer in it, or moved into it
 * with Tab. A script can take the focus, and with it the keys meant for the page,
 * so only here is a key in a drawing a press. One for the page, as `latest` is.
 */
let entered: object | undefined;
/**
 * When the reader last pressed anywhere or moved the focus on the page. A script
 * can hold its frame up, so that a press there is told once the reader is
 * elsewhere: one older than this counts for nothing. The focus coming back with the
 * reader from outside the page is no move (hearPresses).
 */
let moved = 0;
/**
 * When an event of this window happened, on the clock its frames share: its age,
 * taken from the time now. Two windows' own `performance.timeOrigin` stand apart
 * by as long as the computer slept between their starts.
 */
const happened = (event: Event, { performance }: Window) =>
  Date.now() - (performance.now() - event.timeStamp);
/** The frames of every drawing: one taking the focus is no move of the reader's. */
const frames = new Set<EventTarget | null>();
/** The page's stops beside its drawings (hearPresses). */
const beside = new Set<HTMLElement>();
/**
 * Lets go of every stop but the one the reader is on. A document may keep its
 * active element when the focus goes to another one, and a drawing that focuses
 * the document around it would then put the reader back on a stop they left. The
 * stop is taken out and put back, which moves no focus: `blur` would take it to
 * this document, out of the drawing the reader has just pressed in.
 */
const leaveStops = (at?: EventTarget | null) => {
  for (const stop of beside) {
    if (stop === at || stop.ownerDocument.activeElement !== stop) continue;
    const { parentNode, nextSibling } = stop;
    stop.remove();
    parentNode?.insertBefore(stop, nextSibling);
  }
};
const PRESSES = "block:presses";

/** Keys a frame's host has handed to the page: they are no press on the page. */
const handed = new WeakSet<Event>();
/**
 * Gives the page a key the reader pressed in the frame inside `target`, as if
 * pressed there. The reader stays in the drawing: only the host calls this.
 */
export function handKey(target: HTMLElement, key: KeyboardEventInit) {
  const event = new KeyboardEvent("keydown", {
    ...key,
    bubbles: true,
    cancelable: true,
  });
  handed.add(event);
  target.dispatchEvent(event);
}

/** The reader's latest press, while it lasts and stands in this drawing unused. */
export const pressIn = (drawing: object) => ({
  fresh: () =>
    navigator.userActivation.isActive &&
    latest?.drawing === drawing &&
    !latest.used,
  use: () => {
    if (latest?.drawing === drawing) latest.used = true;
  },
});

/**
 * Whether the reader is in this drawing now: the pointer is over it, the focus is
 * in its frame, or a press or a Tab of theirs went in and nothing on the page has
 * had one since. A script can take the focus, so this alone never opens anything
 * that can be pressed. The hover box holds the reader to more (`tipReader`).
 */
function readerIn(drawing: object, frame: HTMLIFrameElement | undefined) {
  if (frame?.isConnected !== true) return false;
  if (entered === drawing || frame.matches(":hover")) return true;
  const { activeElement, defaultView } = frame.ownerDocument;
  const outer = defaultView?.frameElement;
  return (
    document.hasFocus() &&
    activeElement === frame &&
    (outer == null || outer.ownerDocument.activeElement === outer)
  );
}

/**
 * Tells a drawing's hover box where the reader's pointer is on the page around
 * its frame, and of a Tab there. Only the browser's own events count.
 */
function hearReader(
  frame: HTMLIFrameElement,
  reader: ReturnType<typeof tipReader>,
) {
  const view = frame.ownerDocument.defaultView ?? window;
  const own: (EventTarget | null)[] = [frame, view.frameElement];
  const onPointer = (event: PointerEvent) => {
    if (!event.isTrusted) return;
    const { target } = event;
    reader.pointer(
      event,
      happened(event, event.currentTarget as Window),
      own.includes(target)
        ? "drawing"
        : target instanceof Element &&
            target.closest("[data-drawing-tip]") !== null
          ? "box"
          : target !== null && "contentWindow" in target
            ? "frame"
            : "page",
    );
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.isTrusted && event.key === "Tab")
      reader.heard("Tab", happened(event, event.currentTarget as Window));
  };
  const pages = new Set([window, view]);
  const types = ["pointerover", "pointermove", "pointerdown"] as const;
  for (const page of pages) {
    for (const type of types) page.addEventListener(type, onPointer, true);
    page.addEventListener("keydown", onKey, true);
  }
  return () => {
    for (const page of pages) {
      for (const type of types) page.removeEventListener(type, onPointer, true);
      page.removeEventListener("keydown", onKey, true);
    }
  };
}

/** What a screen reader hears on the stop before a drawing and the one after. */
const STOP_WORDS = {
  into: "Drawing. Press Tab to use it with the keyboard.",
  back: "End of the drawing. Press Shift and Tab to go back into it.",
};

/**
 * Hears where the reader presses. A press on the page is seen here. One inside
 * the sandboxed frame is not, and a script can take the focus or say anything on
 * the frame's own channel, so the plugin's code in the frame, which runs before
 * the script, counts the browser's own events and tells them, each with the time
 * it happened, on a port the script never holds. Nothing is ever sent back on
 * that port: a message to it would make it the target of an event the script can
 * read. A second one carries the answers, and nothing said on it is heard here.
 * Only the first two ports count, as that code is the first to run.
 *
 * No event tells the page that Tab moved into a frame rather than that a script
 * took the focus, so `stops` puts a stop of the page's own on each side of the
 * drawing: from the one before it Tab can only go in, and from the one after it
 * Shift+Tab can. The key is heard on the stop. No drawing can put the focus on
 * one, but it can put it on the document around it, from where the reader's next
 * Tab reaches a stop: a stop reached that way lets nobody in. One reached from the
 * drawing itself or from another does, which two Tabs meant for the page can do
 * where a script holds the focus: docs/security/threat_model.md accepts that.
 */
export function hearPresses(
  drawing: object,
  frame: HTMLIFrameElement,
  words: { into: string; back: string } = STOP_WORDS,
  /**
   * Hears each press that counted, by its key or kind of pointer, and Tab and
   * Escape, which are no press and change nothing here.
   */
  told?: (what: string | undefined, at: number) => void,
) {
  const edges: { stop: HTMLElement; back: boolean }[] = [];
  const view = frame.ownerDocument.defaultView ?? window;
  let port: MessagePort | undefined;
  let answers: MessagePort | undefined;
  let astray = false;
  // What had the focus when the reader left for another window or the browser's own
  // bars. The browser tells of that focus again as they come back, later than the
  // very click in the drawing that brought them.
  let left: EventTarget | null = null;
  const take = (event: MessageEvent<{ type?: unknown } | null>) => {
    const [given, second] = event.ports;
    if (
      port !== undefined ||
      given === undefined ||
      second === undefined ||
      event.source !== frame.contentWindow ||
      event.data?.type !== PRESSES
    )
      return;
    port = given;
    answers = second;
    port.onmessage = ({
      data: [pointer, at, what],
    }: MessageEvent<[pointer: boolean, at: number, what?: string]>) => {
      second.postMessage(true);
      if (what === "Tab" || what === "Escape") {
        told?.(what, at);
        return;
      }
      if (at < moved) return;
      moved = at;
      if (pointer) entered = drawing;
      latest = entered === drawing ? { drawing, used: false } : undefined;
      if (latest !== undefined) told?.(what, at);
      leaveStops();
    };
  };
  const onPage = (event: Event) => {
    if (handed.has(event)) return;
    const { target } = event;
    moved = happened(event, event.currentTarget as Window);
    latest = undefined;
    leaveStops(target);
    const on = edges.find(({ stop }) => stop === target);
    if (on === undefined)
      astray = (target as Node).ownerDocument === frame.ownerDocument;
    // Moving in is no press yet: the next key in the drawing is.
    entered =
      !astray &&
      event instanceof view.KeyboardEvent &&
      event.isTrusted &&
      event.key === "Tab" &&
      !event.ctrlKey &&
      !event.metaKey &&
      event.shiftKey === on?.back
        ? drawing
        : undefined;
  };
  // The focus landing on the page ends it too, as when Tab leaves the drawing.
  const onFocus = (event: Event) => {
    const back = event.target === left;
    left = null;
    // A drawing's frame taking it is no leaving, and enters nobody either: only a
    // press in the drawing or a Tab on its stop does.
    if (frames.has(event.target)) return;
    if (!back) moved = happened(event, event.currentTarget as Window);
    entered = undefined;
    leaveStops(event.target);
  };
  const onBlur = ({ currentTarget }: Event) => {
    // The page keeps the focus when it goes into a drawing: coming back from there
    // is a move.
    if (!document.hasFocus())
      left = (currentTarget as Window).document.activeElement;
  };
  view.addEventListener("message", take);
  const own = [frame, view.frameElement];
  for (const each of own) frames.add(each);
  const pages = new Set([window, view]);
  for (const page of pages) {
    for (const press of ["pointerdown", "keydown"])
      page.addEventListener(press, onPage, true);
    page.addEventListener("focusin", onFocus, true);
    page.addEventListener("blur", onBlur);
  }
  /** Lets a reader Tab into the drawing; put there once it listens and offers a choice. */
  const stops = () => {
    if (edges.length > 0) return;
    for (const back of [false, true]) {
      const stop = frame.ownerDocument.createElement("div");
      stop.tabIndex = 0;
      stop.setAttribute("role", "group");
      stop.setAttribute("aria-label", back ? words.back : words.into);
      // Over the drawing, so its focus ring is drawn around it; it takes no
      // room and no click.
      stop.style.cssText =
        "position:absolute;inset:0;pointer-events:none;outline-offset:-2px";
      if (back) frame.after(stop);
      else frame.before(stop);
      edges.push({ stop, back });
      beside.add(stop);
    }
  };
  const deaf = () => {
    port?.close();
    answers?.close();
    view.removeEventListener("message", take);
    for (const each of own) frames.delete(each);
    for (const page of pages) {
      for (const press of ["pointerdown", "keydown"])
        page.removeEventListener(press, onPage, true);
      page.removeEventListener("focusin", onFocus, true);
      page.removeEventListener("blur", onBlur);
    }
    for (const { stop } of edges) {
      beside.delete(stop);
      stop.remove();
    }
  };
  return { stops, deaf };
}

/**
 * The frame's half of `hearPresses`, for a plugin's setup: it leaves `heard`,
 * which settles once the host has heard the latest press.
 */
export const HEARD_PRESSES = `      // The reader's presses in this frame, told on a port that stays in this
      // closure (hearPresses). This runs before the script, whose own events are
      // not trusted, so what it needs is taken now, before the script can
      // replace it. A call waits until the host has heard the press before it.
      // It hears that on another port: what runs in an event can read its target,
      // so the port that tells has no listener here and is sent nothing.
      let heard = Promise.resolve();
      if (typeof context.window.MessageChannel === "function") {
        const presses = new context.window.MessageChannel();
        const answers = new context.window.MessageChannel();
        const tell = presses.port1.postMessage.bind(presses.port1);
        const { apply } = Reflect;
        const reader = (type, name) => {
          const { get } = Object.getOwnPropertyDescriptor(context.window[type].prototype, name);
          return event => apply(get, event, []);
        };
        const pointer = reader("PointerEvent", "pointerType");
        const key = reader("KeyboardEvent", "key");
        const repeat = reader("KeyboardEvent", "repeat");
        const stamp = reader("Event", "timeStamp");
        const { performance } = context.window;
        const since = performance.now.bind(performance);
        const { now } = context.window.Date;
        const told = [];
        answers.port1.onmessage = () => { told.shift()?.(); };
        // What the browser counts as a gesture: a mouse pressed, a finger or
        // pen lifted without scrolling, or a key. Tab only passes through, as
        // does the Shift held with it, and Escape is none: the host hears Tab and
        // Escape for the hover box alone. It is told which of the two it was, as a
        // key counts only from a reader who is in the drawing, when it was
        // (happened), as a script can hold this frame up until the reader is
        // elsewhere, and which key or kind of pointer. It is told before anything
        // the script may have replaced runs.
        const on = (type, counts) => context.window.addEventListener(type, event => {
          if (event.isTrusted !== true || !counts(event)) return;
          tell([type !== "keydown", now() - (since() - stamp(event)), type === "keydown" ? key(event) : pointer(event)]);
          heard = new Promise(resolve => { told.push(resolve); });
        }, true);
        on("pointerdown", event => pointer(event) === "mouse");
        on("pointerup", event => pointer(event) !== "mouse");
        on("keydown", event => !repeat(event) && key(event) !== "Shift");
        context.window.parent.postMessage({type: "${PRESSES}"}, "*", [presses.port2, answers.port2]);
      }
`;

/** The days a number covers, when it is not the page's period: both ends included. */
export type RowsDays = { start: string; end: string };

/** The longest field and value a group may carry: the panel prints them. */
const GROUP_FIELD_MOST = 256;
const GROUP_VALUE_MOST = 300;

/** A group a number is read for: a field of the metric's model and the value. */
export type RowsGroup = {
  field: string;
  value: string | number | boolean | null;
};

const figureOf = (
  metrics: Readonly<Record<string, MetricFigure>> | undefined,
  key: unknown,
) =>
  typeof key === "string" &&
  metrics !== undefined &&
  Object.hasOwn(metrics, key)
    ? metrics[key]
    : undefined;

/** A place inside a frame: four finite, modest numbers. */
function boxOf(value: unknown): NameBox | undefined {
  if (!record(value)) return undefined;
  const box = {
    left: value.left,
    top: value.top,
    width: value.width,
    height: value.height,
  };
  return Object.values(box).every(
    (each) =>
      typeof each === "number" &&
      Number.isFinite(each) &&
      Math.abs(each) < 100_000,
  )
    ? (box as NameBox)
    : undefined;
}

/** The longest row key a frame may name. */
const ROW_KEY_MOST = 10_000;

/** A row's key and a place in the frame; whatever else a frame sends with them is not read. */
function rowAt(
  value: unknown,
): { key: string; at: { x: number; y: number } } | undefined {
  if (!record(value)) return undefined;
  const { key, x, y } = value;
  return typeof key === "string" &&
    key !== "" &&
    key.length <= ROW_KEY_MOST &&
    typeof x === "number" &&
    Number.isFinite(x) &&
    typeof y === "number" &&
    Number.isFinite(y)
    ? { key, at: { x, y } }
    : undefined;
}

/** At most three `{field, value}` groups; anything else is refused whole. */
function groupsOf(value: unknown): RowsGroup[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 3) return undefined;
  const groups: RowsGroup[] = [];
  for (const each of value as unknown[]) {
    if (
      !record(each) ||
      typeof each.field !== "string" ||
      each.field.length > GROUP_FIELD_MOST ||
      !(
        each.value === null ||
        (typeof each.value === "string" &&
          each.value.length <= GROUP_VALUE_MOST) ||
        (typeof each.value === "number" && Number.isFinite(each.value)) ||
        typeof each.value === "boolean"
      )
    )
      return undefined;
    groups.push({ field: each.field, value: each.value });
  }
  return groups;
}

/** The days a script names for a number: `{from, to}` as dates, the first not after the last; null for none, undefined for a bad one. */
function daysOf(value: unknown): RowsDays | null | undefined {
  if (value === undefined || value === null) return null;
  if (!record(value)) return undefined;
  const { from, to } = value;
  const day = /^\d{4}-\d{2}-\d{2}$/u;
  if (
    typeof from !== "string" ||
    typeof to !== "string" ||
    !day.test(from) ||
    !day.test(to) ||
    from > to ||
    Number.isNaN(Date.parse(from)) ||
    Number.isNaN(Date.parse(to))
  )
    return undefined;
  return { start: from, end: to };
}

export function blockPlugin(
  props: Pick<BlockProps, "filters" | "parameter" | "width"> & {
    inputs?: BlockProps["inputs"];
    snapshot?: boolean;
  },
  data: unknown,
  actions: readonly string[],
  datasets: readonly string[] = [],
  open: (page: string) => Promise<unknown> = () => Promise.resolve(),
  confirm?: Confirm,
  reads: {
    /** The record types the block declares and this reader may be asked for. */
    records?: readonly string[];
    /** The actions this reader may run, of those the page declares. */
    offered?: readonly string[];
    /** Hears the file a script offers with `mb.csv`. */
    csv?: (text: string) => void;
  } = {},
  drawn: DrawnChoices & {
    /** Takes the height the drawing asks for; absent, the frame keeps its own. */
    fit?: (height: number) => void;
    /** Told once, when the script first shows something a reader can see. */
    shows?: () => void;
    /** Told each time the script says it listens. */
    listens?: () => void;
    /** Carries later answers and choices to a drawing that listens. */
    stream?: DrawingStream;
    pending?: boolean;
    /** What `mb.format` and `mb.meaning` read, and the source that writes a number by it. */
    figures?: FrameFigures & { writer: string };
    /**
     * Writes a change as the table does, for the metric a name means in this
     * block: no request, only the shared rule. Throws for a bare name two
     * datasets share. Absent, `mb.change` answers undefined.
     */
    change?: (
      name: string,
      value: unknown,
      base: unknown,
      as: "percent" | "number",
    ) => MetricChange | undefined;
    /**
     * Shows a metric's name explained, or closes the box (null). False where
     * it may not show now: a dialog is open, the drawing is out of view.
     * Absent where a page cannot (an export, a preview).
     */
    showName?: (shown: NameShown | null) => boolean;
    /** Lets the host tell the frame its card closed, and whether the focus goes back to the name. */
    nameBus?: {
      closed?: (back: boolean) => void;
      /** The focus went back into the drawing from a menu of the page's. */
      returned?: () => void;
    };
    /** Whether a row the script marks opens a menu. */
    menus?: boolean;
    /**
     * Opens the page's own menu for a row, by its key, at a place in the frame.
     * False where the block was given no such row, or the row has none. Absent
     * where a block has no rows with menus, `block.menu` answers false.
     */
    showMenu?: (key: string, at: { x: number; y: number }) => boolean;
    /**
     * Opens the rows behind a number: the metric (`dataset.metric`), the
     * groups it is read for and the days it covers, when the script says. False
     * where the host cannot name exactly that number, or where no rows can open
     * (an export, a preview); absent, `mb.rows` answers false.
     */
    showRows?: (key: string, groups: RowsGroup[], days?: RowsDays) => boolean;
    /**
     * Shows the drawing's own hover box over the page, or closes it. Absent
     * where a page cannot, `mb.tip` answers false.
     */
    showTip?: ShowTip;
  } = {},
): Plugin {
  const { records = [], offered = [], csv } = reads;
  const {
    chosen = {},
    choices = {},
    choose,
    fit,
    shows,
    listens,
    stream,
    pending = false,
    figures,
    change,
    showName,
    showRows,
    showTip,
    showMenu,
    menus = false,
    nameBus,
  } = drawn;
  // What the drawing is told of now: a newer answer may carry newer figures.
  const metricsNow = () => stream?.current.figures?.metrics ?? figures?.metrics;
  // A press that counts is the reader's latest, in this drawing.
  const drawing = {};
  const pressed = () =>
    navigator.userActivation.isActive && latest?.drawing === drawing;
  // The choices the drawing sees now, which a streamed update may have moved.
  const offeredNow = () => stream?.current.choices ?? choices;
  // When the drawing started, for one that streams no updates.
  const started = performance.now();
  // The names the reader may run, so a script hides what it cannot do. The
  // host decides each call again.
  const settings = JSON.stringify({
    ...props,
    data,
    actions: offered,
    contract: DRAWING_CONTRACT,
    chosen,
    choices,
    pending,
  }).replaceAll("<", "\\u003c");
  const names = JSON.stringify({
    formats: figures?.formats ?? {},
    meanings: figures?.meanings ?? {},
    metrics: figures?.metrics ?? {},
  }).replaceAll("<", "\\u003c");
  const arrived = pastArrival();
  let frame: HTMLIFrameElement | undefined;
  const reader = tipReader(() => {
    showTip?.(null, inside);
  });
  const inside = () => reader.in() && readerIn(drawing, frame);
  const mayTip = tipRate();
  return {
    name: "block",
    version: "1.0.0",
    host: {
      events: {
        failure: (value: unknown) => (value === true ? true : undefined),
        listening: (value: unknown) => (value === true ? true : undefined),
        undrawn: (value: unknown) => (value === true ? true : undefined),
        shown: (value: unknown) => (value === true ? true : undefined),
        interactive: (value: unknown) => (value === true ? true : undefined),
      },
      mount(context) {
        frame = context.frame;
        const { stops, deaf } = hearPresses(
          drawing,
          context.frame,
          STOP_WORDS,
          reader.heard,
        );
        const unheard =
          showTip === undefined ? undefined : hearReader(context.frame, reader);
        // Not in a file, which nobody Tabs through, nor beside a script that
        // has not said it listens, which stands as it did before it could.
        let listening = false;
        let interactive = false;
        const offer = () => {
          if (
            props.snapshot !== true &&
            (interactive ||
              (listening &&
                choose !== undefined &&
                Object.keys(offeredNow()).length > 0))
          )
            stops();
        };
        const detach = stream?.attach((update) => {
          context.emit("block.data", update);
          offer();
        });
        // The SDK takes an event only from this drawing's own frame, and the
        // script there may say this itself: it puts its own block's controls
        // around it and gives no press, which a choice still needs.
        const stop = context.on("block.listening", () => {
          listening = true;
          if (stream !== undefined) stream.listening = true;
          listens?.();
          offer();
        });
        // It only takes the page's own outline off the frame, so a script that
        // says it itself gains nothing.
        const stopShown = context.on("block.shown", () => {
          shows?.();
        });
        const stopUndrawn = context.on("block.undrawn", () => {
          if (stream !== undefined) stream.undrawn = true;
        });
        // A drawing that names a metric or opens rows is used by the keyboard
        // too: the reader may Tab into it, as with a choice.
        const stopInteractive = context.on("block.interactive", () => {
          interactive = true;
          offer();
        });
        if (nameBus !== undefined)
          nameBus.closed = (back) => {
            // The reader's own Escape, or Tab out of the card, gives the focus
            // back to the drawing: they are in it again, as after a Tab onto its
            // stop (the card's focus took that away).
            if (back) entered = drawing;
            context.emit("block.nameclosed", { back });
          };
        // As with the card: Escape in the menu puts the reader back in here.
        if (nameBus !== undefined)
          nameBus.returned = () => {
            entered = drawing;
          };
        return () => {
          stop();
          stopUndrawn();
          stopShown();
          stopInteractive();
          if (nameBus !== undefined) {
            nameBus.closed = undefined;
            nameBus.returned = undefined;
          }
          detach?.();
          deaf();
          unheard?.();
        };
      },
      calls: {
        action: {
          frame: true,
          handler: (request: unknown, { signal }) =>
            runBlockAction(actions, request, signal, confirm, arrived),
        },
        records: {
          frame: true,
          handler: (request: unknown, { signal }) =>
            readRecords(
              records,
              request,
              signal,
              // The SDK hands a script the message of this error alone.
              () => forbidden("This record type is not declared on the block"),
            ),
        },
        recordList: {
          frame: true,
          handler: (request: unknown, { signal }) =>
            readRecordList(records, request, signal, () =>
              forbidden("This record type is not declared on the block"),
            ),
        },
        // A page opens on the reader's own press in this drawing, once they
        // have arrived: never on the click that brought them to the page, and
        // one press opens one thing, as a choice does.
        open: {
          frame: true,
          handler: pageOpener(
            props.inputs?.link,
            open,
            props.inputs?.links,
            "block",
            () => {
              if (!arrived() || !pressed() || latest === undefined)
                return false;
              if (latest.used) throw forbidden("One press opens one thing");
              latest.used = true;
              return true;
            },
          ),
        },
        // A choice is the reader's: it takes their click on the drawing, as
        // opening a page does, and the block decides it as its own buttons.
        choose: {
          frame: true,
          handler: (request: unknown) => {
            if (!record(request) || typeof request.name !== "string")
              throw forbidden("A choice needs a name and a value");
            const now = offeredNow();
            if (!offersChoice(now, request.name) || choose === undefined)
              throw forbidden(choiceRefusal(now, request.name));
            if (!arrived() || !pressed() || latest === undefined)
              throw forbidden(
                "A choice requires transient user activation on the page",
              );
            // The calls of one handler, or of a loop, make one choice.
            if (latest.used) throw forbidden("One choice at a time");
            latest.used = true;
            const refused = choose(request.name, request.value);
            if (refused !== undefined) throw forbidden(refused);
            return true;
          },
        },
        // A change written as the table writes it: read, not a choice, so no
        // press is needed, and no request: the metric is one the page read
        // already described.
        change: {
          frame: true,
          handler: (request: unknown) => {
            if (!record(request) || typeof request.name !== "string")
              throw forbidden("A change is asked for by a metric's name");
            try {
              return (
                change?.(
                  request.name,
                  request.value,
                  request.base,
                  request.as === "number" ? "number" : "percent",
                ) ?? null
              );
            } catch (failure) {
              throw forbidden(
                failure instanceof Error ? failure.message : "Not a metric",
              );
            }
          },
        },
        // A metric's name explained where the drawing says it stands: the
        // words are the metric's own, never the script's, and the place is held
        // to the frame. Pointing shows the words and nothing else. A card with
        // the link to the metric's page opens only on the reader's own press in
        // this drawing, one press for one thing, as a choice does.
        name: {
          frame: true,
          handler: (request: unknown) => {
            if (!record(request)) throw forbidden("Say which name to explain");
            if (request.key === null) {
              showName?.(null);
              return true;
            }
            const figure = figureOf(metricsNow(), request.key);
            const box = boxOf(request.box);
            if (
              figure === undefined ||
              box === undefined ||
              typeof request.key !== "string"
            )
              throw forbidden("Not a metric of this block, or no place for it");
            if (showName === undefined) return false;
            const kept = request.state === "kept";
            if (kept) {
              if (!arrived() || !pressed() || latest === undefined)
                throw forbidden(
                  "A name's card opens only on the reader's own press",
                );
              if (latest.used) throw forbidden("One press opens one thing");
            }
            const shown = showName({
              meaning: {
                name: figure.name,
                text: figure.text,
                // Only a metric this block was told of, so only a page the
                // reader may open (the card checks the project serves it).
                opens: {
                  dataset: figure.dataset,
                  metric: request.key.slice(request.key.indexOf(".") + 1),
                },
              },
              box,
              state: kept ? "kept" : "pointed",
            });
            if (shown && kept && latest !== undefined) latest.used = true;
            return shown;
          },
        },
        // The rows behind a number: the reader's own press on the drawing, as
        // a click opens a page, and what opens is the rows panel of the metric
        // with the page's filters and the groups named. The api decides what
        // this reader may see of them. The host opens them only for a number
        // it can name exactly (showRows); anything else answers false.
        rows: {
          frame: true,
          handler: (request: unknown) => {
            if (!record(request)) throw forbidden("Say which number to open");
            const figure = figureOf(metricsNow(), request.key);
            if (figure === undefined || typeof request.key !== "string")
              throw forbidden("Not a metric of this block");
            const groups = groupsOf(request.groups);
            if (groups === undefined)
              throw forbidden(
                "Name at most three groups, each a field and a value",
              );
            const days = daysOf(request.days);
            if (days === undefined)
              throw forbidden("Name the days as { from, to }, as dates");
            if (showRows === undefined) return false;
            if (!arrived() || !pressed() || latest === undefined)
              throw forbidden(
                "Opening rows requires transient user activation on the page",
              );
            // The calls of one handler, or of a loop, make one press.
            if (latest.used) throw forbidden("One press opens one thing");
            const opened = showRows(request.key, groups, days ?? undefined);
            if (opened) latest.used = true;
            return opened;
          },
        },
        // The page's own menu for a row the script marked, as on a plain table's
        // row. The frame says which row and where, and nothing else of it is read:
        // the host finds the key among the rows it gave this block, keeps the
        // place inside the frame and writes every item itself. It opens on the
        // reader's own press in this drawing, one press for one thing. It does not
        // wait for the arrival click to lapse (pastArrival): a press heard in this
        // drawing came after that click, and a menu refused for it would leave the
        // reader with none, as the frame has kept the browser's own away.
        menu: {
          frame: true,
          handler: (request: unknown) => {
            const row = rowAt(request);
            if (row === undefined)
              throw forbidden("A menu needs a row's key and a place");
            if (showMenu === undefined) return false;
            if (!pressed() || latest === undefined)
              throw forbidden(
                "A row's menu opens only on the reader's own press",
              );
            if (latest.used) throw forbidden("One press opens one thing");
            latest.used = true;
            return showMenu(row.key, row.at);
          },
        },
        // A hover box over the page, which this frame's edge would cut. Its words
        // are the script's, so it is text and a colour in the page's own tooltip,
        // with nothing to press (tip.ts), and only while the reader is in here.
        tip: {
          frame: true,
          handler: (request: unknown) => {
            if (!record(request)) throw forbidden("A tip is { title, rows }");
            if (request.content === null) {
              showTip?.(null, inside);
              return true;
            }
            if (!mayTip()) return false;
            const tip = tipOf(request);
            if (typeof tip === "string") throw forbidden(tip);
            return showTip?.(tip, inside, reader.pointing()) ?? false;
          },
        },
        fit: {
          frame: true,
          handler: (request: unknown) => {
            if (
              !record(request) ||
              typeof request.height !== "number" ||
              !Number.isFinite(request.height)
            )
              throw forbidden("A fit needs a height in pixels");
            // While it settles, or from a click that changed what it shows.
            const since = stream?.settling ?? started;
            if (performance.now() - since > FIT_SETTLES_MS && !pressed())
              throw forbidden(
                "A drawing fits its height as it draws an answer, or after a click",
              );
            const height = Math.min(
              FIT_MOST,
              Math.max(FIT_LEAST, Math.ceil(request.height)),
            );
            fit?.(height);
            return height;
          },
        },
        // Nothing is saved until the person presses the block's button.
        csv: {
          frame: true,
          handler: (request: unknown) => {
            csv?.(scriptCsv(request));
            return Promise.resolve(null);
          },
        },
      },
      middleware: [declaredDatasets(datasets, "on the block")],
    },
    frame: {
      setup: `var __anfraPlugin = { default(context) {
      // Strict, so a function the script puts in place of a built-in cannot read
      // which function called it and take the listeners below.
      "use strict";
      // A resize observer that runs out of time in a frame is no fault of the script.
      context.window.addEventListener("error", event => { if (!String(event.message).startsWith("ResizeObserver loop")) context.emit("failure", true); });
      context.window.addEventListener("unhandledrejection", () => context.emit("failure", true));
      // The page keeps its outline over this frame until the script shows
      // something: words, a picture, a mark or a loading shape of its own. A box
      // with nothing in it is not yet a drawing.
      const page = context.window.document;
      const visible = element => element !== null && (typeof element.checkVisibility !== "function" || element.checkVisibility());
      const showing = () => {
        if (page.body === null) return false;
        if ([...page.body.querySelectorAll("svg *, canvas, img, video, input, select, textarea, .mb-loading")].some(visible)) return true;
        const words = page.createTreeWalker(page.body, context.window.NodeFilter.SHOW_TEXT);
        while (words.nextNode() !== null) {
          const { data, parentElement } = words.currentNode;
          if (data.trim() !== "" && parentElement !== null && parentElement.closest("script, style, template, noscript") === null && visible(parentElement)) return true;
        }
        return false;
      };
      const check = () => {
        if (!showing()) return;
        watching.disconnect();
        context.window.removeEventListener("resize", check);
        context.emit("shown", true);
      };
      const watching = new context.window.MutationObserver(check);
      // In a block that is not on screen nothing counts as visible. A frame that
      // comes back gets its size then, with no change of its own to see.
      context.window.addEventListener("resize", check);
      watching.observe(page, {subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["class", "style", "hidden"]});
      // mb is Metrics Book's own name in the frame; Anfra stays the SDK's.
      const action = (name, body) => context.call("block.action", {name, body});
      // As a choice: the host has heard the press before it is asked to open.
      const open = async (key, page) => { await heard; return context.call("block.open", page === undefined ? key : {key, page}); };
      const records = (type, keys) => context.call("block.records", {type, keys});
      const recordList = (type, filter) => context.call("block.recordList", {type, filter});
      const csv = rows => context.call("block.csv", rows);
${HEARD_PRESSES}      const choose = async (name, value) => { await heard; return context.call("block.choose", {name, value}); };
      // The drawing's own height, unless it names one: the body holds what it drew.
      // A frame out of view is held back by the browser, so a drawing may draw
      // again, and ask, once the host takes no new height. The height it has
      // stands: a script that waits for the answer hears the refusal, and one
      // that does not has not failed.
      const fit = height => {
        const asked = typeof height === "number" ? height : context.window.document.body.scrollHeight;
        const answer = (async () => { await heard; return context.call("block.fit", {height: asked}); })();
        void (async () => { try { await answer; } catch { /* the script's to hear */ } })();
        return answer;
      };
      const data = ${settings};
      // Written in the frame, so hovering over marks costs no message to the host.
      const writer = ${figures?.writer ?? "(() => value => String(value))"};
      // What the host gave, as the page read described it; an update from the
      // host replaces it. No name is looked up: a metric not given is not
      // there for this reader.
      let given = ${names};
      let figures;
      let writeNumber;
      const settleFigures = () => {
        figures = { formats: given.formats, meanings: given.meanings, metrics: given.metrics };
        writeNumber = writer(figures.formats);
      };
      settleFigures();
      const format = (value, name, short) => writeNumber(value, String(name), short === true || (short !== null && typeof short === "object" && short.short === true));
      const meaning = name => Object.hasOwn(figures.meanings, String(name)) ? { ...figures.meanings[String(name)] } : undefined;
      // Which metric a name means is one rule, the host's own function.
      const resolveMetricKey = ${resolveMetricSource()};
      const keyOf = name => resolveMetricKey(Object.keys(figures.metrics), name);
      // What a metric is: its name and short name, first sentence, format and
      // kind of number, in the words a table column reads. A name that is not
      // a metric of this block, or that this reader may not see, answers
      // undefined; a bare name two datasets share is refused, asking for
      // dataset.metric. All text: write it with textContent.
      const metric = async name => {
        const key = keyOf(name);
        return key === undefined ? undefined : { ...figures.metrics[key] };
      };
      // A change as the table writes it: { change, text, arrow, tone, flat },
      // a share of the comparison, or points for a rate (as: "number" gives
      // the difference instead). tone is "better", "worse" or "neither" by the
      // metric's direction; a change that rounds to zero is flat. Undefined
      // when either number is missing or the comparison is zero.
      const change = async (name, value, base, as) => {
        const key = keyOf(name);
        if (key === undefined) return undefined;
        const found = await context.call("block.change", { name: key, value, base, as });
        return found === null ? undefined : found;
      };
      // A metric's name that opens what it means. Nothing marks it until the
      // pointer is on it. Pointing rests 150 ms and, like the keyboard's focus,
      // shows the metric's words and nothing else. A press, a tap or Enter asks
      // the host for its card, which holds the link to the metric's page; the
      // host opens it only on the reader's own press, and tells when it closed.
      // The words are the metric's own, drawn by the host. True when the name
      // is a metric of this block. Only the reader's own events count: a
      // script's are not trusted.
      const doc = context.window.document;
      let shown;
      let resting;
      let interacting = false;
      const interactive = () => { if (!interacting) { interacting = true; context.emit("interactive", true); } };
      const place = element => { const at = element.getBoundingClientRect(); return { left: at.left, top: at.top, width: at.width, height: at.height }; };
      const say = async (key, element, state) => {
        if (key !== null && state === "kept") await heard;
        try {
          const done = await context.call("block.name", key === null ? { key: null } : { key, box: place(element), state });
          if (done !== true && key !== null && shown?.element === element) shown = undefined;
        } catch { if (key !== null && shown?.element === element) shown = undefined; }
      };
      // A hover box the page draws over everything, so this frame's edge does not
      // cut it. A pointer moves more often than a screen draws, so one message a
      // frame goes to the host, with the latest box asked for; the calls made
      // meanwhile share its answer: true when it shows, or when the latest call
      // closed it. A script that waits for the answer hears a refusal, and one that
      // does not has not failed.
      let tipNext;
      let tipping;
      const tip = (content, at) => {
        tipNext = content === null || content === undefined ? { content: null } : { content, at };
        tipping ??= (async () => {
          await new Promise(resolve => { setTimeout(resolve, 16); });
          await heard;
          const asked = tipNext;
          tipping = undefined;
          return context.call("block.tip", asked);
        })();
        tipping.catch(() => { /* the script's to hear */ });
        return tipping;
      };
      const hideTip = () => { if (tipNext !== undefined && tipNext.content !== null) tip(null); };
      const hideName = () => { clearTimeout(resting); if (shown === undefined) return; shown = undefined; say(null); };
      const showName = (key, element, state) => { clearTimeout(resting); shown = { element, state }; say(key, element, state); };
      doc.addEventListener("pointerdown", event => { if (shown !== undefined && !(event.target instanceof context.window.Node && shown.element.contains(event.target))) hideName(); }, true);
      doc.addEventListener("keydown", event => { if (event.key === "Escape") { hideName(); hideTip(); } }, true);
      context.window.addEventListener("scroll", () => { hideName(); hideTip(); }, true);
      context.window.addEventListener("resize", hideName);
      // The host closed its card: the focus goes back to the name it opened from.
      context.on("nameclosed", info => {
        const was = shown;
        shown = undefined;
        clearTimeout(resting);
        if (info?.back === true && was?.element.isConnected) was.element.focus({ preventScroll: true });
      });
      // A screen reader hears the metric's own words with the name, as for a heading.
      const describe = (element, key) => { const found = figures.metrics[key]; if (found !== undefined) element.setAttribute("aria-description", found.name + ": " + found.text); };
      // One set of listeners for an element, however often it is named again.
      const named = new WeakMap();
      const metricName = (element, name) => {
        if (!(element instanceof context.window.Element)) throw new TypeError("mb.metricName takes the element that holds the name");
        // A bare name two datasets share leaves the element plain, not the whole drawing broken.
        let key;
        try { key = keyOf(name); } catch { return false; }
        if (key === undefined) return false;
        // A cell, a heading or a list item has a role of its own, which a button's
        // would take from a screen reader's table or list: name a span inside it.
        if (element.matches("th, td, tr, li, h1, h2, h3, h4, h5, h6, summary, table, ul, ol, img, [role]:not([role=button])") && !element.matches("a[href], button")) throw new TypeError("mb.metricName takes an element with no role of its own: name a span inside the " + element.localName);
        const had = named.get(element);
        if (had !== undefined) { had.key = key; describe(element, key); return true; }
        const mine = { key };
        named.set(element, mine);
        interactive();
        element.classList.add("mb-metric-name");
        const native = element.matches("a[href], button, input, select, textarea");
        if (!native && !element.matches("[tabindex]")) element.tabIndex = 0;
        if (!native && !element.hasAttribute("role")) element.setAttribute("role", "button");
        describe(element, key);
        element.addEventListener("pointerenter", event => {
          if (event.isTrusted !== true || event.pointerType !== "mouse" || shown !== undefined) return;
          clearTimeout(resting);
          resting = setTimeout(() => showName(mine.key, element, "pointed"), 150);
        });
        element.addEventListener("pointerleave", event => {
          if (event.pointerType !== "mouse") return;
          clearTimeout(resting);
          if (shown?.element === element && shown.state === "pointed") hideName();
        });
        element.addEventListener("click", event => { if (event.isTrusted === true) showName(mine.key, element, "kept"); });
        element.addEventListener("keydown", event => {
          if (event.isTrusted !== true || event.target !== element || native || (event.key !== "Enter" && event.key !== " ")) return;
          event.preventDefault();
          showName(mine.key, element, "kept");
        });
        element.addEventListener("focus", () => { if (shown === undefined && element.matches(":focus-visible")) showName(mine.key, element, "pointed"); });
        element.addEventListener("blur", () => { if (shown?.element === element && shown.state === "pointed") hideName(); });
        return true;
      };
      // The rows behind a number, on the reader's press: the metric of this
      // block and, for a number of one group, that group as {field, value}.
      // Give the days as { from, to } when the number is not the page's period
      // (a comparison, one point of a series): the host opens rows only for a
      // number it can name exactly, and answers false for any other.
      const rows = async (name, groups, days) => {
        const key = keyOf(name);
        if (key === undefined) return false;
        interactive();
        await heard;
        return context.call("block.rows", { key, groups, days });
      };
      // A row the script marks with data-mb-key, its key as the data gives it,
      // opens the page's menu for it: from a right click, the menu key or Shift
      // and F10, and a held finger as it lifts, since a browser counts a touch
      // as the reader's press only then. What is not sent stays with the
      // browser: a field, a link, text the reader has selected, a row without a key.
      let menus = ${JSON.stringify(menus)};
      let onText = false;
      let finger;
      let menuSince = -1000;
      const rowOf = event => {
        const at = event.target;
        if (!menus || event.isTrusted !== true || !(at instanceof context.window.Element)) return "";
        if (at.closest("input, textarea, select, a[href], [contenteditable]") !== null) return "";
        return at.closest("[data-mb-key]")?.getAttribute("data-mb-key") ?? "";
      };
      const selectedAt = ({ clientX: x, clientY: y }) => {
        const selection = context.window.getSelection();
        if (selection === null || selection.isCollapsed) return false;
        return Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index)).some(range => [...range.getClientRects()].some(box => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom));
      };
      const askMenu = async (key, x, y) => {
        hideName();
        hideTip();
        await heard;
        try { await context.call("block.menu", { key, x, y }); } catch { /* the page opened none */ }
      };
      const letGo = () => { clearTimeout(finger?.timer); finger = undefined; };
      context.window.addEventListener("pointerdown", event => {
        letGo();
        // Asked now: some browsers select the word under the pointer before they tell of the menu.
        onText = selectedAt(event);
        const key = event.pointerType === "touch" ? rowOf(event) : "";
        if (key === "") return;
        const mine = { id: event.pointerId, key, x: event.clientX, y: event.clientY, held: false };
        mine.timer = setTimeout(() => { mine.held = true; }, 500);
        finger = mine;
      }, true);
      context.window.addEventListener("pointermove", event => {
        if (finger !== undefined && event.pointerId === finger.id && Math.hypot(event.clientX - finger.x, event.clientY - finger.y) > 8) letGo();
      }, true);
      context.window.addEventListener("pointercancel", letGo, true);
      context.window.addEventListener("pointerup", event => {
        const was = finger;
        letGo();
        if (was === undefined || !was.held || event.pointerId !== was.id) return;
        menuSince = event.timeStamp;
        void askMenu(was.key, was.x, was.y);
      }, true);
      // The click that ends a held touch is not the script's.
      context.window.addEventListener("click", event => {
        if (event.timeStamp - menuSince < 1000) { event.preventDefault(); event.stopImmediatePropagation(); }
      }, true);
      context.window.addEventListener("contextmenu", event => {
        if (finger !== undefined) { finger.held = true; event.preventDefault(); return; }
        const key = onText ? "" : rowOf(event);
        onText = false;
        if (key === "") return;
        event.preventDefault();
        void askMenu(key, event.clientX, event.clientY);
      }, true);
      context.window.addEventListener("keydown", event => {
        if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
        const key = rowOf(event);
        if (key === "") return;
        event.preventDefault();
        const at = event.target.getBoundingClientRect();
        void askMenu(key, at.left + 12, at.bottom - 4);
      }, true);
      // A row with a menu is for the keyboard too, so the reader may Tab in.
      const marked = () => {
        if (!menus || page.querySelector("[data-mb-key]") === null) return;
        marking.disconnect();
        interactive();
      };
      const marking = new context.window.MutationObserver(marked);
      marking.observe(page, {subtree: true, childList: true, attributes: true, attributeFilter: ["data-mb-key"]});
      const block = { ...data, action, open };
      // A drawing that listens draws each later answer in place, in the same
      // document, so nothing reloads and the page does not move.
      const listeners = [];
      const onData = draw => {
        if (typeof draw !== "function") throw new TypeError("mb.onData takes the function that draws");
        listeners.push(draw);
        if (listeners.length === 1) context.emit("listening", true);
      };
      // The SDK swallows what a listener throws, so a draw that fails is told
      // here, first as a draw and then as any fault; the others still draw.
      const run = async draw => {
        try { await draw(block); }
        catch { context.emit("undrawn", true); context.emit("failure", true); }
      };
      context.on("data", update => {
        Object.assign(block, { data: update.data, chosen: update.chosen, choices: update.choices, pending: update.pending });
        if (update.figures !== undefined) {
          given = { metrics: {}, ...update.figures };
          settleFigures();
        }
        if (update.filters !== undefined) block.filters = update.filters;
        if (update.inputs !== undefined) block.inputs = update.inputs;
        if (update.menus !== undefined) menus = update.menus;
        marked();
        hideName();
        hideTip();
        for (const draw of [...listeners]) void run(draw);
      });
      context.window.mb = Object.freeze({ actions: Object.freeze([...data.actions]), action, open, records, recordList, csv, choose, fit, onData, format, meaning, metric, change, metricName, rows, tip, contract: data.contract });
      context.provide(block);
      const apply = theme => {
        context.window.document.documentElement.style.colorScheme = theme.scheme;
        context.window.document.documentElement.classList.toggle("dark", theme.scheme === "dark");
        Object.entries(theme.tokens).forEach(([key, value]) => context.window.document.documentElement.style.setProperty('--anfra-' + key, value));
      };
      apply(context.sdk.theme);
      context.sdk.theme.subscribe(apply);
    }};`,
    },
  };
}
