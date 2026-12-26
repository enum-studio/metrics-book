import { KindLink } from "../shell/ui";
import { Link } from "@tanstack/react-router";
import { Clock3, TriangleAlert } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Popover, placeUnder } from "../shell/popover";
import { utcDateTime } from "../shell/dates";
import type { Page } from "./data";
import "./views.css";

type DataFreshness = NonNullable<Page["data_freshness"]>;
type Input = Pick<
  DataFreshness["inputs"][number],
  "loaded_at" | "checked_at" | "source_updated_at" | "frozen"
>;

const HOUR = 3_600_000;

const shortDate = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});
const shortTime = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "UTC",
});

/** A load's time, and any moment compared with one, as the page writes it. */
export const loadTime = (at: string | number) => shortTime.format(new Date(at));

/**
 * How far an input's data goes: when its source was last asked and had no new
 * rows, else its last load. The api gives `checked_at` only where it is the
 * later one; an older api never does.
 */
export const upToDateAt = (
  input: Pick<Input, "checked_at" | "loaded_at">,
): string | null => input.checked_at ?? input.loaded_at;

/** What the oldest age of these inputs is of: a load, or a check that found nothing new. */
export const ageOf = (inputs: readonly Input[]) =>
  loading(inputs).some((input) => input.checked_at !== undefined)
    ? "load or check"
    : "load";

/**
 * The inputs whose age says how fresh the numbers are: a frozen one brings no
 * new rows, so it counts only where every input is frozen.
 */
export function loading<T extends Input>(inputs: readonly T[]): readonly T[] {
  const live = inputs.filter((input) => input.frozen !== true);
  return live.length > 0 ? live : inputs;
}

export const FROZEN_NOTE =
  "A frozen input is a copy that brings no new rows, so its age is not counted.";

/** Why a freshness answer is not the whole of what the numbers read. */
export const partNote = (freshness: {
  live_input_withheld?: true | undefined;
}) =>
  freshness.live_input_withheld
    ? "A live input is not shown, so how recent its data is cannot be told here."
    : "Freshness could be traced for only part of the upstream data.";

/** True when every input is frozen and its load is on record. */
export function allFrozen(inputs: readonly Input[]): boolean {
  return (
    inputs.length > 0 &&
    inputs.every((input) => input.frozen === true && input.loaded_at !== null)
  );
}

/** The earliest of one timestamp across the loading inputs that have it. */
export function oldest(
  inputs: readonly Input[],
  key: "up_to_date_at" | "source_updated_at",
): string | null {
  return loading(inputs).reduce<string | null>((earliest, input) => {
    const value =
      key === "up_to_date_at" ? upToDateAt(input) : input.source_updated_at;
    if (value && (!earliest || Date.parse(value) < Date.parse(earliest)))
      return value;
    return earliest;
  }, null);
}

/**
 * The time the data runs through: the oldest source update when every input
 * reports one, else the oldest load or check.
 */
export function throughOf(inputs: readonly Input[]): string | null {
  const updates = loading(inputs).every(
    (input) => input.source_updated_at !== null,
  );
  return (
    (updates ? oldest(inputs, "source_updated_at") : null) ??
    oldest(inputs, "up_to_date_at")
  );
}

/** "just now", "25 min ago", "2 h ago", "3 days ago". */
export function ago(value: string, now = Date.now()): string {
  const passed = Math.max(0, now - Date.parse(value));
  if (passed < 60_000) return "just now";
  if (passed < HOUR) return `${String(Math.floor(passed / 60_000))} min ago`;
  if (passed < 48 * HOUR) return `${String(Math.floor(passed / HOUR))} h ago`;
  return `${String(Math.floor(passed / (24 * HOUR)))} days ago`;
}

/**
 * What the pill and its list say about a page's inputs. The numbers run through
 * the oldest source update when every input reports one, else the oldest load or
 * check.
 */
