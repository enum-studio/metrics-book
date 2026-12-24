/**
 * The calls a script in a frame may make besides querying: run a declared
 * action, open a declared entity page and read a declared record type. A page's
 * custom block and an HTML app share them. The frame holds no credential, so
 * they run here, on the host side, where the declaration from git is checked,
 * with the click and the confirm step where the call changes something.
 */
import { ApiError, api, type LeavingRow, read, readSave } from "../api/client";
import { pressId } from "../api/press-id";
import type { operations } from "../api/schema";
import { forScript } from "../pages/blocks/records/data";
import {
  askedAgain,
  asksForRow,
  rowStays,
  rowStaysWords,
} from "../pages/blocks/records/leaving-words";
import { entityPagePath } from "../pages/filters";
import { forbidden, refusal, type Plugin } from "./host";

export type ActionBody =
  operations["run_action"]["requestBody"]["content"]["application/json"];
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const json = (value: unknown, depth = 0): value is Json =>
  depth < 32 &&
  (value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value)) ||
    (Array.isArray(value)
      ? value.every((item: unknown) => json(item, depth + 1))
      : record(value) &&
        Object.values(value).every((item) => json(item, depth + 1))));
function actionBody(value: unknown): ActionBody {
  if (!record(value)) throw forbidden("Invalid action input");
  if (typeof value.record_id === "string" && value.hide === true)
    return { record_id: value.record_id, hide: true };
  if (!record(value.fields)) throw forbidden("Invalid action fields");
  // fromEntries keeps every name a field of its own, `__proto__` included.
  const fields = Object.fromEntries(
    Object.entries(value.fields).map(([key, item]): [string, Json] => {
      if (!json(item)) throw forbidden("Invalid action field");
      return [key, item];
    }),
  );
  if (typeof value.entity_key === "string")
    return { entity_key: value.entity_key, fields };
  if (typeof value.record_id === "string")
    return { record_id: value.record_id, fields };
  // One that starts from nothing names no row; the api refuses one that must.
  if (value.entity_key === undefined && value.record_id === undefined)
    return { fields };
  throw forbidden("Invalid action entity");
}

/** What the api says of a save before the person is asked, for the dialog alone. */
export type Look = {
  /** Why no value could pass, or nothing of the row may leave. Nothing can be confirmed. */
  refused?: string;
  /** The row's name for this person, and every value of it that leaves. */
  row?: LeavingRow | undefined;
  /** It deletes, with the confirmation of these very values where the api gave it. */
  deletes?: { confirm?: string | undefined };
  /** What a number counts, by its field. */
  units?: Readonly<Record<string, string | null>> | undefined;
  /** The same save got no answer before, so it may have gone through. */
  again?: true;
};

/**
 * A save waiting for the person's answer: exactly what would be posted. `look` asks
 * the api about it, once, before the dialog is shown, so one dialog says everything:
 * the row's name, the values that leave with it, and that it deletes. The script that
 * asked is told of none. A second one comes only where something is not as it was
 * shown: `row` has the values as they are now, with what was `before` and one sentence
 * on it, and `deletes` the api's words of what goes where nothing had said so. Both
 * keep the `units` of the first look.
 */
export type Save = {
  name: string;
  body: ActionBody;
  deletes?: string;
  row?: {
    values: LeavingRow;
    before?: LeavingRow | undefined;
    said: string;
    deletes?: true;
    units?: Look["units"];
  };
  look?: () => Promise<Look>;
};
/**
 * No, or yes to what the save itself says. Only `seen` says yes to what `look` brought
 * as well: the dialog had the values, or the delete, on the screen.
 */
export type Answer = boolean | { seen: Look };
export type Confirm = (save: Save, signal: AbortSignal) => Promise<Answer>;

let actionPending = false;

const MAYBE_SAVED =
  "It may have been saved. Look at the row before you send it again.";
// The body does not say which kind of action it is for.
export const MAYBE_GONE =
  "It may have gone through. If this writes a record, look at the row first. If it goes to a connection, a handler or an app, the same save again, before the page is reloaded, is sent only once.";
// The press of a save whose answer was lost, by what it saved: the same save
// again is the same press, so the api answers with the first send. It is sent with
// the digests it was confirmed with, and never with the values: this outlives a page.
const lost = new Map<string, Press>();
/** A press, with the digests that the row and a delete were confirmed with. */
type Press = {
  id: string;
  digest?: string | undefined;
  confirm?: string | undefined;
};
const pressOf = (name: string, body: ActionBody) =>
  JSON.stringify([name, body]);

