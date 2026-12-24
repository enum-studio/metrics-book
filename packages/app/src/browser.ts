/**
 * For the app's page: what it may ask of the Metrics Book page around it.
 *
 *   const mb = connect({ stack: "https://metrics.example.com" });
 *   const { theme, path } = await mb.ready;
 *   const orders = await mb.fetch("/api/orders");
 *
 * Call `connect` at the top of the page's first module script, not after an
 * `await` or in a chunk loaded later: Metrics Book takes the page for the app's
 * only when it says hello before its `load` event ends.
 */

/** The contract this package speaks, as `contract` in apps/<name>.yml names it. */
const CONTRACT = "trial-1";

export type Theme = "light" | "dark";

/** What the shell tells the page as it opens. */
export type Opened = {
  theme: Theme;
  /** A language tag such as `en`. */
  language: string;
  /** The path and query to show, such as `/orders/17`. */
  path: string;
  /** The names of the app's permissions the person holds. */
  permissions: readonly string[];
  /**
   * Each permission of the app's file by name, in the file's words, also those
   * the person lacks: what to say when the server refuses one.
   */
  labels: Readonly<Record<string, string>>;
};

/** What the shell says later, by name. `on` calls back with the value. */
export type Events = {
  theme: Theme;
  /** The person moved to another screen of the app from the sidebar, or went back. */
  path: string;
  permissions: readonly string[];
  /**
   * The person signs out of Metrics Book, or may no longer open the app. What
   * `mb.session` keeps ends by itself; end here what else your page holds of them.
   */
  ended: true;
};

export type Token = {
  token: string;
  /** Unix seconds. */
  expires_at: number;
  permissions: readonly string[];
};

/** One published record, as the person may see it. */
export type AppRecord = {
  id: string;
  key: string | null;
  fields: Readonly<Record<string, unknown>>;
  updated_at: string;
};

/** A value as a read takes it: a key, or a value of a filter. */
export type ReadValue = string | number | boolean;

/** What to ask of a read the app's file declares. Without any of it, all its rows. */
export type ReadAsk = {
  /** Values of the read's `rows` dimension: answer these rows. */
  keys?: readonly ReadValue[];
  /** By a dimension the read lists under `filters`: rows holding one of the values. */
  filters?: Readonly<Record<string, readonly ReadValue[]>>;
  /** A period of the project's filter bar, such as `year_to_date`. */
  period?: string;
};

export type ReadColumn = {
  /** The key of its values in each row. */
  name: string;
  kind: "dimension" | "metric";
  /** A metric's dataset. */
  dataset?: string;
  label: string;
  short_name?: string;
  description?: string;
  format: string | null;
  unit: string | null;
  /** Which way is better: `up`, `down` or neither said. */
  direction: string | null;
};

export type ReadCell = {
  /** As stored, or as masked. A number is a decimal string; null where there is none. */
  value: string | boolean | null;
  /** As a table draws it, except that a date stays YYYY-MM-DD. */
  short: string;
  /** In full. */
  full: string;
};

/** The answer of a read: governed numbers, as a table in Metrics Book has them. */
export type ReadAnswer = {
  read: string;
  /** Whose numbers these are: their rows, their masks. */
  for: { kind: "person" | "service_account"; id: string };
  /** The days the numbers cover, or null where no metric of the read has a date. */
  period: { name: string; from: string; to: string } | null;
  columns: readonly ReadColumn[];
  /** One object a row, by column name. A read without `rows` has one. */
  rows: readonly Readonly<Record<string, ReadCell>>[];
  /** Metrics left out for this person, and why. */
  withheld: readonly { name: string; code: string; message: string }[];
  /** Columns whose values arrive masked, and by which policy tag. */
  masked: readonly { name: string; tag: string; mask: string }[];
  /** False where the answer reached the row limit, so there may be more. */
  complete: boolean;
  /** How fresh the metrics are; null where nothing says. */
  freshness: Readonly<Record<string, unknown>> | null;
};

