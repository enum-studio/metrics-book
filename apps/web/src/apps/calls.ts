import type { NumberBrand } from "@metrics-book/charts";
import {
  api,
  ApiError,
  type LeavingRow,
  read as answered,
} from "../api/client";
import { ANSWERED_FOR_HEADER } from "../api/reader";
import type { operations } from "../api/schema";
import { entityPagePath } from "../pages/filters";
import { rowStays, rowStaysWords } from "../pages/blocks/records/leaving-words";
import {
  KEY,
  MAYBE_GONE,
  pageOpener,
  readableKey,
  readRecordList,
  readRecords,
  record,
  runAction,
  type Confirm,
  type ForApp,
} from "../reports/calls";
import { forbidden, refusal } from "../reports/host";
import { UNSEEN } from "../reports/unseen";
import { appAddress, keyAddress, shellAddress } from "./address";
import { bucket, CallRefused, type Call } from "./bridge";
import type { ShellApp } from "./contract";
import { APP_GONE, APP_PAUSED, type Gate } from "./gate";
import { metricWords, type AppName } from "./metric-words";

/** The longest title and notice the shell draws; more is cut. */
export const MAX_TITLE = 120;
export const MAX_NOTICE = 200;

/**
 * A string of the app's as one line of plain text. React draws it as text, so
 * markup shows as it is written; what is left to do is keep it from reordering
 * the shell's own words, breaking the line or running on.
 */
export function plainText(value: unknown, max: number): string {
  if (typeof value !== "string") throw forbidden("Pass a text");
  // Cut before the work: a text of megabytes costs what a short one does.
  const line = value
    .slice(0, max * 8)
    .replace(UNSEEN, " ")
    .replace(/\s+/gu, " ")
    .trim();
  const letters = Array.from(line);
  return letters.length > max ? `${letters.slice(0, max - 1).join("")}…` : line;
}

const tooMany = (message: string) => new CallRefused("too_many_calls", message);

/**
 * Refuses an answer the api read for someone else: another tab may have signed
 * in as them, and the app was opened for the person on this screen. An answer
 * that names nobody counts only as the refusal it is.
 */
export const answeredFor = (person: string) => (answer: Response) => {
  const reader = answer.headers.get(ANSWERED_FOR_HEADER);
  // The one reader who is no person: an open demo's visitor, whatever guest they are.
  const kind = person === "anonymous" ? "anonymous" : "person";
  if (reader === null ? answer.ok : !reader.startsWith(`${kind}:${person}:`))
    throw new CallRefused(
      "app_changed",
      "Someone else is signed in now. The page is loaded again.",
    );
};

/**
 * A record without what stays on this side of the frame. A narrow holds values of
 * the warehouse as this person may see them. They would reach another origin,
 * where a tagged one must arrive masked (D7), and only the api can tell which
 * that is. It judges a list's keys, which is why both calls name the app to it.
 */
const forApp = (each: object) =>
  Object.fromEntries(
    Object.entries(each).filter(
      ([field]) => field !== "narrow" && field !== "masked_fields",
    ),
  );

type ReadBody = NonNullable<
  operations["read_app_data"]["requestBody"]
>["content"]["application/json"];

/**
 * The app's `mb.read`: a read its file declares, asked with the person's own
 * session, so their rows, masks and audit row are the page's (D7). It sends
 * keys, filter values and a period, and there is no query to send. The api
 * checks them.
 */
async function readData(
  app: Pick<ShellApp, "name" | "reads">,
  request: unknown,
  signal: AbortSignal,
  judge: (answer: Response) => void,
  gate: Gate,
) {
  if (!record(request) || typeof request.read !== "string")
    throw forbidden("Pass the read's name");
  // The shell knows the reads this person may ask, not every one the file
  // names, so one answer covers both: a page leaves such a panel out.
  if (!app.reads.includes(request.read))
    throw new CallRefused(
      "app_read_not_found",
      "This app has no such read for you: its file does not name it, or you lack its permission",
    );
  const { read, keys, filters, period } = request;
  try {
    return await answered(
      api
        .POST("/api/v1/apps/{name}/reads/{read}", {
          params: { path: { name: app.name, read } },
          body: {
            ...(keys !== undefined && { keys }),
            ...(filters !== undefined && { filters }),
            ...(period !== undefined && { period }),
          } as ReadBody,
          signal,
        })
        .then((answer) => {
          judge(answer.response);
          return answer;
        }),
    );
  } catch (error) {
    if (signal.aborted || !(error instanceof ApiError)) throw error;
    if (error.kind === APP_PAUSED) gate.stop("paused");
    if (error.kind === APP_GONE) gate.stop("gone");
    throw new CallRefused(error.kind, error.message);
  }
}