/**
 * The api tells a person who paused what an action uses. What a script is told can leave
 * the page, so it is told of the pause and no name.
 */
const unnamed = (error: unknown): never => {
  throw error instanceof ApiError && error.kind === "actions.paused"
    ? new ApiError(
        error.status,
        error.kind,
        "A connection this action uses is paused, so nothing is sent.",
      )
    : error;
};

/**
 * Posts one save, with the press the api sends it once by. A delete is refused
 * until it carries the confirmation of its values, and an action with `from_row`
 * until it carries the digest of its row's: the person gives both, in the shell's
 * dialog. `about` is the row that the dialog named already, and `yes` what they
 * confirmed there. Without a dialog the refusal stands and nothing is sent.
 */
async function post(
  name: string,
  body: ActionBody,
  signal: AbortSignal,
  confirm: Confirm | undefined,
  unnaming: (error: unknown) => never,
  about?: LeavingRow,
  yes: Answer = true,
) {
  const saved = pressOf(name, body);
  const kept = lost.get(saved);
  const shown = typeof yes === "object" ? yes.seen : undefined;
  // Values that leave are confirmed by a dialog that shows them, never by its name.
  const named = about?.columns.length === 0 ? about : undefined;
  const press: Press = {
    id: kept?.id ?? pressId(),
    // Values are part of a press, so a repeat carries those of the first try: the api
    // answers with that send, or says that nothing came and what the row holds now.
    digest: named?.digest ?? kept?.digest ?? shown?.row?.digest,
    confirm: shown?.deletes?.confirm ?? kept?.confirm,
  };
  const send = () =>
    readSave(
      api.POST("/api/v1/actions/{name}", {
        params: { path: { name } },
        // A record that exists is versioned or hidden here; nothing is sent.
        body:
          "record_id" in body || !("fields" in body)
            ? body
            : {
                ...body,
                press_id: press.id,
                ...(press.confirm !== undefined && { confirm: press.confirm }),
                ...(press.digest !== undefined && { row_digest: press.digest }),
              },
        signal,
      }),
    ).catch(unnaming);
  /** The row as the person last had it on the screen. */
  let seen = named ?? shown?.row;
  let deletes = shown?.deletes !== undefined;
  const units = shown?.units;
  /** This press, now or before, left without an answer, so it may have gone through. */
  let unanswered = kept !== undefined;
  /** Asks the person what the refusal asks, or throws what the script is told. */
  const ask = async (error: unknown) => {
    if (!(error instanceof ApiError)) throw error;
    const { value, row } = error.detail ?? {};
    if (confirm === undefined)
      throw row === undefined ? error : rowUntold(error);
    if (
      error.kind === "actions.unconfirmed" &&
      typeof value === "string" &&
      value !== press.confirm
    ) {
      const now = row ?? seen ?? about;
      const look = () => Promise.resolve({ row: now, units });
      const answer = await confirm(
        { name, body, deletes: error.message, look },
        signal,
      );
      if (answer === false)
        throw forbidden("The person did not confirm this delete");
      press.confirm = value;
      deletes = true;
      if (typeof answer === "object" && now !== undefined) {
        seen = now;
        press.digest = now.digest;
      }
    } else if (
      asksForRow(error) &&
      row !== undefined &&
      row.digest === seen?.digest &&
      row.digest !== press.digest
    )
      // A repeat, of which nothing had come: the row holds what they just confirmed.
      press.digest = row.digest;
    else if (asksForRow(error) && row !== undefined) {
      const said = askedAgain(row, seen, kept !== undefined);
      // The digest of an earlier yes does not stand beside a no.
      press.digest = undefined;
      const asked = {
        values: row,
        said,
        units,
        ...(seen !== undefined && { before: seen }),
        ...(deletes && { deletes: true as const }),
      };
      if ((await confirm({ name, body, row: asked }, signal)) === false)
        throw forbidden(
          "The person did not confirm the values of the row that go with this action",
        );
      seen = row;
      press.digest = row.digest;
    } else throw row === undefined ? error : rowUntold(error);
    signal.throwIfAborted();
  };
  const answered = async (): Promise<Awaited<ReturnType<typeof send>>> => {
    for (;;)
      try {
        return await send();
      } catch (error) {
        unanswered ||= !refusedBy(error);
        await ask(error);
      }
  };
  try {
    const answer = await answered();
    lost.delete(saved);
    return answer;
  } catch (error) {
    // A record write, which has no press: sent again, it may be saved twice.
    if (error instanceof ApiError && error.kind === "actions.outcome_unknown") {
      lost.delete(saved);
      throw error;
    }
    // An edit or a hide writes a record, and there a 503 `unavailable` says
    // nothing was written.
    if ("record_id" in body) {
      if (
        !(error instanceof ApiError) ||
        refusedBy(error) ||
        (error.status === 503 && error.kind === "unavailable")
      )
        throw error;
      throw withAdvice(error, MAYBE_SAVED);
    }
    // A refusal of a repeat says nothing of the first try: a press that was
    // once lost is kept until an answer to it comes. A new one that the api
    // refused queued nothing, also where the person then said no to a second dialog.
    if (unanswered) lost.set(saved, press);
    if (!(error instanceof ApiError) || !unanswered) throw error;
    throw withAdvice(error, MAYBE_GONE);
  }
}