/**
 * A call that was refused. `code` is stable, and `message` is a sentence.
 *
 * From this package:
 * - `not_framed`: the page stands alone, outside Metrics Book
 * - `no_answer`: Metrics Book said nothing for 10 seconds
 * - `disconnected`: it closed the connection to this page
 * - `other_origin`: `fetch` was asked to send the token somewhere else
 *
 * From Metrics Book, for any call:
 * - `forbidden`: not declared in the app's file, a wrong argument, or no press
 *   of the person's where one is needed
 * - `too_many_calls`: slow down; `rate_limited` is the same for a minute's tokens
 * - `app_changed`: someone else signed in, or the app moved. The page is loaded again
 * - `unknown_call`, `not_available`: this version of Metrics Book has no such call
 * - `failed`: anything else. Try again
 *
 * `session` also: `ended` (the person signed out while it started) and
 * `other_person` (the page was drawn for someone else, and still is after it was
 * loaded again), and what your own server refuses with, such as `invalid_token`.
 *
 * `token` and `fetch` also: `app_not_found` (the person may no longer open the
 * app), `unauthorized` (signed out), `unavailable`, `unreachable` and `unknown`.
 *
 * `records` also: `unauthenticated` (signed out), `query_failed` (refused, or too
 * many reads this minute), `internal_server_error` and `connection_failed`.
 *
 * `read` also: `app_read_not_found` (the file names no such read, or the
 * person lacks its permission) and the codes of the API's refusal, such as `forbidden`,
 * `rate_limited`, `invalid_body` and `unavailable`, with its message.
 *
 * `action` also: `cancelled` (the person closed the dialog), and `forbidden`,
 * `unauthenticated`, `query_failed`, `internal_server_error` and
 * `connection_failed`. Where the API refused it, the message is one fixed
 * sentence: the person reads the API's own on the screen. `forbidden` also
 * covers an action that is not listed, a key where the action starts from nothing
 * or none where it needs one, and a call without the person's press.
 *
 * `sent` also: `not_found` (no send of this person's for an action of this app),
 * `apps.paused` and `app_not_found` (the app is paused, or the person may no longer
 * open it: the page is closed) and the codes of the API's refusal.
 */
export class CallRefused extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "CallRefused";
    this.code = code;
  }
}

/** An action of the app's file that the person may run now. */
export type AppAction = { name: string; label: string };

/** `unknown`: it may have gone through, so it is not to be done again blindly. */
export type SendStatus = "pending" | "sending" | "done" | "failed" | "unknown";

/** What a confirmed action came to: a send to follow, or a record written. */
export type ActionRan =
  { id: string; status: SendStatus } | { id?: never; status: "done" };

/** A value an action gives back: a text, a number, a yes or no, a day, an address or a table. */
export type SentValue =
  | string
  | number
  | boolean
  | null
  | readonly Readonly<Record<string, string | number | boolean | null>>[];

/** Where a send stands. */
export type SentStatus = {
  id: string;
  action: string;
  status: SendStatus;
  /**
   * What a send that is done gave back, by the names in the action's file, for 24
   * hours. Left out where the action gives nothing back, where only a part of it
   * was done or nobody can tell, and after that time.
   */
  result?: Readonly<Record<string, SentValue>>;
  /** Columns of a table in `result` whose values arrive masked, and by which policy tag. */
  masked?: readonly {
    result: string;
    column: string;
    tag: string;
    mask: string;
  }[];
};

/** What is known once `mb.session` has started. */
export type Session = {
  /**
   * Whether this browser keeps the app's cookie. Some keep none in a frame: then
   * the page goes on sending the token, with `mb.fetch`.
   */
  held: boolean;
};