type SendAnswer =
  operations["get_action_send"]["responses"][200]["content"]["application/json"];

/** A send this app's page started, for the shell to show and follow. */
export type AppSend = {
  id: string;
  label: string;
  /** What it is for; null for an action that starts from nothing. */
  key: string | null;
  /** What it is called, as the person confirmed it. */
  name?: LeavingRow["name"];
};

/**
 * A frame that goes does not take the dialog or a confirmed send with it: what
 * the person reads outside the frame is theirs to answer, and what they confirm
 * is posted and followed.
 */
const standing = new AbortController().signal;

/** The api's code for a send that is not there for this person or this app. */
const SEND_GONE = "action_not_found";

const SEND_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/**
 * The app's `mb.sent`: where a send of this person's stands, for an action the
 * app's answer lists, and what it gave back once it is done. The list of their
 * own sends names the action, which the status of one send does not. Nothing of the
 * list is told before the api has answered for this app alone, whatever the send's
 * status: it asks again that the person may open the app and that it is not paused,
 * that the send is theirs and the action the app's, and masks every tagged column,
 * since this is another origin. Nothing else of either answer crosses to the app: no
 * message, no advice, no call and nobody's name.
 */
async function followed(
  { name, actions }: Pick<ShellApp, "name" | "actions">,
  id: string,
  signal: AbortSignal,
  judge: (answer: Response) => void,
  gate: Gate,
  /**
   * For a guest of an open demo, who has no list of sends: the action this page
   * started the send with, by the send's id.
   */
  pressed?: ReadonlyMap<string, string>,
) {
  await gate.check(signal);
  const refused = (error: unknown): never => {
    if (signal.aborted || !(error instanceof ApiError)) throw error;
    if (error.kind === APP_PAUSED) gate.stop("paused");
    if (error.kind === APP_GONE) gate.stop("gone");
    throw new CallRefused(error.kind, error.message);
  };
  const listed = async () => {
    const { sends } = await answered(
      api
        .GET("/api/v1/action-sends", {
          params: { query: { limit: 100 } },
          signal,
        })
        .then((answer) => {
          judge(answer.response);
          return answer;
        }),
    ).catch(refused);
    return sends.find(
      (send) =>
        send.send_id === id && actions.some(({ name }) => name === send.action),
    );
  };
  const asGuest = pressed?.get(id);
  const line =
    pressed === undefined
      ? await listed()
      : asGuest === undefined
        ? undefined
        : { action: asGuest, status: undefined };
  if (line === undefined)
    throw new CallRefused(
      "not_found",
      "There is no such send of yours for an action of this app.",
    );
  // A person who may no longer see its row still learns how it stands. An app
  // that is gone, or paused, learns nothing.
  const hidden = (error: unknown) =>
    line.status !== undefined &&
    error instanceof ApiError &&
    error.kind === SEND_GONE
      ? {}
      : refused(error);
  const {
    status = line.status,
    result,
    masked,
  }: Partial<Pick<SendAnswer, "status" | "result" | "masked">> = await answered(
    api
      .GET("/api/v1/actions/sends/{id}", {
        params: { path: { id }, query: { app: name } },
        signal,
      })
      .then((answer) => {
        judge(answer.response);
        return answer;
      }),
  ).catch(hidden);
  return {
    id,
    action: line.action,
    // The list's line may say `waiting`. To a page that is still on its way.
    status: status === "waiting" ? "sending" : status,
    ...(result !== undefined && { result }),
    ...(result !== undefined &&
      masked !== undefined && {
        masked: masked.map(({ result: table, column, tag, mask }) => ({
          result: table,
          column,
          tag,
          mask,
        })),
      }),
  };
}

/**
 * Refuses to send where the person on this screen is no longer the one signed
 * in. A dialog can stand open while another tab signs in as someone else, and
 * the post would be theirs.
 */
async function stillSignedIn(judge: (answer: Response) => void) {
  try {
    await answered(
      api.GET("/api/v1/me", { signal: standing }).then((answer) => {
        judge(answer.response);
        return answer;
      }),
    );
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    throw new CallRefused(error.kind, error.message);
  }
}

/** All the app is told of the api's refusal, beside its code. */
const NOT_CONFIRMED =
  "Metrics Book did not confirm this action. The person reads why on the screen.";

