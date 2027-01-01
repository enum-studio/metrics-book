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

/** Which records to list. Without any of it, the most recently updated. */
export type RecordFilter = {
  /** Up to four choice fields, each with one of its declared options. */
  where?: Readonly<Record<string, string>>;
  /** For a type attached to a metric, with `from` and `to` as `YYYY-MM-DD`. */
  metric?: string;
  from?: string;
  to?: string;
  /** One entity's key. */
  key?: string;
  /** 1 to 200; 50 by default. */
  pageSize?: number;
  /** The `next_cursor` of the page before, unchanged. */
  cursor?: string;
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
  period: {
    name: string;
    from: string;
    to: string;
    /**
     * There where a period to date has no complete day yet, so the days are those
     * of the one before it: why, as a sentence to show beside them.
     */
    stepped_back?: string;
  } | null;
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

/** A change as a table of Metrics Book writes it. */
export type Change = {
  /** A share of the comparison, points of a rate, or the difference. */
  change: number;
  text: string;
  arrow: string;
  /** By which way is good for the metric. */
  tone: "better" | "worse" | "neither";
  /** Rounds to zero at the shown precision. */
  flat: boolean;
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
 * `session` also: `ended` (the person signed out while it started), `invalid_token`
 * (your own server refused the token), `not_available` (a view on a page has no
 * session) and `other_person` (your server still draws the page for someone else,
 * or for nobody, after it was loaded again).
 *
 * `token` and `fetch` also: `app_not_found` (the person may no longer open the
 * app), `unauthorized` (signed out), `unavailable`, `unreachable` and `unknown`.
 *
 * `records` and `recordList` also: `unauthenticated` (signed out), `query_failed` (refused, or too
 * many reads this minute), `internal_server_error` and `connection_failed`.
 *
 * `format`, `change` and `metricName` refuse with `forbidden` a name that is not
 * a metric of one of the app's reads that the person may see, and a value that is
 * no number.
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
   * beside it; `read`, `format`, `change`, `metricName`, `records`, `recordList` and
   * actions refuse with `not_available`. An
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
  /**
   * A number of a metric in one of the app's reads, as a table writes it; with
   * `short` (`true` or `{short: true}`), a large one as a tile does (`1.2m`). A read's cells are written
   * already: this is for a figure your page works out, a handful at a time.
   * The metric is its name, or `dataset.metric` where two datasets share one.
   */
  format(
    value: number | string | null,
    name: string,
    short?: boolean | { short?: boolean },
  ): Promise<string>;
  /**
   * The change from `base` to `value` as a table writes it, with its tone.
   * A rate changes in points and anything else in a share of `base`; with
   * `"number"` it is the difference. Undefined where either number is missing
   * or `base` is zero.
   */
  change(
    name: string,
    value: number | string | null,
    base: number | string | null,
    as?: "percent" | "number",
  ): Promise<Change | undefined>;
  /**
   * Makes an element the metric's name, as in a block of Metrics Book: pointing
   * at it or reaching it with the keyboard shows what the metric means, and a
   * press keeps that card open with the way to the metric's page. Metrics Book
   * draws the card over your page. Give it a `span` around the name, a link or
   * a button, not a heading or a cell. False where the name is no metric of the
   * app's reads that this person may see: the element then stays as it was.
   */
  metricName(element: Element, name: string): Promise<boolean>;
  /** The records of a type listed under `records`, on 1 to 200 keys. */
  records(
    type: string,
    keys: string | number | readonly (string | number)[],
  ): Promise<{ records: readonly AppRecord[] }>;
  /**
   * One page of the records of a type listed under `records`, by filter. A page
   * can hold fewer than `pageSize` while `next_cursor` is set, so read on until
   * it is null. Refused without `key` where the type's key column carries a policy
   * tag, whoever is signed in: a list would hand your app keys it does not hold.
   */
  recordList(
    type: string,
    filter?: RecordFilter,
  ): Promise<{
    records: readonly AppRecord[];
    next_cursor: string | null;
  }>;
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
   * its pages there. `path` is where your server answers with `session(request)`,
   * and `drawnFor` the `id` of the person it drew this page for, as it wrote it into
   * the page, or nothing for nobody. The page trades a new token for the cookie every
   * 45 seconds while it is open and in use. The cookie ends within two minutes of the
   * last one, and at once when Metrics Book refuses a token or says that the person
   * signs out.
   *
   * Show nothing of the page before it resolves. It does so at once where the page
   * was drawn for the person in front of it. Where it was drawn for nobody or for
   * someone else, the page is loaded again first, once, and the promise stays open.
   * What may pass, such as your server not answering, is tried again for about 20 seconds.
   * It rejects with why no session started: say so, and call `session` again or load
   * the page again to try again.
   */
  session(
    path: string,
    page: { drawnFor: string | null | undefined },
  ): Promise<Session>;
};

/** The shell says "isn't answering" after the same time. */
const ANSWER_MS = 10_000;

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A page in use trades a new token this often: twice in the life of the cookie. */
const RENEW_MS = 45_000;
/** And this soon after a try that said nothing of the person. */
const RETRY_MS = 10_000;
/** One trade takes no longer than this, the token and the app's server together. */
const TRADE_MS = 10_000;
/** The first is tried again sooner, since nothing is shown yet, and given up after this. */
const START_MS = 20_000;
/**
 * What Metrics Book refuses such a try with. Any other refusal of its ends the
 * session. The app's own server ends it with 401 and 403 alone (`ask`).
 */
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

/** Whom a token names. It came from Metrics Book itself, and the app's server checks it. */
function personOf(token: string): string {
  const text = (token.split(".")[1] ?? "")
    .replaceAll("-", "+")
    .replaceAll("_", "/");
  const bytes = Uint8Array.from(atob(text), (each) => each.charCodeAt(0));
  const claims: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (record(claims) && typeof claims.sub === "string") return claims.sub;
  throw new CallRefused("failed", "The token names nobody.");
}

/** What is waited for, or why the signal says to wait no longer. */
function unless<Value>(signal: AbortSignal, asked: Promise<Value>) {
  return new Promise<Value>((resolve, reject) => {
    const stopped = () => {
      reject(signal.reason as Error);
    };
    if (signal.aborted) stopped();
    signal.addEventListener("abort", stopped, { once: true });
    asked.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", stopped);
    });
  });
}