export function freshnessSummary(freshness: DataFreshness, now = Date.now()) {
  const { inputs } = freshness;
  const behind = inputs.filter((input) => input.behind);
  const current = oldest(inputs, "up_to_date_at");
  const unrecorded = inputs.some((input) => upToDateAt(input) === null);
  const through = throughOf(inputs);
  const partial = !freshness.complete || unrecorded;
  const text =
    current === null
      ? "Load time unknown"
      : behind.length === 1
        ? `${behind[0]?.label ?? "An input"} is behind`
        : behind.length > 1
          ? `${String(behind.length)} inputs are behind`
          : allFrozen(inputs)
            ? `Every ${partial ? "known " : ""}input is frozen`
            : ageOf(inputs) === "load"
              ? `${partial ? "Known inputs updated" : "Updated"} ${ago(current, now)}`
              : `${partial ? "Known inputs up" : "Up"} to date as of ${loadTime(current)}`;
  return { behind, current, through, partial, unrecorded, text };
}

/**
 * Whether there is anything to say of a page's inputs: one of them, or that a
 * live one is kept from this reader.
 */
export const saysFreshness = (
  freshness: Page["data_freshness"],
): freshness is DataFreshness =>
  freshness !== undefined &&
  (freshness.inputs.length > 0 || freshness.live_input_withheld === true);

/** The clock, read again each minute while the caller is mounted. */
function useMinuteClock(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now());
    }, 60_000);
    return () => {
      clearInterval(timer);
    };
  }, []);
  return now;
}

/**
 * The page's data trust as a small chip: a warning icon when an input
 * has not loaded on time, a quiet clock otherwise. Hovering or focusing it
 * says in full what it means, as a tip that takes no focus; pressing or
 * tapping opens the list of every input.
 */