/** Why the api refused, as the person reads it. */
const inPersonsWords = (error: ApiError) => {
  if (!rowStays(error)) return error.message;
  // The api's own sentence names the columns as the action's file does.
  const { why, advice } = rowStaysWords(error);
  // Of a repeat, what is refused now says nothing of the first try.
  const again = error.message.endsWith(MAYBE_GONE) ? ` ${MAYBE_GONE}` : "";
  return `${why} ${advice}${again}`;
};

/**
 * The api's refusal of an action, split: its sentence can name a limit of the
 * person's own, so the shell shows it to them, and the app gets the code.
 */
const toPerson =
  (show: (message: string) => void) =>
  async <T>(call: Promise<T>): Promise<T> => {
    let said: string | undefined;
    try {
      return await refusal(
        call.catch((error: unknown) => {
          if (error instanceof ApiError) said = inPersonsWords(error);
          throw error;
        }),
      );
    } catch (error) {
      if (said === undefined) throw error;
      show(said);
      const code = (error as { code: string }).code;
      throw new CallRefused(code, NOT_CONFIRMED);
    }
  };

/**
 * The app's `mb.open` of another app's entry (D12), as its file lists it under
 * `links`. What the shell is sent holds the links to apps the person may open,
 * so a link not listed and one to an app they may not open get one answer. The
 * other app is judged by the menu as it stands at the press: the person holds
 * the entry's permission and neither app is stopped. The rules of a press are a
 * page link's (`pageOpener`).
 */
function linkOpener(
  links: ShellApp["app_links"],
  gate: Gate,
  arrived: () => boolean,
  onOpen: (address: string) => void,
) {
  let opening = false;
  return async (request: Record<string, unknown>, signal: AbortSignal) => {
    const { key, app: name, opens } = request;
    if (
      Object.keys(request).length !== 3 ||
      typeof name !== "string" ||
      typeof opens !== "string" ||
      !links?.some((link) => link.app === name && link.opens === opens)
    )
      throw forbidden(
        "This app has no such link for you: its file does not list {app, opens} under links, or you cannot open that app",
      );
    const text = typeof key === "number" ? String(key) : key;
    if (text !== null && (typeof text !== "string" || !KEY.test(text)))
      throw forbidden("Open a linked entry with the record's key");
    if (opening) throw forbidden("A page is already opening");
    if (!arrived() || !navigator.userActivation.isActive)
      throw forbidden(
        "Opening a page requires transient user activation on the page",
      );
    opening = true;
    try {
      // Refuses, and stops this page, where its own app is paused or gone.
      const apps = await gate.check(standing);
      const other = apps.find((each) => each.name === name);
      if (other === undefined)
        throw new CallRefused(
          APP_GONE,
          `You cannot open the app ${name}: you hold none of its permissions, or it is stopped.`,
        );
      if (other.paused !== undefined)
        throw new CallRefused(APP_PAUSED, `${other.label} is paused.`);
      const entry = Object.hasOwn(other.opens, opens)
        ? other.opens[opens]
        : undefined;
      if (entry === undefined)
        throw forbidden(`${other.label} no longer has the entry ${opens}`);
      if (!other.permissions.includes(entry.permission))
        throw forbidden(
          `You cannot open this in ${other.label}. Ask an administrator for: ${other.labels[entry.permission] ?? entry.permission}.`,
        );
      const keyed = entry.path.includes("{key}");
      const address =
        text === null
          ? keyed
            ? null
            : shellAddress(other.name, entry.path)
          : keyAddress(other.name, entry.path, text);
      if (address === null)
        throw forbidden(
          keyed
            ? "This entry opens at one record: pass its key"
            : "This entry takes no key: pass null",
        );
      // Not for a frame or a document that has gone since the press.
      if (!signal.aborted) onOpen(address);
    } finally {
      opening = false;
    }
  };
}

/**
 * What an app's page may ask of the shell. The app's file decides what is
 * listed; the frame only names it. The names are an HTML app's
 * (reports/calls.ts), and so are the rules where both have the call.
 */