export type MetricsBook = {
  /** What the page opens with. Refuses with `not_framed` when it stands alone. */
  readonly ready: Promise<Opened>;
  /** Calls back on each later change. Returns the function that stops it. */
  on<Name extends keyof Events>(
    name: Name,
    listener: (value: Events[Name]) => void,
  ): () => void;
  /**
   * Whether to draw a button. It protects nothing: the server refuses with
   * `need`. A permission the app's file does not declare is refused.
   */
  can(permission: string): Promise<boolean>;
  /**
   * Your server refused with `missing_permission`: Metrics Book says so itself,
   * with your app's name and the permission's words from its file. It refuses
   * a permission the file does not declare or the person holds, and a view. It
   * also refuses while your page lacks focus or a panel of Metrics Book's is
   * open, and says each permission once until your page is opened again.
   */
  missing(permission: string): Promise<void>;
  /** The title after the app's name. */
  title(text: string): Promise<void>;
  /** The page moved: its path and query, for the address bar. */
  path(path: string): Promise<void>;
  /** While true, the shell asks before the person leaves. */
  unsaved(unsaved: boolean): Promise<void>;
  /** A short message, drawn by the shell under the app's name. */
  notice(text: string): Promise<void>;
  /**
   * In a view on a page: how high its block is, a whole number from 60 to 800.
   * A view has `token`, `fetch`, `can` (its own permission), `notice` and `open`
   * beside it; `read`, `records` and actions refuse with `not_available`. An
   * app's own screen has no `height`.
   */
  height(pixels: number): Promise<void>;
  /**
   * Opens something listed under `links`, at one key; `null` for what takes
   * none. A page is its path, written exactly as the file has it. Another app's
   * entry under `opens` is `{ app, opens }`. Only on the person's own press.
   *
   * Another app refuses with `forbidden` (the link is not listed, the person
   * cannot open that app or lacks the entry's permission, or the key does not
   * fit), `apps.paused`, or `app_not_found` (stopped or taken from them since
   * this page was drawn). This page stays open.
   */
  open(
    key: string | number | null,
    to: string | { app: string; opens: string },
  ): Promise<void>;
  /**
   * A read listed under `reads`: governed numbers with the person's own rows
   * and masks. There is no query to send: the file names the metrics.
   */
  read(name: string, ask?: ReadAsk): Promise<ReadAnswer>;
  /** The records of a type listed under `records`, on 1 to 200 keys. */
  records(
    type: string,
    keys: string | number | readonly (string | number)[],
  ): Promise<{ records: readonly AppRecord[] }>;
  /** The actions listed under `actions` that the person may run now. */
  actions(): Promise<readonly AppAction[]>;
  /**
   * Runs a listed action on one object, such as an order by its number. One that
   * starts from nothing, a create or a lookup, takes no `key`, and any other needs
   * one: `forbidden` says which. Only on the person's own press. Metrics Book shows
   * them the values in its own dialog first, and checks their right again. One press
   * opens one dialog.
   */
  action(
    name: string,
    what?: { key?: string; fields?: Readonly<Record<string, unknown>> },
  ): Promise<ActionRan>;
  /**
   * Where a send stands, by the id `action` answered, and what it gave back once
   * it is done. Ask every few seconds until then.
   */
  sent(id: string): Promise<SentStatus>;
  /**
   * The signed statement of the person, for one call to the app's server. It
   * lives a minute, and calls made at the same moment share one. `fetch` sends
   * it for you: use this only for a call `fetch` cannot make, and send it
   * nowhere but to the app's own server.
   */
  token(): Promise<Token>;
  /**
   * `fetch` with a fresh token, to the page's own origin only. Another origin
   * is refused before a token is asked for, and a redirect is an error, so the
   * token cannot follow one.
   */
  fetch(input: string | URL, init?: RequestInit): Promise<Response>;
  /**
   * Keeps the person signed in to your server with a cookie, for an app that draws
   * its pages there. `path` is where your server answers with `session(request)`.
   * The page trades a new token for the cookie every 45 seconds while it is open
   * and in use. The cookie ends within two minutes of the last one, and at once
   * when Metrics Book refuses a token or says that the person signs out.
   *
   * `ready` resolves when the cookie holds, or when it is known that this browser
   * keeps none. Show nothing of the person before it. Where the server drew this
   * page for nobody or for someone else, the page is loaded again first, once, and
   * `ready` stays open until then. It rejects with why no session started: call
   * `session` again to try again.
   */
  session(path: string): { readonly ready: Promise<Session> };
};