/** The api said no to the request itself, so nothing came of it. */
const refusedBy = (error: unknown) =>
  error instanceof ApiError && error.status >= 400 && error.status < 500;

/** A refusal whose sentence names the row, for a script: it is told no name of ours. */
const rowUntold = ({ status, kind }: ApiError) =>
  new ApiError(
    status,
    kind,
    "The person has to confirm the row this is for, and nothing was sent.",
  );

const withAdvice = (error: ApiError, advice: string) =>
  new ApiError(
    error.status,
    error.kind,
    `${error.message} ${advice}`,
    undefined,
    error.retryAfter,
    error.detail,
  );

function releaseActivation() {
  if (navigator.userActivation.isActive)
    requestAnimationFrame(releaseActivation);
  else actionPending = false;
}

// How long a browser holds a gesture, so how long the arrival click can be live.
const GESTURE_MS = 5_000;

/**
 * A gesture the host page still holds when a frame is drawn is the click that
 * brought the person there, not one made in the frame, so a script would save
 * or open at load with it. Call this when the frame is mounted; the answer
 * turns true once that gesture has lapsed, and after five seconds at the
 * latest: the person's own clicks renew the gesture and must not be refused for
 * as long as they keep clicking.
 */
export function pastArrival(): () => boolean {
  // Outside a browser there is no gesture to hold.
  const held = () =>
    "userActivation" in navigator && navigator.userActivation.isActive;
  let arriving = held();
  const until = performance.now() + GESTURE_MS;
  const wait = () => {
    if (held()) requestAnimationFrame(wait);
    else arriving = false;
  };
  if (arriving) requestAnimationFrame(wait);
  return () => !arriving || performance.now() >= until;
}

/** A save that changes no record there is: it is on a row, or starts from nothing. */
type FreshBody = Exclude<ActionBody, { record_id: unknown }>;

/**
 * What the api says of a save before anybody is asked: whether they may do it, the row
 * it is on, if any, as this person sees it, and for a delete the confirmation of its
 * values, which only a dry run of the save gives. Nothing is sent by either.
 */
async function lookAt(
  name: string,
  body: FreshBody,
  signal: AbortSignal,
  /** A repeat: only the save itself can say what became of the first try. */
  again: boolean,
): Promise<Look> {
  const params = { path: { name } };
  const key = "entity_key" in body ? body.entity_key : undefined;
  const { allowed, text, row, fields, deletes } = await read(
    api.GET("/api/v1/actions/{name}", {
      params: {
        ...params,
        query: key === undefined ? {} : { entity_key: key },
      },
      signal,
    }),
  );
  const units = Object.fromEntries(
    fields.map((field) => [field.name, field.unit]),
  );
  if (!allowed && !again)
    return {
      units,
      refused:
        text || `You cannot do this${key === undefined ? "" : " on this row"}.`,
    };
  if (deletes !== true || again)
    return { units, row, ...(deletes && { deletes: {} }) };
  const dry = await read(
    api.POST("/api/v1/actions/{name}", {
      params: { ...params, query: { dry_run: true } },
      body,
      signal,
    }),
  );
  return { units, row: dry.row ?? row, deletes: { confirm: dry.confirm } };
}

