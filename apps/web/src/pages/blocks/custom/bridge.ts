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
 * Opens the block's declared `link` at one key. The block names the key only:
 * the page file names the folder, so a script chooses no other folder, host or
 * query. It takes a click, and the block opens one page at a time.
 */
export function pageOpener(
  link: unknown,
  open: (page: string) => Promise<unknown>,
) {
  let opening = false;
  return async (key: unknown) => {
    if (typeof link !== "string")
      throw forbidden("This block declares no link to open");
    const text = typeof key === "number" ? String(key) : key;
    if (typeof text !== "string" || !KEY.test(text))
      throw forbidden("Open a linked page with the record's key");
    if (opening) throw forbidden("A page is already opening");
    if (!navigator.userActivation.isActive)
      throw forbidden(
        "Opening a page requires transient user activation on the page",
      );
    opening = true;
    try {
      await open(entityPagePath(link, text));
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

export function blockPlugin(
  props: Pick<BlockProps, "filters" | "parameter" | "width"> & {
    inputs?: BlockProps["inputs"];
  },
  data: unknown,
  actions: readonly string[],
  datasets: readonly string[] = [],
  open: (page: string) => Promise<unknown> = () => Promise.resolve(),
): Plugin {
  const settings = JSON.stringify({ ...props, data }).replaceAll(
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
          handler: pageOpener(props.inputs?.link, open),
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
      context.provide({ ...${settings}, action: (name, body) => context.call("block.action", {name, body}), open: (key) => context.call("block.open", key) });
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
