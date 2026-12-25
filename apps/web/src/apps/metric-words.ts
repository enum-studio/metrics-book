/*
 * The app's `mb.format`, `mb.change` and `mb.metricName` (D12). The api names
 * the metrics of the app's reads that this person may see, asked once a frame
 * at the first of the three calls, and a name outside that list gets one answer
 * whether the metric exists or not. The text,
 * the tone and the card are made by a drawn block's own functions. The app is
 * told the text and the tone, and nothing of the card: not its words, not its
 * size.
 */
import {
  DEFAULT_NUMBER_BRAND,
  formatSpec,
  formatterOf,
  type NumberBrand,
} from "@metrics-book/charts";
import { api, ApiError, read as answered } from "../api/client";
import {
  changeOf,
  resolveMetricKey,
} from "../pages/blocks/custom/metric-figures";
import { record } from "../reports/calls";
import { forbidden } from "../reports/host";
import type { Meaning, NameBox } from "../shell/explained";
import { bucket, CallRefused, type Call } from "./bridge";
import type { ShellApp, ShellAppMetric } from "./contract";
import { APP_GONE, APP_PAUSED, type Gate } from "./gate";

/** Our card, where the app's page says one of its names stands. */
export type AppName = {
  meaning: Meaning;
  /** In the frame's pixels, held within it. */
  box: NameBox;
  state: "pointed" | "kept";
};

/** How long the api's word on the app's metrics is kept in a frame. */
export const METRICS_KEPT_MS = 600_000;

/**
 * How long the menu's word that the app is open answers for these three calls, so the
 * longest a pause takes to reach them. They hand over words the app was already told,
 * and a page may write a hundred numbers at once.
 */
export const CHECK_KEPT_MS = 10_000;

/** How long a read that failed is the answer, so a loop of calls is no loop of requests. */
export const FAILED_KEPT_MS = 2_000;

const NOT_YOURS =
  "This app has no such metric for you: none of its reads lists it, or you cannot see it";

/** A number, the decimal text of one, or nothing. */
const amount = (value: unknown) =>
  value === null ||
  value === undefined ||
  typeof value === "number" ||
  (typeof value === "string" && value.length <= 100);

/** The box held within a frame of this size; undefined where none of it is in. */
function heldBox(
  value: unknown,
  frame: { width: number; height: number },
): NameBox | undefined {
  if (!record(value)) return undefined;
  const { left, top, width, height } = value;
  if (
    ![left, top, width, height].every(
      (each) => typeof each === "number" && Number.isFinite(each),
    )
  )
    return undefined;
  const at = { left, top, width, height } as NameBox;
  const x = Math.max(at.left, 0);
  const y = Math.max(at.top, 0);
  const right = Math.min(at.left + at.width, frame.width);
  const bottom = Math.min(at.top + at.height, frame.height);
  return right > x && bottom > y
    ? { left: x, top: y, width: right - x, height: bottom - y }
    : undefined;
}