/** The shell says "isn't answering" after the same time. */
const ANSWER_MS = 10_000;

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A page in use trades a new token this often: twice in the life of the cookie. */
const RENEW_MS = 45_000;
/** And this soon after a try that said nothing of the person. */
const RETRY_MS = 10_000;
/** What such a try is refused with. Any other refusal ends the session. */
const FAULTS: ReadonlySet<string> = new Set([
  "connection_failed",
  "failed",
  "internal",
  "keys_unavailable",
  "no_answer",
  "rate_limited",
  "too_many_calls",
  "unavailable",
  "unknown",
  "unreachable",
]);
/** Says to the page loaded next that it was loaded again for its session. */
const RELOADED = "mb.session.reloaded";

/** Whether this page was loaded again for its session; the next one was not. */
function wasReloaded(): boolean {
  try {
    const found = sessionStorage.getItem(RELOADED) !== null;
    sessionStorage.removeItem(RELOADED);
    return found;
  } catch {
    // Nothing can be remembered here, so the page could go round for ever.
    return true;
  }
}

/** Whether it says something of the person, and not that the next try may pass. */
const refusesPerson = (error: unknown) =>
  error instanceof CallRefused && !FAULTS.has(error.code);

function keepSession(address: URL, token: () => Promise<Token>) {
  let stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** When the last trade passed, also while the machine slept. */
  let renewed = -Infinity;
  let renewing = false;
  let running = false;

  /** Whose the cookie is, after the call. */
  const ask = async (init?: RequestInit): Promise<string | null> => {
    const response = await fetch(address, {
      signal: stop.signal,
      ...init,
      cache: "no-store",
      redirect: "error",
    });
    const answer: unknown = await response.json().catch(() => null);
    const said = record(answer) ? answer : {};
    if (
      response.ok &&
      (said.person === null || typeof said.person === "string")
    )
      return said.person;
    throw new CallRefused(
      typeof said.error === "string" ? said.error : "failed",
      typeof said.message === "string"
        ? said.message
        : `${address.pathname} answered ${String(response.status)}, not as session(request) does.`,
    );
  };
  const trade = async (given: Promise<Token>) => {
    const { signal } = stop;
    const { token: fresh } = await given;
    // Nothing is traded once the person signed out, whenever the token was made.
    signal.throwIfAborted();
    const person = await ask({
      method: "POST",
      headers: { Authorization: `Bearer ${fresh}` },
      signal,
    });
    renewed = Date.now();
    return person;
  };
  /** The cookie goes, also when this page does at the same moment. */
  const drop = async () => {
    renewed = -Infinity;
    clearTimeout(timer);
    // Where the server does not hear it, the cookie runs out by itself.
    await ask({ method: "DELETE", keepalive: true, signal: null }).catch(
      () => undefined,
    );
  };
  const later = (delay: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => void renew(), delay);
  };
  const renew = async () => {
    // A page nobody looks at lets its cookie run out, and starts again below.
    if (
      renewing ||
      (document.visibilityState === "hidden" && !document.hasFocus())
    )
      return;
    renewing = true;
    const { signal } = stop;
    try {
      await trade(token());
      later(RENEW_MS);
    } catch (error) {
      if (signal.aborted) return;
      if (refusesPerson(error)) await drop();
      else later(RETRY_MS);
    } finally {
      renewing = false;
    }
  };

  const start = async (): Promise<Session> => {
    const { signal } = stop;
    const again = wasReloaded();
    const given = token();
    given.catch(() => undefined);
    // Before the trade: whom the server drew this page for, if for anyone.
    const drawnFor = await ask({ signal });
    const person = await trade(given);
    // The browser may have kept nothing, or somebody else's.
    const held = (await ask({ signal })) === person;
    if (!held) await drop();
    if (drawnFor !== person && (held || drawnFor !== null)) {
      if (!again) {
        sessionStorage.setItem(RELOADED, "1");
        location.reload();
        return new Promise(() => undefined);
      }
      if (drawnFor !== null)
        throw new CallRefused(
          "other_person",
          "This page was drawn for someone else. Open the app again.",
        );
    }
    if (held) {
      running = true;
      later(RENEW_MS);
      document.addEventListener("visibilitychange", () => {
        if (Date.now() - renewed >= RENEW_MS) void renew();
      });
    }
    return { held };
  };
  return {
    ready: start().catch(async (error: unknown) => {
      // The cookie of the page before this one goes too.
      if (refusesPerson(error)) await drop();
      throw error;
    }),
    /** Metrics Book says so before the person's session there ends. */
    end() {
      stop.abort(
        new CallRefused(
          "ended",
          "The person signed out of Metrics Book, or may no longer open this app.",
        ),
      );
      stop = new AbortController();
      void drop();
      if (!running) return;
      // Not at once: their session may live a moment longer than this message. If
      // they stay signed in after all, the cookie is back with the next token.
      renewed = Date.now();
      later(RENEW_MS);
    },
  };
}