export function FreshnessPill({
  freshness,
  size = "icon",
  className,
}: {
  freshness: Page["data_freshness"];
  /** The layout's freshness part. */
  size?: "icon" | "chip";
  /** The freshness part's own class in the layout. */
  className?: string | undefined;
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  const tip = useRef<HTMLDivElement>(null);
  const tipId = useId();
  const [open, setOpen] = useState(false);
  // Hover and keyboard focus each hold the tip; it shows while either does.
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  // Put away (Escape, or the list closed) until the pointer and focus have left.
  const [dismissed, setDismissed] = useState(false);
  /** A press is about to focus the chip; its click answers it, so no tip. */
  const pressing = useRef(false);
  const now = useMinuteClock();
  const showTip = (hovered || focused) && !open && !dismissed;
  useLayoutEffect(() => {
    if (showTip && tip.current !== null)
      placeUnder(tip.current, anchor.current);
  }, [showTip]);
  useEffect(() => {
    if (!showTip) return;
    // A tip shown by hover alone is put away by Escape too, wherever focus is.
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDismissed(true);
    };
    document.addEventListener("keydown", escape);
    const follow = () => {
      if (tip.current !== null) placeUnder(tip.current, anchor.current);
    };
    window.addEventListener("scroll", follow, true);
    window.addEventListener("resize", follow);
    return () => {
      document.removeEventListener("keydown", escape);
      window.removeEventListener("scroll", follow, true);
      window.removeEventListener("resize", follow);
    };
  }, [showTip]);
  // A list closed by a press elsewhere gave the chip no focus back: the next
  // time the keyboard arrives it shows its tip.
  useEffect(() => {
    if (!open && !hovered && document.activeElement !== anchor.current)
      setDismissed(false);
  }, [open, hovered]);
  if (!saysFreshness(freshness)) return null;
  const summary = freshnessSummary(freshness, now);
  const late = summary.behind.length > 0;
  const Icon = late ? TriangleAlert : Clock3;
  const said =
    summary.through === null
      ? summary.text
      : `${summary.text} · through ${shortDate.format(new Date(summary.through))}`;
  return (
    <>
      <button
        ref={anchor}
        type="button"
        className={className ? `fresh ${className}` : "fresh"}
        data-mb-part="freshness"
        data-mb-sealed=""
        data-fresh={late ? "behind" : summary.partial ? "partial" : "fresh"}
        data-size={size === "chip" && !late ? "chip" : undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={said}
        onClick={() => {
          setOpen(!open);
        }}
        onPointerEnter={(event) => {
          // A finger's tap is the click; only a mouse or pen hovers.
          if (event.pointerType === "touch") return;
          setDismissed(false);
          setHovered(true);
        }}
        onPointerLeave={() => {
          setHovered(false);
          if (!focused) setDismissed(false);
        }}
        onPointerDown={() => {
          pressing.current = true;
        }}
        // Safari does not focus a pressed button, so nothing else ends a press.
        onPointerUp={() => {
          pressing.current = false;
        }}
        onPointerCancel={() => {
          pressing.current = false;
        }}
        onFocus={() => {
          const pressed = pressing.current;
          pressing.current = false;
          if (!pressed) setFocused(true);
        }}
        onBlur={() => {
          setFocused(false);
          if (!hovered) setDismissed(false);
        }}
      >
        <Icon size={16} aria-hidden="true" />
        {/* A chip says how old the numbers are; a late one warns, no more. */}
        {size === "chip" && !late && summary.through !== null && (
          <span className="fresh-word">{ago(summary.through, now)}</span>
        )}
      </button>
      {showTip &&
        createPortal(
          <div
            ref={tip}
            id={tipId}
            role="tooltip"
            className="pop fresh-tip"
            data-mb-sealed=""
            data-fresh={late ? "behind" : "fresh"}
          >
            {said}
          </div>,
          document.body,
        )}
      <Popover
        anchor={anchor}
        open={open}
        title="Data freshness"
        onClose={() => {
          setDismissed(true);
          setOpen(false);
        }}
      >
        <p className="pop-note fresh-said">{said}</p>
        {summary.current !== null && (
          <p className="pop-note">
            Oldest {summary.partial ? "known " : ""}input{" "}
            {ageOf(freshness.inputs)}{" "}
            <time dateTime={summary.current}>
              {utcDateTime(summary.current)}
            </time>
          </p>
        )}
        {freshness.inputs.map((input) => {
          const at = upToDateAt(input);
          return (
            <KindLink
              key={input.node_id}
              kind="model"
              values={{ name: input.node_id.replace(/^dbt_model:/u, "") }}
              className="opt-row src-row"
              render={(content) => (
                <Link
                  to="/catalog/lineage/$node"
                  params={{ node: input.node_id }}
                  className="opt-row src-row"
                  data-behind={input.behind ? "" : undefined}
                >
                  {content}
                </Link>
              )}
            >
              {input.behind ? (
                <TriangleAlert size={16} aria-hidden="true" />
              ) : (
                <Clock3 size={16} aria-hidden="true" />
              )}
              <span className="min-w-0 truncate">{input.label}</span>
              <span className="src-when">
                {input.behind && <strong>Behind. </strong>}
                {at === null ? (
                  "No load record"
                ) : (
                  <>
                    {input.frozen === true
                      ? "Frozen, through "
                      : input.checked_at !== undefined
                        ? // A failed load takes the date away, so without one
                          // nobody knows whether rows ever came.
                          `No new rows${
                            input.loaded_at === null
                              ? ""
                              : ` since ${shortDate.format(new Date(input.loaded_at))}`
                          }. ${input.behind ? "Last checked" : "Checked"} `
                        : input.behind
                          ? "Last loaded "
                          : "Loaded "}
                    <time dateTime={at} title={utcDateTime(at)}>
                      {loadTime(at)}
                    </time>
                  </>
                )}
              </span>
            </KindLink>
          );
        })}
        {late && (
          <p className="pop-note">
            An input that is behind has not loaded on time, so the newest
            numbers that come from it may be missing.
          </p>
        )}
        {freshness.inputs.some((input) => input.frozen === true) && (
          <p className="pop-note">{FROZEN_NOTE}</p>
        )}
        {summary.unrecorded && (
          <p className="pop-note">Some inputs have no load record.</p>
        )}
        {!freshness.complete && (
          <p className="pop-note">{partNote(freshness)}</p>
        )}
        {freshness.transformed_at !== null && (
          <p className="pop-note">
            Oldest contributing dbt rebuild{" "}
            <time dateTime={freshness.transformed_at}>
              {utcDateTime(freshness.transformed_at)}
            </time>
          </p>
        )}
      </Popover>
    </>
  );
}