export function metricWords({
  app,
  gate,
  judge,
  brand = () => Promise.resolve(DEFAULT_NUMBER_BRAND),
  arrived,
  mayInterrupt,
  frameSize,
  onName,
}: {
  app: Pick<ShellApp, "name" | "reads">;
  gate: Gate;
  /** Refuses an answer read for someone else, by throwing. */
  judge: (answer: Response) => void;
  /** The project's locale and currency. */
  brand?: () => Promise<NumberBrand>;
  /** Whether the click that opened the app has lapsed. */
  arrived: () => boolean;
  /** Whether the person is in the frame and nothing of ours is over it. */
  mayInterrupt: () => boolean;
  /** The frame as it is drawn now; undefined where it is not. */
  frameSize: () => { width: number; height: number } | undefined;
  /** Opens or closes the one card. False where none may stand now. */
  onName: (shown: AppName | null) => boolean;
}): Readonly<Record<"format" | "change" | "metricName", Call>> {
  const ask = async (): Promise<readonly ShellAppMetric[]> => {
    try {
      const answer = await answered(
        // No call's own signal: the one answer serves them all.
        api
          .GET("/api/v1/apps/{name}/metrics", {
            params: { path: { name: app.name } },
          })
          .then((said) => {
            judge(said.response);
            return said;
          }),
      );
      return answer.metrics;
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      if (error.kind === APP_PAUSED) gate.stop("paused");
      if (error.kind === APP_GONE) gate.stop("gone");
      throw new CallRefused(error.kind, error.message);
    }
  };
  // Calls made at once share one read of the menu and one request.
  let checked: { until: number; apps: ReturnType<Gate["check"]> } | undefined;
  const menu = () => {
    if (checked === undefined || performance.now() >= checked.until) {
      // Counted from the asking, so an answer that is slow to come is not older.
      const asked = {
        until: performance.now() + CHECK_KEPT_MS,
        apps: gate.check(new AbortController().signal),
      };
      asked.apps.catch(() => {
        asked.until = performance.now() + FAILED_KEPT_MS;
      });
      checked = asked;
    }
    return checked.apps;
  };
  let kept:
    | {
        reads: string;
        until: number;
        metrics: Promise<readonly ShellAppMetric[]>;
      }
    | undefined;
  const metrics = async () => {
    if (gate.signal.aborted)
      throw new CallRefused(APP_PAUSED, "This app is closed.");
    // Nothing to ask of: the person holds no read of this app.
    if (app.reads.length === 0) return [];
    // A paused app and one taken from the person are refused here.
    const held = (await menu()).find(({ name }) => name === app.name)?.reads;
    if (held === undefined || held.length === 0) return [];
    // A read given or taken since is asked about again.
    const reads = JSON.stringify(held);
    if (kept?.reads !== reads || performance.now() >= kept.until) {
      const asked = {
        reads,
        until: performance.now() + METRICS_KEPT_MS,
        metrics: ask(),
      };
      asked.metrics.catch(() => {
        asked.until = performance.now() + FAILED_KEPT_MS;
      });
      kept = asked;
    }
    return kept.metrics;
  };
  /** The metric a name means, by the one rule a drawn block has. */
  const metric = async (name: unknown) => {
    const list = await metrics();
    const byKey = new Map(
      list.map((each) => [`${each.dataset}.${each.name}`, each]),
    );
    let key: string | undefined;
    try {
      key = resolveMetricKey([...byKey.keys()], name);
    } catch (error) {
      // A bare name in two datasets, both of them the person's.
      throw forbidden(error instanceof Error ? error.message : NOT_YOURS);
    }
    const found = key === undefined ? undefined : byKey.get(key);
    if (found === undefined) throw forbidden(NOT_YOURS);
    return found;
  };
  // A table's names are each checked once as it is drawn; a pointer moving over
  // them asks far less often than this, and a card that takes the focus less.
  const mayName = bucket(100, 10);
  const mayPoint = bucket(10, 2);
  const mayKeep = bucket(5, 0.5);
  const tooMany = () =>
    new CallRefused("too_many_calls", "Too many names at once.");
  // A card asked for before the last report of the page is not opened after it.
  let turn = 0;
  return {
    async format(request) {
      if (!record(request) || !amount(request.value))
        throw forbidden("Pass a metric's name and a number or null");
      const { format } = await metric(request.name);
      const own = await brand();
      const { short } = request;
      return formatterOf({ value: formatSpec(format, own) }, own)(
        request.value,
        "value",
        // As a drawn block takes it: `true` or `{short: true}`.
        short === true || (record(short) && short.short === true),
      );
    },
    async change(request) {
      if (
        !record(request) ||
        !amount(request.value) ||
        !amount(request.base) ||
        !(
          request.as === undefined ||
          request.as === "percent" ||
          request.as === "number"
        )
      )
        throw forbidden(
          'Pass a metric\'s name, a number, the number it is compared with, and "number" for the difference',
        );
      const found = await metric(request.name);
      return (
        changeOf(
          found,
          request.value,
          request.base,
          request.as === "number" ? "number" : "percent",
          await brand(),
        ) ?? null
      );
    },
    async metricName(request, signal) {
      if (!record(request)) throw forbidden("Say which name to explain");
      const { name, state } = request;
      // Closing is always taken, or a card could be left standing.
      if (state === "left") {
        turn += 1;
        onName(null);
        return true;
      }
      if (state === "named") {
        if (!mayName()) throw tooMany();
        await metric(name);
        return true;
      }
      if (state !== "pointed" && state !== "kept")
        throw forbidden("Say which name to explain");
      if (!(state === "kept" ? mayKeep() : mayPoint())) throw tooMany();
      // A card to press in takes the focus: the person's own press, in the app.
      if (
        state === "kept" &&
        !(arrived() && navigator.userActivation.isActive && mayInterrupt())
      )
        throw forbidden(
          "A name's card opens on the person's own press in your page",
        );
      turn += 1;
      const mine = turn;
      const found = await metric(name);
      const frame = frameSize();
      // Not for a document that has gone, or a person who has since left the page.
      if (
        mine !== turn ||
        frame === undefined ||
        signal.aborted ||
        (state === "kept" && !mayInterrupt())
      )
        return false;
      const box = heldBox(request.box, frame);
      if (box === undefined)
        throw forbidden("Say where the name is, as four numbers in your page");
      return onName({
        meaning: {
          name: found.label,
          text: found.text,
          opens: { dataset: found.dataset, metric: found.name },
        },
        box,
        state,
      });
    },
  };
}
