import { queryOptions } from "@tanstack/react-query";
import { api, read } from "../../../api/client";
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
  entityKey: string,
  viewer: SignedInPageViewer,
  turn: string,
) =>
  queryOptions({
    queryKey: ["pages", "action_limits", action, entityKey, viewer, turn],
    queryFn: ({ signal }) =>
      read(
        api.GET("/api/v1/actions/{name}", {
          params: { path: { name: action }, query: { entity_key: entityKey } },
          signal,
        }),
      ),
    retry: false,
    gcTime: 0,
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

/** The difference of two figures, without the tail a binary fraction leaves. */
function difference(typed: number, most: number) {
  const places = (value: number) => String(value).split(".")[1]?.length ?? 0;
  return Number(
    (typed - most).toFixed(Math.min(20, Math.max(places(typed), places(most)))),
  );
}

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
 * quiet line. Where the api states none, nothing is drawn.
 */
export function LimitLines({
  id,
  overId,
  limit,
  answer,
  typed,
  min,
  use,
}: {
  id: string;
  overId: string;
  limit: FieldLimit | undefined;
  answer: Limits;
  typed: string;
  /** The field's own least, so no button offers what the field refuses. */
  min: number | undefined;
  use: (value: number) => void;
}) {
  const most = tightest(limit);
  if (limit === undefined || most === undefined) return null;
  const { unit, per_press: perPress, left } = limit;
  const over = isOver(limit, typed);
  const nothing = left !== null && limit.tighter === "left" && left.value === 0;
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
          `${
            typeof cap === "number"
              ? `${NUMBER.format(left.value)} of ${figure(cap, unit)}`
              : figure(left.value, unit)
          } left in ${windowWords(left.within)}`,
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
        <span id={overId} className={over ? "text-worse" : undefined}>
          {nothing
            ? `Nothing left in ${windowWords(left.within)}`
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
