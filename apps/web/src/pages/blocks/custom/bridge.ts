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
import {
  choiceRefusal,
  DRAWING_CONTRACT,
  FIT_LEAST,
  FIT_MOST,
  FIT_SETTLES_MS,
  CHOICE_SPACING_MS,
  offersChoice,
  type DrawingStream,
  type DrawnChoices,
} from "../drawn-marks";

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
  } = {},
  drawn: DrawnChoices & {
    /** Takes the height the drawing asks for; absent, the frame keeps its own. */
    fit?: (height: number) => void;
    /** Carries later answers and choices to a drawing that listens. */
    stream?: DrawingStream;
    pending?: boolean;
    /** Whether the reader's latest click or key landed in this drawing. */
    inFrame?: () => boolean;
    /** The source of the number formatter and the meanings `mb.format` and `mb.meaning` read. */
    figures?: {
      formatter: string;
      meanings: Readonly<Record<string, { name: string; text: string }>>;
    };
  } = {},
): Plugin {
  const { records = [], offered = [] } = reads;
  const {
    chosen = {},
    choices = {},
    choose,
    fit,
    stream,
    pending = false,
    inFrame = () => false,
    figures,
  } = drawn;
  // A click that counts is one in this drawing, not anywhere on the page.
  const clicked = () => navigator.userActivation.isActive && inFrame();
  // The choices the drawing sees now, which a streamed update may have moved.
  const offeredNow = () => stream?.current.choices ?? choices;
  // When the drawing started, for one that streams no updates.
  const started = performance.now();
  // A choice at a time: the calls of one handler make one, and another needs
  // a quarter second more while the click is still recent, a few seconds.
  let choosing = false;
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
  const meanings = JSON.stringify(figures?.meanings ?? {}).replaceAll(
    "<",
    "\\u003c",
  );
  const arrived = pastArrival();
  return {
    name: "block",
    version: "1.0.0",
    host: {
      events: {
        failure: (value: unknown) => (value === true ? true : undefined),
        listening: (value: unknown) => (value === true ? true : undefined),
      },
      ...(stream !== undefined && {
        mount(context) {
          const detach = stream.attach((update) => {
            context.emit("block.data", update);
          });
          const stop = context.on("block.listening", () => {
            stream.listening = true;
          });
          return () => {
            stop();
            detach();
          };
        },
      }),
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
            if (!arrived() || !clicked())
              throw forbidden(
                "A choice requires transient user activation on the page",
              );
            if (choosing) throw forbidden("One choice at a time");
            choosing = true;
            window.setTimeout(() => {
              choosing = false;
            }, CHOICE_SPACING_MS);
            const refused = choose(request.name, request.value);
            if (refused !== undefined) throw forbidden(refused);
            return true;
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
            if (performance.now() - since > FIT_SETTLES_MS && !clicked())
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
      const choose = (name, value) => context.call("block.choose", {name, value});
      // The drawing's own height, unless it names one: the body holds what it drew.
      const fit = height => context.call("block.fit", {height: typeof height === "number" ? height : context.window.document.body.scrollHeight});
      const data = ${settings};
      // Written in the frame, so hovering over marks costs no message to the host.
      const writeNumber = ${figures?.formatter ?? "(value => String(value))"};
      const format = (value, name, short) => writeNumber(value, String(name), short === true || (short !== null && typeof short === "object" && short.short === true));
      const meanings = ${meanings};
      const meaning = name => Object.hasOwn(meanings, String(name)) ? { ...meanings[String(name)] } : undefined;
      const block = { ...data, action, open };
      // A drawing that listens draws each later answer in place, in the same
      // document, so nothing reloads and the page does not move.
      const listeners = [];
      const onData = draw => {
        if (typeof draw !== "function") throw new TypeError("mb.onData takes the function that draws");
        listeners.push(draw);
        if (listeners.length === 1) context.emit("listening", true);
        return () => { const at = listeners.indexOf(draw); if (at >= 0) listeners.splice(at, 1); };
      };
      context.on("data", update => {
        Object.assign(block, { data: update.data, chosen: update.chosen, choices: update.choices, pending: update.pending });
        if (update.filters !== undefined) block.filters = update.filters;
        if (update.inputs !== undefined) block.inputs = update.inputs;
        for (const draw of [...listeners]) draw(block);
      });
      context.window.mb = Object.freeze({ actions: Object.freeze([...data.actions]), action, open, records, recordList, choose, fit, onData, format, meaning, contract: data.contract });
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
