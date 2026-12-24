import { queryOptions } from "@tanstack/react-query";
import { api, read } from "../../../api/client";
import { readFor } from "../../../api/reader";
import type { operations } from "../../../api/schema";
import type { SignedInPageViewer } from "../../viewer";

export type Limits =
  operations["get_action_limits"]["responses"][200]["content"]["application/json"];
export type FieldLimit = Limits["fields"][number];

/**
 * What the api says this person may do with the action on this row. `turn` is
 * new for each try and for the reading after one, so no figure from before a
 * send is ever shown after it.
 */
export const limitsQuery = (
  action: string,
  entityKey: string | null,
  viewer: SignedInPageViewer,
  turn: string,
) =>
  queryOptions({
    queryKey: ["pages", "action_limits", action, entityKey, viewer, turn],
    queryFn: async ({ signal }) => {
      const asked = api.GET("/api/v1/actions/{name}", {
        params: {
          path: { name: action },
          // One that starts from nothing has no row to name.
          query: entityKey === null ? {} : { entity_key: entityKey },
        },
        signal,
      });
      const limits = await read(asked);
      // Values of the row are shown to whom they were read for, and to nobody else.
      if (limits.row !== undefined) readFor((await asked).response, viewer);
      return limits;
    },
    retry: false,
    // It may hold values of the row: gone when the panel closes, and never in the
    // answers a tab keeps across a reload.
    gcTime: 0,
    meta: { keep: () => false },
    refetchOnWindowFocus: false,
  });

// As the api writes a number in its own line of limits.
const NUMBER = new Intl.NumberFormat("en", { maximumFractionDigits: 20 });

/** A figure with its unit. A word such as count does not stand beside one. */
export const figure = (value: number, unit: string | null | undefined) =>
  NUMBER.format(value) + (unit && !isWord(unit) ? ` ${unit}` : "");

export const isWord = (unit: string) => /^[a-z]+$/u.test(unit);

/** A total's window, such as 7d or 24h, in words. */
export function windowWords(window: string) {
  const count = Number(window.slice(0, -1));
  const word = window.endsWith("h") ? "hour" : "day";
  return `${String(count)} ${word}${count === 1 ? "" : "s"}`;
}

/** The digits after the point, also of a number written as 1.5e-7. */
function places(value: number) {
  const [digits = "", exponent = "0"] = String(value).split("e");
  return Math.max(0, (digits.split(".")[1]?.length ?? 0) - Number(exponent));
}

/** The difference of two figures, without the tail a binary fraction leaves. */
function difference(typed: number, most: number) {
  return Number(
    (typed - most).toFixed(
      Math.min(100, Math.max(places(typed), places(most))),
    ),
  );
}

/** What is left of a total capped with `<` may not all be taken. */
export const under = ({ op, value }: { op: string; value: number }) =>
  op === "<" && value > 0 ? "under " : "";

/** The lower of what one try may take and what is left, as the api says it. */
export const tightest = (limit: FieldLimit | undefined) =>
  (limit?.tighter === "left" ? limit.left : limit?.per_press) ?? undefined;

/** Whether what is typed is past the tightest limit. */
export function isOver(limit: FieldLimit | undefined, typed: string) {
  const most = tightest(limit);
  if (most === undefined || typed === "") return false;
  return most.op === "<"
    ? Number(typed) >= most.value
    : Number(typed) > most.value;
}

/**
 * The limit under a number field: the tightest first, then the others in one
 * quiet line. Where the api states no figure, only that other rules apply.
 */
export function LimitLines({
  id,
  overId,
  limit,
  answer,
  typed,
  min,
  alone,
  use,
}: {
  id: string;
  overId: string;
  limit: FieldLimit | undefined;
  answer: Limits;
  typed: string;
  /** The field's own least, so no button offers what the field refuses. */
  min: number | undefined;
  /** No field has a figure, and this one says for all that other rules apply. */
  alone: boolean;
  use: (value: number) => void;
}) {
  const most = tightest(limit);
  if (limit === undefined || most === undefined)
    return alone && answer.more_rules ? (
      <p id={id} className="text-meta text-ink-secondary">
        more rules apply
      </p>
    ) : null;
  const { unit, per_press: perPress, left } = limit;
  const over = isOver(limit, typed);
  const nothing = left !== null && limit.tighter === "left" && left.value === 0;
  // A total that all share is not the person's own, and is never said as theirs.
  const whose = left?.per === "everyone" ? " for everyone" : "";
  // The cap of the total that leaves this much, from the same answer.
  const cap = answer.limits.find(
    ({ subject }) => subject === `totals.${left?.total ?? ""}`,
  )?.value;
  const quiet = [
    // Alone, the most of one try is already the first line.
    ...(perPress && left
      ? [
          `${perPress.op === "<" ? "under " : ""}${figure(perPress.value, unit)} each time`,
        ]
      : []),
    ...(left
      ? [
          `${under(left)}${
            typeof cap === "number"
              ? `${NUMBER.format(left.value)} of ${figure(cap, unit)}`
              : figure(left.value, unit)
          } left in ${windowWords(left.within)}${whose}`,
        ]
      : []),
    ...(answer.more_rules ? ["more rules apply"] : []),
  ].join(" · ");
  const usable =
    over &&
    most.op === "<=" &&
    most.value > 0 &&
    most.value >= (min ?? most.value);
  return (
    <div id={id} className="flex flex-col gap-1">
      <p className="flex flex-wrap items-baseline gap-x-3 font-semibold">
        <span
          id={overId}
          aria-live="polite"
          className={over ? "text-worse" : undefined}
        >
          {nothing
            ? `Nothing left in ${windowWords(left.within)}${whose}`
            : !over
              ? `${most.op === "<" ? "Under" : "Up to"} ${figure(most.value, unit)}`
              : most.op === "<"
                ? `Must be under ${figure(most.value, unit)}`
                : `${figure(difference(Number(typed), most.value), unit)} too much`}
        </span>
        {usable && (
          <button
            type="button"
            className="cursor-pointer font-semibold text-accent underline underline-offset-4 pointer-coarse:-my-3 pointer-coarse:min-h-(--tap)"
            onClick={() => {
              use(most.value);
            }}
          >
            Use {figure(most.value, unit)}
          </button>
        )}
      </p>
      {quiet !== "" && <p className="text-meta text-ink-secondary">{quiet}</p>}
    </div>
  );
}
