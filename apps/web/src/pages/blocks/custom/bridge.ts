import { forbidden, type Plugin } from "../../../reports/host";
import { api, read } from "../../../api/client";
import type { operations } from "../../../api/schema";
import { entityPagePath } from "../../filters";
import type { BlockProps } from "../types";

type ActionBody =
  operations["run_action"]["requestBody"]["content"]["application/json"];
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
const record = (value: unknown): value is Record<string, unknown> =>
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
  if (!record(value)) throw new Error("Invalid action input");
  if (typeof value.record_id === "string" && value.hide === true)
    return { record_id: value.record_id, hide: true };
  if (
    !record(value.fields) ||
    !Object.values(value.fields).every((item) => json(item))
  )
    throw new Error("Invalid action fields");
  const fields: Record<string, Json> = {};
  for (const [key, item] of Object.entries(value.fields)) {
    if (!json(item)) throw new Error("Invalid action field");
    fields[key] = item;
  }
  if (typeof value.entity_key === "string")
    return { entity_key: value.entity_key, fields };
  if (typeof value.record_id === "string")
    return { record_id: value.record_id, fields };
  throw new Error("Invalid action entity");
}
let actionPending = false;

function releaseActivation() {
  if (navigator.userActivation.isActive)
    requestAnimationFrame(releaseActivation);
  else actionPending = false;
}

// A record's key is text; a page's address holds no control character, and a
// browser reads a whole segment of one or two dots as a step up the path.
const KEY = /^(?!\.{1,2}$)[^\p{Cc}]{1,512}$/u;

/**
 * Opens one of the block's declared pages at one key. The block names the key,
 * and may name which declared page it belongs to: `link`, or one of `links`,
 * written exactly as the page file has it. The page file names every folder, so
 * a script chooses no other folder, host or query, and a page that is not
 * declared is refused. Without a page the key opens `link`. It takes a click,
 * and the block opens one page at a time.
 */
export function pageOpener(
  link: unknown,
  open: (page: string) => Promise<unknown>,
  links?: unknown,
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
      throw forbidden("This block declares no link to open");
    const text = typeof key === "number" ? String(key) : key;
    if (typeof text !== "string" || !KEY.test(text))
      throw forbidden("Open a linked page with the record's key");
    if (page === undefined && typeof link !== "string")
      throw forbidden("Name which linked page to open");
    if (
      page !== undefined &&
      (typeof page !== "string" || !declared.includes(page))
    )
      throw forbidden("This page is not declared on the block");
    if (opening) throw forbidden("A page is already opening");
    if (!navigator.userActivation.isActive)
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

export async function runBlockAction(
  actions: readonly string[],
  request: unknown,
  signal: AbortSignal,
) {
  if (
    !record(request) ||
    typeof request.name !== "string" ||
    !/^[a-z][a-z0-9_]*$/.test(request.name) ||
    !actions.includes(request.name)
  )
    throw new Error("This action is not declared on the page");
  if (actionPending || !navigator.userActivation.isActive)
    throw forbidden(
      "This action requires transient user activation on the page",
    );
  actionPending = true;
  try {
    return await read(
      api.POST("/api/v1/actions/{name}", {
        params: { path: { name: request.name } },
        body: actionBody(request.body),
        signal,
      }),
    );
  } finally {
    requestAnimationFrame(releaseActivation);
  }
}

/**
 * A block's inputs as its script reads them: without the script itself, and
 * with the catalog's pairs of settings as the map the page file holds.
 */
export function scriptInputs(inputs: BlockProps["inputs"]) {
  const { settings } = inputs;
  return Object.fromEntries(
    Object.entries(inputs)
      .filter(([key]) => key !== "code")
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

export function blockPlugin(
  props: Pick<BlockProps, "filters" | "parameter" | "width"> & {
    inputs?: BlockProps["inputs"];
  },
  data: unknown,
  actions: readonly string[],
  datasets: readonly string[] = [],
  open: (page: string) => Promise<unknown> = () => Promise.resolve(),
): Plugin {
  // The names the reader may run, so a script hides what it cannot do. The
  // host decides each call again.
  const settings = JSON.stringify({ ...props, data, actions }).replaceAll(
    "<",
    "\\u003c",
  );
  return {
    name: "block",
    version: "1.0.0",
    host: {
      events: {
        failure: (value: unknown) => (value === true ? true : undefined),
      },
      calls: {
        action: {
          frame: true,
          handler: (request: unknown, { signal }) =>
            runBlockAction(actions, request, signal),
        },
        open: {
          frame: true,
          handler: pageOpener(props.inputs?.link, open, props.inputs?.links),
        },
      },
      middleware: [
        {
          name: "block-datasets",
          match: ["core.submitQuery", "core.fieldSuggestions", "export.query"],
          handle(request, _context, next) {
            if (
              !record(request) ||
              typeof request.dataset !== "string" ||
              !datasets.includes(request.dataset)
            )
              throw new Error("This dataset is not declared on the block");
            return next();
          },
        },
      ],
    },
    frame: {
      setup: `var __anfraPlugin = { default(context) {
      // A resize observer that runs out of time in a frame is no fault of the script.
      context.window.addEventListener("error", event => { if (!String(event.message).startsWith("ResizeObserver loop")) context.emit("failure", true); });
      context.window.addEventListener("unhandledrejection", () => context.emit("failure", true));
      // mb is Metrics Book's own name in the frame; Anfra stays the SDK's.
      const action = (name, body) => context.call("block.action", {name, body});
      const open = (key, page) => context.call("block.open", page === undefined ? key : {key, page});
      context.window.mb = Object.freeze({ action, open });
      context.provide({ ...${settings}, action, open });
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
