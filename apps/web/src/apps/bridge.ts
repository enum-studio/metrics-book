/*
 * The channel between our signed-in page and an app's page on another origin
 * (D12). The app's page says hello on its window; from then on both talk over
 * one private port, so no other window hears or speaks.
 *
 *   app  -> window  {type: "mb.hello", contract}
 *   shell -> window {type: "mb.port", contract, theme, language, path, permissions, labels} and one port
 *   app  -> port    {id, call, args}      `args` is the call's one argument
 *   app  -> port    {event: "leaving"}    the page goes, as its last word
 *   shell -> port   {id, ok: true, value} or {id, ok: false, error: {code, message}}
 *   shell -> port   {event: "theme" | "path" | "permissions" | "ended" | "nameclosed", value}
 *
 * Nothing here trusts what it is sent: a message counts only from the frame's
 * own window and the declared origin, and each call is judged where it is run
 * (calls.ts).
 */

export const CONTRACT = "trial-1";

/** What the app is told with its port. */
export type Hello = {
  theme: string;
  language: string;
  path: string;
  permissions: readonly string[];
  /** The app's own words for each permission of its file, by name. */
  labels: Readonly<Record<string, string>>;
};

/**
 * `ended`: the person signs out, or may no longer open the app. `nameclosed`:
 * the shell closed a metric's card.
 */
export type AppEvent =
  "theme" | "path" | "permissions" | "ended" | "nameclosed";

export type Call = (args: unknown, signal: AbortSignal) => unknown;

/** A refusal the app can act on. */
export class CallRefused extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * So many of a thing at once, and then so many a second. A bucket belongs to
 * the frame and not to a port, or a new hello would fill it again.
 */
export function bucket(burst: number, perSecond: number) {
  let left = burst;
  let at = performance.now();
  return () => {
    const now = performance.now();
    left = Math.min(burst, left + ((now - at) / 1000) * perSecond);
    at = now;
    if (left < 1) return false;
    left -= 1;
    return true;
  };
}

/** A screen of buttons asks `can` often; a loop asks far more often than this. */
const CALLS = { burst: 300, perSecond: 60 };
/**
 * A page says hello once as it loads, and an app that draws its pages on its
 * server loads one at each press. As many as an app may ask for tokens.
 */
const HELLOS = { burst: 10, perSecond: 1 };
/** Calls that wait for an answer at the same time. */
const MOST_WAITING = 50;
/** Calls refused as too many before the shell stops listening. */
const MOST_REFUSED = 1000;
const MAX_ID = 128;

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const callId = (id: unknown): id is string | number =>
  (typeof id === "string" && id.length <= MAX_ID) || Number.isSafeInteger(id);

/** What the app is told of a failure: a code and a sentence, never the error itself. */
function told(error: unknown) {
  const code: unknown =
    error instanceof Error ? Reflect.get(error, "code") : undefined;
  return typeof code === "string" && error instanceof Error
    ? { code, message: error.message }
    : { code: "failed", message: "The call failed. Try again." };
}

export type Bridge = {
  /** The frame loaded a document: one that has not said hello closes the port. */
  loaded: () => void;
  send: (event: AppEvent, value: unknown) => void;
  close: () => void;
};

export function openBridge({
  view,
  origin,
  hello,
  calls,
  unlisted,
  onOpen,
  onClose,
}: {
  /** The frame's window as it is now. */
  view: () => MessageEventSource | Window | null | undefined;
  /** The app's declared origin, exactly. */
  origin: string;
  hello: () => Hello;
  calls: Readonly<Record<string, Call>>;
  /** The refusal of a call outside `calls`, where "no such call" would mislead. */
  unlisted?: (call: string) => CallRefused;
  /** The app's page has its port. */
  onOpen: () => void;
  /** The port closed while the frame stands. */
  onClose: () => void;
}): Bridge {
  let open: { port: MessagePort; stop: AbortController } | undefined;
  // Whether a hello came since the last document finished loading, from a page
  // that has not said it leaves.
  let greeted = false;
  let waiting = 0;
  let refused = 0;
  const mayCall = bucket(CALLS.burst, CALLS.perSecond);
  const mayGreet = bucket(HELLOS.burst, HELLOS.perSecond);

  const shut = () => {
    if (open === undefined) return;
    const { port, stop } = open;
    open = undefined;
    port.onmessage = null;
    port.removeEventListener("close", gone);
    port.close();
    stop.abort();
  };
  /** The other end is no more: the document that said hello has gone. */
  const gone = ({ target }: Event) => {
    if (open?.port === target) drop();
  };
  const drop = () => {
    if (open === undefined) return;
    shut();
    onClose();
  };

  const answer = async (
    port: MessagePort,
    signal: AbortSignal,
    data: unknown,
  ) => {
    // An answer goes to the port that asked, and to none once it is closed.
    const post = (message: Record<string, unknown>) => {
      if (open?.port === port) port.postMessage(message);
    };
    const tooMany = !mayCall() || waiting >= MOST_WAITING;
    // It is not going to stop: the frame then stands without a bridge.
    if (tooMany && (refused += 1) > MOST_REFUSED) {
      drop();
      return;
    }
    if (!record(data) || !callId(data.id) || typeof data.call !== "string")
      return;
    const { id, call, args } = data;
    if (tooMany) {
      post({
        id,
        ok: false,
        error: {
          code: "too_many_calls",
          message: "Too many calls at once. Wait for the answers.",
        },
      });
      return;
    }
    const run = Object.hasOwn(calls, call) ? calls[call] : undefined;
    waiting += 1;
    try {
      if (run === undefined)
        throw (
          unlisted?.(call) ??
          new CallRefused("unknown_call", "There is no such call.")
        );
      const value = await run(args, signal);
      post({ id, ok: true, value: value ?? null });
    } catch (error) {
      post({ id, ok: false, error: told(error) });
    } finally {
      waiting -= 1;
    }
  };

  const listen = (event: MessageEvent) => {
    const window = view();
    // The window and the origin: a frame that moved is the same window with
    // another origin, and another frame of the app is another window.
    if (window == null || event.source !== window || event.origin !== origin)
      return;
    const data: unknown = event.data;
    if (
      !record(data) ||
      data.type !== "mb.hello" ||
      data.contract !== CONTRACT ||
      !mayGreet()
    )
      return;
    shut();
    const { port1: port, port2 } = new MessageChannel();
    const stop = new AbortController();
    open = { port, stop };
    greeted = true;
    port.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (open?.port !== port) return;
      // A page somebody leaves before it has loaded has no load event, so the
      // next one is another page's. That page's hello or its load closes the
      // port, not this: an app whose server draws its pages would blink. Said
      // again it counts as a call, so a loop of it ends like any other.
      if (greeted && record(data) && data.event === "leaving") greeted = false;
      else void answer(port, stop.signal, data);
    };
    // A page that says hello after its load looks, at the next load, like the
    // page that load belongs to. It says so itself as it leaves, or its port
    // does: that closes with the page, in a browser that reports it. The
    // contract asks for a hello before the load ends.
    port.addEventListener("close", gone);
    // The browser drops this if the frame has moved to another origin since.
    (window as Window).postMessage(
      { type: "mb.port", contract: CONTRACT, ...hello() },
      origin,
      [port2],
    );
    onOpen();
  };
  addEventListener("message", listen);

  return {
    loaded() {
      if (!greeted) drop();
      greeted = false;
    },
    send(event, value) {
      open?.port.postMessage({ event, value });
    },
    close() {
      removeEventListener("message", listen);
      shut();
    },
  };
}
