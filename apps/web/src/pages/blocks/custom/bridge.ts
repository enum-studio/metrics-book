import { forbidden, type Plugin } from "../../../reports/host";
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

export { pageOpener };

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
): Plugin {
  const { records = [], offered = [], csv } = reads;
  // The names the reader may run, so a script hides what it cannot do. The
  // host decides each call again.
  const settings = JSON.stringify({
    ...props,
    data,
    actions: offered,
  }).replaceAll("<", "\\u003c");
  const arrived = pastArrival();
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
        open: {
          frame: true,
          handler: pageOpener(props.inputs?.link, open, props.inputs?.links),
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
      const records = (type, keys) => context.call("block.records", {type, keys});
      const recordList = (type, filter) => context.call("block.recordList", {type, filter});
      const csv = rows => context.call("block.csv", rows);
      const data = ${settings};
      context.window.mb = Object.freeze({ actions: Object.freeze([...data.actions]), action, open, records, recordList, csv });
      context.provide({ ...data, action, open });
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