/** A record as the reader has it now, for a dialog that is about changing it. */
export type HeldRecord = {
  /** Null for one that is about a metric. */
  key: string | null;
  metric: string | null;
  /** What the row it is about is called. */
  name: LeavingRow["name"];
  fields: Readonly<Record<string, unknown>>;
};

/** Undefined where it cannot be read: the save itself is what the api decides on. */
export async function lookAtRecord(
  name: string,
  type: string,
  id: string,
  signal: AbortSignal,
): Promise<HeldRecord | undefined> {
  try {
    const { records } = await read(
      api.GET("/api/v1/records/{type}/{id}/history", {
        params: { path: { type, id } },
        signal,
      }),
    );
    const [first, ...rest] = records;
    if (first === undefined) return undefined;
    const { key, metric, fields } = rest.reduce(
      (latest, each) => (each.version > latest.version ? each : latest),
      first,
    );
    const about =
      key === null
        ? undefined
        : await read(
            api.GET("/api/v1/actions/{name}", {
              params: { path: { name }, query: { entity_key: key } },
              signal,
            }),
          ).catch(() => undefined);
    return { key, metric, fields, name: about?.row?.name };
  } catch {
    return undefined;
  }
}

/**
 * Runs one declared action for a script. It takes a click, runs one save at a
 * time, asks the person first where `confirm` says so, and posts to the same
 * action endpoint as every other caller.
 */
export async function runAction(
  actions: readonly string[],
  request: unknown,
  signal: AbortSignal,
  confirm: Confirm | undefined,
  undeclared: () => Error,
  arrived: () => boolean,
  /** How the api's refusal reaches the script: its own words, unless said. */
  told: <T>(call: Promise<T>) => Promise<T> = refusal,
  /** Takes who paused it out of a refusal, unless `told` keeps the words from the script. */
  unnaming: (error: unknown) => never = unnamed,
) {
  if (
    !record(request) ||
    typeof request.name !== "string" ||
    !/^[a-z][a-z0-9_]*$/.test(request.name) ||
    !actions.includes(request.name)
  )
    throw undeclared();
  if (actionPending || !arrived() || !navigator.userActivation.isActive)
    throw forbidden(
      "This action requires transient user activation on the page",
    );
  actionPending = true;
  try {
    // Parsed once: the person confirms the same object that is posted.
    const { name } = request;
    const body = actionBody(request.body);
    const again = lost.has(pressOf(name, body));
    let about: LeavingRow | undefined;
    let looking: Promise<Look> | undefined;
    // A row they may not see is refused here, before the person is asked anything.
    // What is refused of a repeat says nothing of the first try, so the save asks.
    const look = (fresh: FreshBody) =>
      (looking ??= told(
        lookAt(name, fresh, signal, again).catch((error: unknown): Look => {
          if (again && !signal.aborted) return {};
          // Nothing of this row may leave: the person reads why, and not the script.
          if (error instanceof ApiError && rowStays(error)) {
            const { why, advice } = rowStaysWords(error);
            return { refused: `${why} ${advice}` };
          }
          return unnaming(error);
        }),
      ).then((found) => {
        about = found.row;
        return { ...found, ...(again && { again }) };
      }));
    const yes =
      confirm &&
      (await confirm(
        {
          name,
          body,
          // Also without a key: only the api can say that this one deletes.
          ...(!("record_id" in body) && { look: () => look(body) }),
        },
        signal,
      ));
    if (yes === false) throw forbidden("The person did not confirm this save");
    signal.throwIfAborted();
    // The api's own words reach the script, as a refused query's do, save
    // where the caller keeps them.
    return await told(post(name, body, signal, confirm, unnaming, about, yes));
  } finally {
    requestAnimationFrame(releaseActivation);
  }
}

// The api's own bounds, so a script's list never makes an endless address.
const MAX_KEYS = 200;
export const readableKey = (key: unknown): key is string =>
  typeof key === "string" &&
  key.length > 0 &&
  key.length <= 1024 &&
  key.isWellFormed();

/** An app's page that is told the answer: another origin than ours. */
export type ForApp = {
  /** Named to the api, which keeps a protected key and a paused app's answer here. */
  name: string;
  /** Hears the api's refusal first, and may throw what the page is told instead. */
  refused: (error: ApiError) => void;
};

/** Hands a refusal of the api to the app's page that asked, where one did. */
const heardBy =
  (app: ForApp | undefined) =>
  (error: unknown): never => {
    if (error instanceof ApiError) app?.refused(error);
    throw error;
  };