export function appCalls({
  app,
  person,
  permissions,
  arrived,
  onOpen,
  onOpenApp,
  onTitle,
  onPath,
  onUnsaved,
  onNotice,
  token,
  gate,
  confirm = () => Promise.resolve(false),
  onSent = () => undefined,
  onRefused = () => undefined,
  onMissing = () => undefined,
  mayInterrupt = () => false,
  brand,
  frameSize = () => undefined,
  onName = () => false,
}: {
  app: Pick<
    ShellApp,
    | "name"
    | "label"
    | "labels"
    | "pages"
    | "app_links"
    | "reads"
    | "records"
    | "actions"
    | "guest"
  >;
  /** The id of the person on the screen. */
  person: string;
  /** What the person holds now. */
  permissions: () => readonly string[];
  /** Whether the click that opened the app has lapsed (`pastArrival`). */
  arrived: () => boolean;
  /** Opens a page of the project by its path. */
  onOpen: (page: string) => void;
  /** Opens another app, at an address of ours. */
  onOpenApp: (address: string) => void;
  onTitle: (title: string) => void;
  onPath: (address: string) => void;
  onUnsaved: (unsaved: boolean) => void;
  onNotice: (text: string) => void;
  token: Call;
  /**
   * Asked before the shell reads records, sends an action or opens a page. The words
   * of a metric ask at most every 10 seconds (metric-words.ts).
   */
  gate: Gate;
  /** The shell's own dialog. Without one, no action runs. */
  confirm?: Confirm;
  /** A send was queued. */
  onSent?: (send: AppSend) => void;
  /** Draws the api's sentence on an action it refused, for the person alone. */
  onRefused?: (label: string, message: string) => void;
  /** Says in the same panel what permission the app's server asked for. */
  onMissing?: (label: string, message: string) => void;
  /**
   * Whether the app may open a panel now: the person's focus is in its frame,
   * and no panel or dialog of the shell's stands.
   */
  mayInterrupt?: () => boolean;
  /** The project's locale and currency, for `format` and `change`. */
  brand?: () => Promise<NumberBrand>;
  /** The frame as it is drawn now, which a metric's name is held within. */
  frameSize?: () => { width: number; height: number } | undefined;
  /** Opens or closes the one card of a metric's name. */
  onName?: (shown: AppName | null) => boolean;
}): Readonly<Record<string, Call>> {
  // The channel a press came over. The opener calls back before it first
  // waits, so this is read as that call's own.
  let pressedOn: AbortSignal | undefined;
  const openPage = pageOpener(
    undefined,
    async (page) => {
      const from = pressedOn;
      await gate.check(standing);
      // Not for a frame or a document that has gone since the press.
      if (from?.aborted !== true) onOpen(page);
    },
    app.pages,
    "app",
    arrived,
  );
  const openLinked = linkOpener(app.app_links, gate, arrived, onOpenApp);
  // Safari throws after 100 changes of the address in 30 seconds.
  const mayMove = bucket(20, 2);
  const mayNotify = bucket(5, 0.5);
  // A panel over the screen, so an app opens it seldom, and once for each
  // permission in the life of a frame: closed, it stays closed.
  const mayRefuse = bucket(3, 0.2);
  const said = new Set<string>();
  // Each of these is a request to the api, which counts tokens a person over
  // all their apps (services/rate-limit.ts there).
  const maySign = bucket(5, 1);
  const mayRead = bucket(10, 2);
  // The api counts an app's reads for a person, half a second apart in the long run.
  const mayAsk = bucket(10, 0.5);
  // Each ask after a send reads the person's sends, out of their queries.
  const mayFollow = bucket(5, 0.2);
  const mine = answeredFor(person);
  // The api asks again whether the app is open, and whether a key may leave for it.
  const forThisApp: ForApp = {
    name: app.name,
    refused({ kind, message }) {
      if (kind === APP_PAUSED) gate.stop("paused");
      else if (kind === APP_GONE) gate.stop("gone");
      else return;
      throw new CallRefused(kind, message);
    },
  };
  const pressed = app.guest === true ? new Map<string, string>() : undefined;
  // Asked before the dialog and again after it: a pause may come while it
  // stands open, which also closes it.
  // One action runs at a time, so this is what the last dialog called its row.
  let called: LeavingRow["name"];
  const asks: Confirm = async (save) => {
    await gate.check(standing);
    const { look } = save;
    called = save.row?.values.name;
    const heard = look && {
      look: async () => {
        const found = await look();
        called = found.row?.name;
        return found;
      },
    };
    const answer = await confirm({ ...save, ...heard }, gate.signal);
    if (answer !== false) {
      await stillSignedIn(mine);
      await gate.check(standing);
      return answer;
    }
    throw new CallRefused(
      "cancelled",
      "The person closed the dialog. Nothing was sent.",
    );
  };
  return {
    can(name) {
      if (typeof name !== "string" || !Object.hasOwn(app.labels, name))
        throw forbidden("This permission is not declared for this app");
      return permissions().includes(name);
    },
    title(text) {
      onTitle(plainText(text, MAX_TITLE));
    },
    path(value) {
      const address = appAddress(value);
      if (address === null)
        throw forbidden("Pass a path inside this app, such as /orders/17");
      if (!mayMove())
        throw tooMany(
          "The address changes too often. Send it when the person moves.",
        );
      onPath(address);
    },
    unsaved(value) {
      if (typeof value !== "boolean") throw forbidden("Pass true or false");
      onUnsaved(value);
    },
    notice(text) {
      const line = plainText(text, MAX_NOTICE);
      if (line === "") throw forbidden("Pass a text");
      if (!mayNotify()) throw tooMany("Too many notices at once.");
      onNotice(line);
    },
    // The app's server refused for this permission (D4). The app names it and
    // no more: every word is the shell's or the reviewed file's.
    missing(name) {
      if (typeof name !== "string" || !Object.hasOwn(app.labels, name))
        throw forbidden("This permission is not declared for this app");
      if (permissions().includes(name))
        throw forbidden("The person holds this permission");
      if (!mayInterrupt())
        throw forbidden(
          "Say this while your page has focus and nothing of Metrics Book's is open over it",
        );
      if (said.has(name))
        throw tooMany("The person was already told of this permission.");
      if (!mayRefuse()) throw tooMany("Too many refusals at once.");
      said.add(name);
      onMissing(
        app.label,
        `You can't do this in ${app.label}. Ask an administrator for: ${app.labels[name] ?? name}.`,
      );
    },
    open(request, signal) {
      if (record(request) && "app" in request)
        return openLinked(request, signal);
      // A listed page that is no entity's has no key: `mb.open(null, "stock")`.
      const plain =
        record(request) &&
        typeof request.page === "string" &&
        entityPagePath(request.page, "") === request.page;
      pressedOn = signal;
      return openPage(plain ? { key: "-", page: request.page } : request);
    },
    async records(request, signal) {
      if (!mayRead())
        throw tooMany("Too many reads at once. Ask for more keys in one call.");
      await gate.check(signal);
      const answer = await readRecords(
        app.records,
        request,
        signal,
        () => forbidden("This record type is not declared for this app"),
        mine,
        forThisApp,
      );
      return { ...answer, records: answer.records.map(forApp) };
    },
    async recordList(request, signal) {
      if (!mayRead()) throw tooMany("Too many reads at once.");
      await gate.check(signal);
      const answer = await readRecordList(
        app.records,
        request,
        signal,
        () => forbidden("This record type is not declared for this app"),
        mine,
        forThisApp,
      );
      return { ...answer, records: answer.records.map(forApp) };
    },
    read(request, signal) {
      if (!mayAsk())
        throw tooMany("Too many reads at once. Ask for more keys in one call.");
      return readData(app, request, signal, mine, gate);
    },
    actions() {
      return app.actions.map(({ name, label }) => ({ name, label }));
    },
    async action(request) {
      const action = record(request)
        ? app.actions.find(({ name }) => name === request.name)
        : undefined;
      if (!record(request) || action === undefined)
        throw forbidden(
          "This app has no such action for you: its file does not list it, or you may not run it",
        );
      const { key, fields = {} } = request;
      const fresh = action.starts_from === "nothing";
      if (fresh && key !== undefined)
        throw forbidden(
          "This action starts from nothing. Leave the key out, and put what it needs in fields",
        );
      if (!fresh && !readableKey(key))
        throw forbidden(
          "Pass the key of what the action is for: this one starts on an object you have",
        );
      const about = fresh ? null : (key as string);
      // The body is made here, so the app names no record, hide or target.
      const answer = await runAction(
        [action.name],
        {
          name: action.name,
          body: { ...(about !== null && { entity_key: about }), fields },
        },
        standing,
        asks,
        () => forbidden("This action is not listed for this app"),
        arrived,
        toPerson((message) => {
          onRefused(action.label, message);
        }),
        // Who paused it is for the person: the app gets none of the sentence.
        (error) => {
          throw error;
        },
      );
      const id = answer.send_id;
      // A record write is done; a send is still on its way.
      if (id === undefined) return { status: "done" };
      pressed?.set(id, action.name);
      onSent({
        id,
        label: action.label,
        key: about,
        ...(called !== undefined && { name: called }),
      });
      return { id, status: answer.status };
    },
    sent(id, signal) {
      if (typeof id !== "string" || !SEND_ID.test(id))
        throw forbidden("Pass the id that action answered");
      if (!mayFollow())
        throw tooMany("Too many asks at once. Ask every few seconds.");
      return followed(app, id, signal, mine, gate, pressed);
    },
    token(args, signal) {
      if (!maySign())
        throw tooMany("Too many tokens at once. Ask when a call needs one.");
      return token(args, signal);
    },
    ...metricWords({
      app,
      gate,
      judge: mine,
      brand,
      arrived,
      mayInterrupt,
      frameSize,
      onName,
    }),
  };
}