/** Says hello to the Metrics Book page around this one. Call it once. */
export function connect({
  stack,
}: {
  /** The origin of your Metrics Book, exactly: `https://metrics.example.com`. */
  stack: string;
}): MetricsBook {
  if (URL.parse(stack)?.origin !== stack)
    throw new Error(
      "stack must be an exact origin such as https://metrics.example.com, with no path or trailing slash",
    );
  const shell = window.parent;
  const { promise: ready, resolve, reject } = Promise.withResolvers<Opened>();
  // A page that only makes calls never looks at it.
  ready.catch(() => undefined);
  const waiting = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: unknown) => void }
  >();
  const listeners: {
    [Name in keyof Events]: Set<(value: Events[Name]) => void>;
  } = {
    theme: new Set(),
    path: new Set(),
    permissions: new Set(),
    ended: new Set(),
  };
  let port: MessagePort | undefined;
  let closed = false;
  let last = 0;

  const disconnected = () =>
    new CallRefused(
      "disconnected",
      "Metrics Book closed the connection to this page.",
    );
  const receive = ({ data }: MessageEvent<unknown>) => {
    if (!record(data)) return;
    if (typeof data.event === "string") {
      if (Object.hasOwn(listeners, data.event))
        for (const listener of listeners[data.event as keyof Events])
          (listener as (value: unknown) => void)(data.value);
      return;
    }
    const call = typeof data.id === "number" ? waiting.get(data.id) : undefined;
    if (call === undefined) return;
    waiting.delete(data.id as number);
    if (data.ok === true) {
      call.resolve(data.value);
      return;
    }
    const { code, message } = record(data.error) ? data.error : {};
    call.reject(new CallRefused(String(code), String(message)));
  };

  if (shell === window)
    reject(
      new CallRefused(
        "not_framed",
        "This page is not open inside Metrics Book. Open it from the sidebar there.",
      ),
    );
  else {
    const greeted = (event: MessageEvent<unknown>) => {
      // The window and the origin: any page may frame or message this one.
      if (event.source !== shell || event.origin !== stack) return;
      const { data } = event;
      const [given] = event.ports;
      if (
        !record(data) ||
        data.type !== "mb.port" ||
        data.contract !== CONTRACT ||
        given === undefined
      )
        return;
      window.removeEventListener("message", greeted);
      port = given;
      port.onmessage = receive;
      port.addEventListener("close", () => {
        closed = true;
        for (const call of waiting.values()) call.reject(disconnected());
        waiting.clear();
      });
      const { theme, language, path, permissions, labels } = data as Opened;
      resolve({ theme, language, path, permissions, labels });
    };
    window.addEventListener("message", greeted);
    if (document.readyState === "complete")
      console.warn(
        "@metrics-book/app: connect() ran after the page's load event. Call it at the top of the first module script, or Metrics Book may drop the connection.",
      );
    // To that exact origin, so a page that frames this one hears nothing.
    shell.postMessage({ type: "mb.hello", contract: CONTRACT }, stack);
  }

  /** The port, or a refusal when the shell says nothing. It may still answer later. */
  const opened = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const silence = new Promise<never>((_, refuse) => {
      timer = setTimeout(() => {
        refuse(
          new CallRefused(
            "no_answer",
            `Metrics Book at ${stack} did not answer. Is that the address this app is open in?`,
          ),
        );
      }, ANSWER_MS);
    });
    try {
      await Promise.race([ready, silence]);
    } finally {
      clearTimeout(timer);
    }
  };
  const call = async (name: string, args?: unknown): Promise<unknown> => {
    if (port === undefined) await opened();
    if (port === undefined || closed) throw disconnected();
    const id = (last += 1);
    const answer = Promise.withResolvers<unknown>();
    // First: an argument that cannot be sent throws here and waits for nothing.
    port.postMessage({ id, call: name, args });
    waiting.set(id, answer);
    return answer.promise;
  };
  // Metrics Book counts each call for a token, five at once and then one a
  // second, so those of one moment share one. The next asks for a fresh one.
  let asked: Promise<Token> | undefined;
  const token = () =>
    (asked ??= (call("token") as Promise<Token>).finally(() => {
      asked = undefined;
    }));

  let kept: { readonly ready: Promise<Session> } | undefined;

  return {
    ready,
    on(name, listener) {
      listeners[name].add(listener);
      return () => {
        listeners[name].delete(listener);
      };
    },
    can: (permission) => call("can", permission) as Promise<boolean>,
    async title(text) {
      await call("title", text);
    },
    async path(path) {
      await call("path", path);
    },
    async unsaved(unsaved) {
      await call("unsaved", unsaved);
    },
    async notice(text) {
      await call("notice", text);
    },
    async height(pixels) {
      await call("height", pixels);
    },
    async missing(permission) {
      await call("missing", permission);
    },
    async open(key, to) {
      await call(
        "open",
        typeof to === "string"
          ? { key, page: to }
          : { key, app: to.app, opens: to.opens },
      );
    },
    read: (name, ask) =>
      call("read", { read: name, ...ask }) as Promise<ReadAnswer>,
    records: (type, keys) =>
      call("records", { type, keys }) as Promise<{
        records: readonly AppRecord[];
      }>,
    actions: () => call("actions") as Promise<readonly AppAction[]>,
    action: (name, what) =>
      call("action", { ...what, name }) as Promise<ActionRan>,
    sent: (id) => call("sent", id) as Promise<SentStatus>,
    token,
    async fetch(input, init) {
      const url = new URL(input, location.href);
      if (url.origin !== location.origin)
        throw new CallRefused(
          "other_origin",
          `mb.fetch sends the person's token to ${location.origin} alone, not to ${url.origin}.`,
        );
      // Asked first: the request's own headers and body are read after it.
      const { token: fresh } = await token();
      const headers = new Headers(init?.headers);
      headers.set("Authorization", `Bearer ${fresh}`);
      return fetch(url, { ...init, headers, redirect: "error" });
    },
    session(path) {
      if (kept === undefined) {
        const address = new URL(path, location.href);
        if (address.origin !== location.origin)
          throw new CallRefused(
            "other_origin",
            `mb.session sends the person's token to ${location.origin} alone, not to ${address.origin}.`,
          );
        const { ready, end } = keepSession(address, token);
        kept = { ready };
        // Also of one that did not start: the cookie may be there from before.
        listeners.ended.add(end);
        ready.catch(() => {
          kept = undefined;
        });
      }
      return kept;
    },
  };
}