/**
 * Reads the shown records of one declared type on an entity's keys, through
 * the same records endpoint as the screens: it decides, masks, applies row
 * rules and audits, as the person looking. It needs no click, as a query
 * needs none.
 */
export async function readRecords(
  types: readonly string[],
  request: unknown,
  signal: AbortSignal,
  undeclared: () => Error,
  /** Judges the answer before anything of it is read, and throws to refuse it. */
  judge: (answer: Response) => void = () => undefined,
  /** The app whose page asked; an HTML report and a drawn block name none. */
  app?: ForApp,
) {
  if (
    !record(request) ||
    typeof request.type !== "string" ||
    !/^[a-z][a-z0-9_]*$/.test(request.type) ||
    !types.includes(request.type)
  )
    throw undeclared();
  const given: unknown[] = Array.isArray(request.keys)
    ? request.keys
    : [request.keys];
  const keys = given.map((key) =>
    Number.isSafeInteger(key) ? String(key) : key,
  );
  if (keys.length === 0 || keys.length > MAX_KEYS || !keys.every(readableKey))
    throw forbidden(`Read records with 1 to ${String(MAX_KEYS)} entity keys`);
  return refusal(
    read(
      api
        .GET("/api/v1/records/{type}", {
          params: {
            path: { type: request.type },
            query: {
              keys_json: JSON.stringify(keys),
              ...(app !== undefined && { app: app.name }),
            },
          },
          signal,
        })
        .then((answer) => {
          judge(answer.response);
          return answer;
        }),
    ).then(forScript, heardBy(app)),
  );
}

// The api's own bounds on a list, so a script never builds an address it refuses.
const MAX_PAGE = 200;
const MAX_WHERE = 4;
const FILTERS = new Set([
  "where",
  "metric",
  "from",
  "to",
  "key",
  "pageSize",
  "cursor",
]);
const FIELD = /^[a-z][a-z0-9_]*$/;
const readableText = (value: unknown, max: number): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= max &&
  value.isWellFormed();

/**
 * Lists the shown records of one declared type by filter, one page at a time,
 * through the records find endpoint: the same decision, row rules, masking and
 * audit as the screens, as the person looking. The script names only the
 * filters the api documents; a list needs no click, as a query needs none.
 */
export async function readRecordList(
  types: readonly string[],
  request: unknown,
  signal: AbortSignal,
  undeclared: () => Error,
  /** Judges the answer before anything of it is read, and throws to refuse it. */
  judge: (answer: Response) => void = () => undefined,
  /** The app whose page asked; an HTML report and a drawn block name none. */
  app?: ForApp,
) {
  if (
    !record(request) ||
    typeof request.type !== "string" ||
    !FIELD.test(request.type) ||
    !types.includes(request.type)
  )
    throw undeclared();
  const filter = request.filter ?? {};
  if (
    !record(filter) ||
    !Object.keys(filter).every((name) => FILTERS.has(name))
  )
    throw forbidden(
      "List records with where, metric, from, to, key, pageSize and cursor",
    );
  const query: Record<string, string> = {};
  if (filter.where !== undefined) {
    if (!record(filter.where) || Object.keys(filter.where).length > MAX_WHERE)
      throw forbidden(`Filter by up to ${String(MAX_WHERE)} choice fields`);
    for (const [name, value] of Object.entries(filter.where)) {
      if (!FIELD.test(name) || !readableText(value, 256))
        throw forbidden("Filter a choice field by one declared option");
      query[`where.${name}`] = value;
    }
  }
  for (const name of ["metric", "from", "to", "key", "cursor"] as const) {
    const value = filter[name];
    if (value === undefined) continue;
    if (!readableText(value, name === "key" ? 1024 : 256))
      throw forbidden(`Invalid list filter ${name}`);
    query[name] = value;
  }
  if (filter.pageSize !== undefined) {
    if (
      typeof filter.pageSize !== "number" ||
      !Number.isInteger(filter.pageSize) ||
      filter.pageSize < 1 ||
      filter.pageSize > MAX_PAGE
    )
      throw forbidden(`List 1 to ${String(MAX_PAGE)} records a page`);
    query.page_size = String(filter.pageSize);
  }
  if (app !== undefined) query.app = app.name;
  return refusal(
    read(
      api
        .GET("/api/v1/records/{type}/find", {
          params: { path: { type: request.type }, query },
          signal,
        })
        .then((answer) => {
          judge(answer.response);
          return answer;
        }),
    ).then(forScript, heardBy(app)),
  );
}

