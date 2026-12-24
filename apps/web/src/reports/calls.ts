/**
 * The calls a script in a frame may make besides querying: run a declared
 * action, open a declared entity page and read a declared record type. A page's
 * custom block and an HTML app share them. The frame holds no credential, so
 * they run here, on the host side, where the declaration from git is checked,
 * with the click and the confirm step where the call changes something.
 */
import { ApiError, api, read, readSave } from "../api/client";
import { pressId } from "../api/press-id";
import type { operations } from "../api/schema";
import { forScript } from "../pages/blocks/records/data";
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

/**
 * A save waiting for the person's answer: exactly what would be posted, and
 * for a delete the api's own words of what goes.
 */
export type Save = { name: string; body: ActionBody; deletes?: string };
/** Resolves true when the save may go ahead. */
export type Confirm = (save: Save, signal: AbortSignal) => Promise<boolean>;

let actionPending = false;

const MAYBE_SAVED =
  "It may have been saved. Look at the row before you send it again.";
// The body does not say which kind of action it is for.
const MAYBE_GONE =
  "It may have gone through. If this writes a record, look at the row first. If it goes to a connection, a handler or an app, the same save again, before the page is reloaded, is sent only once.";
// The press of a save whose answer was lost, by what it saved: the same save
// again is the same press, so the api answers with the first send.
const lost = new Map<string, string>();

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
 * until it carries the confirmation of its values, which the person gives.
 */
async function post(
  name: string,
  body: ActionBody,
  signal: AbortSignal,
  confirm: Confirm | undefined,
  unnaming: (error: unknown) => never,
) {
  const saved = JSON.stringify([name, body]);
  const kept = lost.get(saved);
  const press = kept ?? pressId();
  const send = (confirmation?: string) =>
    readSave(
      api.POST("/api/v1/actions/{name}", {
        params: { path: { name } },
        // A record that exists is versioned or hidden here; nothing is sent.
        body:
          "record_id" in body || !("fields" in body)
            ? body
            : {
                ...body,
                press_id: press,
                ...(confirmation !== undefined && { confirm: confirmation }),
              },
        signal,
      }),
    ).catch(unnaming);
  try {
    const answer = await send().catch(async (error: unknown) => {
      if (
        confirm === undefined ||
        !(error instanceof ApiError) ||
        error.kind !== "actions.unconfirmed" ||
        typeof error.detail?.value !== "string"
      )
        throw error;
      if (!(await confirm({ name, body, deletes: error.message }, signal)))
        throw forbidden("The person did not confirm this delete");
      signal.throwIfAborted();
      return send(error.detail.value);
    });
    lost.delete(saved);
    return answer;
  } catch (error) {
    // A record write, which has no press: sent again, it may be saved twice.
    if (error instanceof ApiError && error.kind === "actions.outcome_unknown") {
      lost.delete(saved);
      throw error;
    }
    const refused =
      error instanceof ApiError && error.status >= 400 && error.status < 500;
    // An edit or a hide writes a record, and there a 503 `unavailable` says
    // nothing was written.
    if ("record_id" in body) {
      if (
        !(error instanceof ApiError) ||
        refused ||
        (error.status === 503 && error.kind === "unavailable")
      )
        throw error;
      throw withAdvice(error, MAYBE_SAVED);
    }
    // A refusal of a repeat says nothing of the first try: a press that was
    // once lost is kept until an answer to it comes. A new one that the api
    // refused queued nothing.
    if (kept !== undefined || !refused) lost.set(saved, press);
    if (!(error instanceof ApiError) || (refused && kept === undefined))
      throw error;
    throw withAdvice(error, MAYBE_GONE);
  }
}

const withAdvice = (error: ApiError, advice: string) =>
  new ApiError(error.status, error.kind, `${error.message} ${advice}`);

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
    const body = actionBody(request.body);
    if (confirm && !(await confirm({ name: request.name, body }, signal)))
      throw forbidden("The person did not confirm this save");
    signal.throwIfAborted();
    // The api's own words reach the script, as a refused query's do, save
    // where the caller keeps them.
    return await told(post(request.name, body, signal, confirm, unnaming));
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
            query: { keys_json: JSON.stringify(keys) },
          },
          signal,
        })
        .then((answer) => {
          judge(answer.response);
          return answer;
        }),
    ).then(forScript),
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
  return refusal(
    read(
      api.GET("/api/v1/records/{type}/find", {
        params: { path: { type: request.type }, query },
        signal,
      }),
    ).then(forScript),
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