function keepSession(
  address: URL,
  {
    token,
    drawnFor,
    notInView,
  }: {
    token: () => Promise<Token>;
    drawnFor: string | undefined;
    /** Refuses in a view on a page, whose token is for its one part. */
    notInView: () => Promise<void>;
  },
) {
  let stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** When the token of the last trade that passed was asked for. */
  let renewed = -Infinity;
  let renewing = false;
  let running = false;
  /** Whose cookie this page may drop: whom it was drawn for, then its newest token's. */
  let known = drawnFor;

  /** Whose the cookie is, after the call. */
  const ask = async (init: RequestInit): Promise<string | null> => {
    const response = await fetch(address, {
      ...init,
      cache: "no-store",
      redirect: "error",
    }).catch(() => {
      init.signal?.throwIfAborted();
      // The browser's own words for it say nothing to the person who reads them.
      throw new CallRefused(
        "unreachable",
        "This app's server could not be reached. Try again.",
      );
    });
    const answer: unknown = await response.json().catch(() => null);
    const said = record(answer) ? answer : {};
    if (
      response.ok &&
      (said.person === null || typeof said.person === "string")
    )
      return said.person;
    throw new CallRefused(
      // By the status alone: whatever stands before the app has words of its own.
      response.status === 401 || response.status === 403
        ? "invalid_token"
        : "failed",
      typeof said.message === "string"
        ? said.message
        : `${address.pathname} answered ${String(response.status)}, not as session(request) does.`,
    );
  };
  /** Runs one try, which ends with the session and in good time, whatever hangs. */
  const within = async <Value>(
    run: (signal: AbortSignal) => Promise<Value>,
  ): Promise<Value> => {
    const late = new AbortController();
    const timeout = setTimeout(() => {
      late.abort(
        new CallRefused(
          "no_answer",
          "No new session within 10 seconds. Try again.",
        ),
      );
    }, TRADE_MS);
    const signal = AbortSignal.any([stop.signal, late.signal]);
    try {
      return await unless(signal, run(signal));
    } finally {
      clearTimeout(timeout);
    }
  };
  /** A new token, whom it names and when it was asked for. */
  const newToken = async (signal: AbortSignal) => {
    const at = Date.now();
    const { token: fresh } = await unless(signal, token());
    known = personOf(fresh);
    return { fresh, at, person: known };
  };
  type Given = Awaited<ReturnType<typeof newToken>>;
  const trade = async ({ fresh, at }: Given, signal: AbortSignal) => {
    // Nothing is traded once the person signed out, whenever the token was made.
    signal.throwIfAborted();
    await ask({
      method: "POST",
      headers: { Authorization: `Bearer ${fresh}` },
      signal,
    });
    signal.throwIfAborted();
    renewed = at;
  };
  /** The cookie goes, also when this page does at the same moment. */
  const drop = async () => {
    renewed = -Infinity;
    clearTimeout(timer);
    // Where the server does not hear it, the cookie runs out by itself.
    await within((signal) =>
      ask({
        method: "DELETE",
        keepalive: true,
        signal,
        ...(known !== undefined && {
          headers: { "Mb-Person": encodeURIComponent(known) },
        }),
      }),
    ).catch(() => undefined);
  };
  const later = (delay: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => void renew(), delay);
  };
  /** Trades this token, or a new one, and sets the time of the next. */
  const keep = async (given?: Given) => {
    if (renewing) return;
    renewing = true;
    const { signal } = stop;
    try {
      await within(async (signal) => {
        await trade(given ?? (await newToken(signal)), signal);
      });
      later(renewed + RENEW_MS - Date.now());
    } catch (error) {
      if (signal.aborted) return;
      if (refusesPerson(error)) await drop();
      else later(RETRY_MS);
    } finally {
      renewing = false;
    }
  };
  const renew = async () => {
    // A page nobody looks at lets its cookie run out, and starts again below.
    if (document.visibilityState === "hidden" && !document.hasFocus()) return;
    await keep();
  };

  /** Whether the page was loaded again. Not known before it is known to be no view. */
  let again: boolean | undefined;
  /** One try to start. */
  const open = async (signal: AbortSignal): Promise<Session | "reload"> => {
    await unless(signal, notInView());
    again ??= wasReloaded();
    const given = await newToken(signal);
    if (given.person === drawnFor) {
      // The server knew them by the cookie, so it holds: the page is shown, and the
      // trade goes on behind it.
      running = true;
      document.addEventListener("visibilitychange", () => {
        if (Date.now() - renewed >= RENEW_MS) void renew();
      });
      void keep(given);
      return { held: true };
    }
    await trade(given, signal);
    if (drawnFor === undefined) {
      // The browser may have kept nothing, or somebody else's.
      const held = (await ask({ signal })) === given.person;
      if (!held) {
        await drop();
        return { held };
      }
    }
    if (!again) return "reload";
    throw new CallRefused(
      "other_person",
      drawnFor === undefined
        ? "The cookie holds, and your server still draws this page for nobody. Does it write the person's id into the page?"
        : "This page was drawn for someone else. Open the app again.",
    );
  };
  const start = async (): Promise<Session> => {
    const began = Date.now();
    for (let wait = 1_000; ; wait = Math.min(2 * wait, RETRY_MS)) {
      const { signal } = stop;
      try {
        const found = await within(open);
        if (found !== "reload") return found;
        sessionStorage.setItem(RELOADED, "1");
        location.reload();
        return await new Promise<never>(() => undefined);
      } catch (error) {
        if (refusesPerson(error)) {
          // The cookie of the page before this one goes too, but never for a view:
          // it is the whole app's.
          if (again !== undefined && !signal.aborted) await drop();
          throw error;
        }
        if (Date.now() + wait - began > START_MS) throw error;
        await unless(
          signal,
          new Promise((resolve) => setTimeout(resolve, wait)),
        );
      }
    }
  };
  return {
    ready: start(),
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

/** How long the pointer rests on a metric's name before its words show. */
const REST_MS = 150;
/** Elements with a role of their own, which a button's would take from them. */
const OWN_ROLE =
  "th, td, tr, li, h1, h2, h3, h4, h5, h6, summary, table, ul, ol, img, [role]:not([role=button])";

/**
 * `mb.metricName`, as a drawn block has it. The page marks the element and says
 * when it is pointed at, pressed or left, with the name and where the element
 * stands. Metrics Book draws the card: the page is told nothing of it.
 */
function namedMetrics(
  call: (name: string, args: unknown) => Promise<unknown>,
  onClosed: (closed: (back: boolean) => void) => void,
) {
  type State = "pointed" | "kept";
  type Shown = { element: HTMLElement; state: State };
  let shown: Shown | undefined;
  let resting: ReturnType<typeof setTimeout> | undefined;
  /** The element the focus is given back to, which opens no card by it. */
  let returning: Element | undefined;
  let watching = false;
  /** Each element's metric, so naming it again adds no listener. */
  const named = new WeakMap<Element, { name: string }>();
  /** Each name is asked about once: a table repeats its names. */
  const known = new Map<string, Promise<boolean>>();

  const say = async (args: object, element?: Element) => {
    const opened = await call("metricName", args).catch(() => false);
    if (opened !== true && element !== undefined && shown?.element === element)
      shown = undefined;
  };
  const hide = () => {
    clearTimeout(resting);
    if (shown === undefined) return;
    shown = undefined;
    void say({ state: "left" });
  };
  const show = (element: HTMLElement, name: string, state: State) => {
    clearTimeout(resting);
    shown = { element, state };
    const { left, top, width, height } = element.getBoundingClientRect();
    void say({ name, state, box: { left, top, width, height } }, element);
  };
  const watch = () => {
    if (watching) return;
    watching = true;
    onClosed((back) => {
      const was = shown;
      shown = undefined;
      clearTimeout(resting);
      if (!back || was?.element.isConnected !== true) return;
      returning = was.element;
      was.element.focus({ preventScroll: true });
      returning = undefined;
    });
    document.addEventListener(
      "pointerdown",
      (event) => {
        if (shown && !shown.element.contains(event.target as Node)) hide();
      },
      true,
    );
    document.addEventListener(
      "keydown",
      (event) => {
        if (event.key === "Escape") hide();
      },
      true,
    );
    window.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") hide();
    });
  };
  const listen = (element: HTMLElement, mine: { name: string }) => {
    const native = element.matches("a[href], button, input, select, textarea");
    if (!native && !element.matches("[tabindex]")) element.tabIndex = 0;
    if (!native && !element.hasAttribute("role"))
      element.setAttribute("role", "button");
    element.classList.add("mb-metric-name");
    element.addEventListener("pointerenter", (event) => {
      if (!event.isTrusted || event.pointerType !== "mouse" || shown) return;
      clearTimeout(resting);
      resting = setTimeout(() => {
        show(element, mine.name, "pointed");
      }, REST_MS);
    });
    element.addEventListener("pointerleave", (event) => {
      if (event.pointerType !== "mouse") return;
      clearTimeout(resting);
      if (shown?.element === element && shown.state === "pointed") hide();
    });
    element.addEventListener("click", (event) => {
      if (event.isTrusted) show(element, mine.name, "kept");
    });
    element.addEventListener("keydown", (event) => {
      if (
        !event.isTrusted ||
        event.target !== element ||
        native ||
        (event.key !== "Enter" && event.key !== " ")
      )
        return;
      event.preventDefault();
      show(element, mine.name, "kept");
    });
    element.addEventListener("focus", () => {
      if (!shown && returning !== element && element.matches(":focus-visible"))
        show(element, mine.name, "pointed");
    });
    element.addEventListener("blur", () => {
      if (shown?.element === element && shown.state === "pointed") hide();
    });
  };

  return async (given: Element, name: string): Promise<boolean> => {
    const element = given as HTMLElement | null;
    if (element?.nodeType !== 1)
      throw new TypeError(
        "mb.metricName takes the element that holds the name",
      );
    if (element.matches(OWN_ROLE) && !element.matches("a[href], button"))
      throw new TypeError(
        `mb.metricName takes an element with no role of its own: name a span inside the ${element.localName}`,
      );
    let asked = known.get(name);
    if (asked === undefined) {
      asked = call("metricName", { name, state: "named" }).then(
        () => true,
        (error: unknown) => {
          known.delete(name);
          if (error instanceof CallRefused && error.code === "forbidden")
            return false;
          throw error;
        },
      );
      known.set(name, asked);
    }
    if (!(await asked)) return false;
    const had = named.get(element);
    if (had !== undefined) {
      had.name = name;
      return true;
    }
    const mine = { name };
    named.set(element, mine);
    watch();
    listen(element, mine);
    return true;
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
  /** Set below, once the page names a metric. */
  let cardClosed: ((back: boolean) => void) | undefined;
  const receive = ({ data }: MessageEvent<unknown>) => {
    if (!record(data)) return;
    if (data.event === "nameclosed") {
      cardClosed?.(record(data.value) && data.value.back === true);
      return;
    }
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
      // The shell cannot see a page go that somebody leaves before it has
      // loaded. A page the browser keeps comes back with its port, so it stays.
      window.addEventListener("pagehide", ({ persisted }) => {
        if (!persisted) given.postMessage({ event: "leaving" });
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
  // One that is never answered holds up no other.
  let asked: { at: number; answer: Promise<Token> } | undefined;
  const token = () => {
    if (asked !== undefined && Date.now() - asked.at < ANSWER_MS)
      return asked.answer;
    const mine = {
      at: Date.now(),
      answer: (call("token") as Promise<Token>).finally(() => {
        if (asked === mine) asked = undefined;
      }),
    };
    asked = mine;
    return mine.answer;
  };

  const metricName = namedMetrics(call, (closed) => {
    cardClosed = closed;
  });

  let kept: Promise<Session> | undefined;
  let endKept: (() => void) | undefined;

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
    format: (value, name, short) =>
      call("format", { name, value, short }) as Promise<string>,
    change: async (name, value, base, as) =>
      ((await call("change", { name, value, base, as })) ?? undefined) as
        Change | undefined,
    metricName,
    records: (type, keys) =>
      call("records", { type, keys }) as Promise<{
        records: readonly AppRecord[];
      }>,
    recordList: (type, filter) =>
      call("recordList", { type, filter }) as Promise<{
        records: readonly AppRecord[];
        next_cursor: string | null;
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
    session(path, { drawnFor }) {
      if (kept !== undefined) return kept;
      const address = new URL(path, location.href);
      if (address.origin !== location.origin)
        return Promise.reject(
          new CallRefused(
            "other_origin",
            `mb.session sends the person's token to ${location.origin} alone, not to ${address.origin}.`,
          ),
        );
      const { ready, end } = keepSession(address, {
        token,
        drawnFor: drawnFor || undefined,
        // It has no actions either, and Metrics Book says so without asking its api.
        notInView: async () => {
          await call("actions").catch((error: unknown) => {
            throw error instanceof CallRefused && error.code === "not_available"
              ? new CallRefused(
                  "not_available",
                  "A view on a page has no session. Use mb.fetch in it.",
                )
              : error;
          });
        },
      });
      // Also of one that did not start: the cookie may be there from before. The
      // newest alone, however often it is asked again.
      if (endKept !== undefined) listeners.ended.delete(endKept);
      endKept = end;
      listeners.ended.add(end);
      kept = ready;
      ready.catch(() => {
        kept = undefined;
      });
      return kept;
    },
  };
}