// A record's key is text; a page's address holds no control character, and a
// browser reads a whole segment of one or two dots as a step up the path.
export const KEY = /^(?!\.{1,2}$)[^\p{Cc}]{1,512}$/u;

/**
 * Opens one of the declared pages at one key. The script names the key, and may
 * name which declared page it belongs to: `link`, or one of `links`, written
 * exactly as the file in git has it. That file names every folder, so a script
 * chooses no other folder, host or query, and a page that is not declared is
 * refused. Without a page the key opens `link`. It takes a click, and one page
 * opens at a time.
 */
export function pageOpener(
  link: unknown,
  open: (page: string) => Promise<unknown>,
  links?: unknown,
  holder: "block" | "app" = "block",
  arrived: () => boolean = () => true,
) {
  let opening = false;
  const declared = [
    ...(typeof link === "string" ? [link] : []),
    ...(Array.isArray(links)
      ? links.filter((page): page is string => typeof page === "string")
      : []),
  ];
  return async (request: unknown) => {
    // The frame sends a bare key, or {key, page} when the script names a page.
    const named =
      record(request) &&
      Object.keys(request).length === 2 &&
      "key" in request &&
      "page" in request;
    const key = named ? request.key : request;
    const page = named ? request.page : undefined;
    if (declared.length === 0)
      throw forbidden(`This ${holder} declares no link to open`);
    const text = typeof key === "number" ? String(key) : key;
    if (typeof text !== "string" || !KEY.test(text))
      throw forbidden("Open a linked page with the record's key");
    if (page === undefined && typeof link !== "string")
      throw forbidden("Name which linked page to open");
    if (
      page !== undefined &&
      (typeof page !== "string" || !declared.includes(page))
    )
      throw forbidden(`This page is not declared on the ${holder}`);
    if (opening) throw forbidden("A page is already opening");
    if (!arrived() || !navigator.userActivation.isActive)
      throw forbidden(
        "Opening a page requires transient user activation on the page",
      );
    opening = true;
    try {
      await open(entityPagePath(page ?? String(link), text));
    } finally {
      opening = false;
    }
  };
}

/**
 * `mb` for an HTML app. What it may run, read and open comes from the app's
 * `_meta.yaml` entry through the api, never from the frame.
 */
export function appPlugin(app: {
  /** The declared actions this reader may run. */
  actions: readonly string[];
  records?: readonly string[];
  link?: string | undefined;
  links?: readonly string[] | undefined;
  open: (page: string) => Promise<unknown>;
  confirm: Confirm;
}): Plugin {
  const arrived = pastArrival();
  const { records = [] } = app;
  // So a script hides what it cannot do. The host decides each call again.
  const offered = JSON.stringify(app.actions).replaceAll("<", "\\u003c");
  return {
    name: "mb",
    version: "1.0.0",
    host: {
      calls: {
        action: {
          frame: true,
          handler: (request: unknown, { signal }) =>
            runAction(
              app.actions,
              request,
              signal,
              app.confirm,
              () => forbidden("This action is not declared for this app"),
              arrived,
            ),
        },
        records: {
          frame: true,
          handler: (request: unknown, { signal }) =>
            readRecords(records, request, signal, () =>
              forbidden("This record type is not declared for this app"),
            ),
        },
        recordList: {
          frame: true,
          handler: (request: unknown, { signal }) =>
            readRecordList(records, request, signal, () =>
              forbidden("This record type is not declared for this app"),
            ),
        },
        open: {
          frame: true,
          handler: pageOpener(app.link, app.open, app.links, "app", arrived),
        },
      },
    },
    frame: {
      setup: `var __anfraPlugin = { default(context) {
      context.window.mb = Object.freeze({
        actions: Object.freeze(${offered}),
        action: (name, body) => context.call("mb.action", {name, body}),
        open: (key, page) => context.call("mb.open", page === undefined ? key : {key, page}),
        records: (type, keys) => context.call("mb.records", {type, keys}),
        recordList: (type, filter) => context.call("mb.recordList", {type, filter}),
      });
    }};`,
    },
  };
}

/** What a preview, an export or a signed-out viewer gets: nothing to run or open. */
export const noAppCalls = () =>
  appPlugin({
    actions: [],
    open: () => Promise.resolve(),
    confirm: () => Promise.resolve(false),
  });
