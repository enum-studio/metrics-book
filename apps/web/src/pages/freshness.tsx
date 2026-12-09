import { KindLink } from "../shell/ui";
import { Link } from "@tanstack/react-router";
import { Clock3, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Popover } from "../shell/popover";
import { utcDateTime } from "../shell/dates";
import type { Page } from "./data";
import "./views.css";

type DataFreshness = NonNullable<Page["data_freshness"]>;
type Input = Pick<
  DataFreshness["inputs"][number],
  "loaded_at" | "source_updated_at"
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

/** The earliest of one timestamp across the inputs that have it. */
export function oldest(
  inputs: readonly Input[],
  key: "loaded_at" | "source_updated_at",
): string | null {
  return inputs.reduce<string | null>((earliest, input) => {
    const value = input[key];
    if (value && (!earliest || Date.parse(value) < Date.parse(earliest)))
      return value;
    return earliest;
  }, null);
}

/**
 * The time the data runs through: the oldest source update when every input
 * reports one, else the oldest load.
 */
export function throughOf(inputs: readonly Input[]): string | null {
  const updates = inputs.every((input) => input.source_updated_at !== null);
  return (
    (updates ? oldest(inputs, "source_updated_at") : null) ??
    oldest(inputs, "loaded_at")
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
 * the oldest source update when every input reports one, else the oldest load.
 */
export function freshnessSummary(freshness: DataFreshness, now = Date.now()) {
  const { inputs } = freshness;
  const behind = inputs.filter((input) => input.behind);
  const loaded = oldest(inputs, "loaded_at");
  const unrecorded = inputs.some((input) => input.loaded_at === null);
  const through = throughOf(inputs);
  const partial = !freshness.complete || unrecorded;
  const text =
    behind.length === 1
      ? `${behind[0]?.label ?? "An input"} is behind`
      : behind.length > 1
        ? `${String(behind.length)} inputs are behind`
        : loaded === null
          ? "Load time unknown"
          : `${partial ? "Known inputs updated" : "Updated"} ${ago(loaded, now)}`;
  return { behind, loaded, through, partial, unrecorded, text };
}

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
 * The page's data trust at a glance: when its inputs last loaded and the date
 * its numbers run through. An input that is behind turns it to the warning
 * role, with an icon and words. It opens a list of every input.
 */
export function FreshnessPill({
  freshness,
}: {
  freshness: Page["data_freshness"];
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const now = useMinuteClock();
  if (freshness === undefined || freshness.inputs.length === 0) return null;
  const summary = freshnessSummary(freshness, now);
  const late = summary.behind.length > 0;
  const Icon = late ? TriangleAlert : Clock3;
  return (
    <>
      <button
        ref={anchor}
        type="button"
        className="fresh"
        data-fresh={late ? "behind" : summary.partial ? "partial" : "fresh"}
        aria-haspopup="dialog"
        aria-expanded={open}
        title={
          summary.loaded === null
            ? undefined
            : `Oldest ${summary.partial ? "known " : ""}input load ${utcDateTime(summary.loaded)}`
        }
        onClick={() => {
          setOpen(!open);
        }}
      >
        <Icon size={14} aria-hidden="true" />
        <span className="fresh-text">{summary.text}</span>
        {summary.through !== null && (
          <span className="fresh-thru">
            through{" "}
            <time dateTime={summary.through}>
              {shortDate.format(new Date(summary.through))}
            </time>
          </span>
        )}
      </button>
      <Popover
        anchor={anchor}
        open={open}
        title="Data freshness"
        onClose={() => {
          setOpen(false);
        }}
      >
        {freshness.inputs.map((input) => (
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
              {input.loaded_at === null ? (
                "No load record"
              ) : (
                <>
                  {input.behind ? "Last loaded " : "Loaded "}
                  <time
                    dateTime={input.loaded_at}
                    title={utcDateTime(input.loaded_at)}
                  >
                    {shortTime.format(new Date(input.loaded_at))}
                  </time>
                </>
              )}
            </span>
          </KindLink>
        ))}
        {late && (
          <p className="pop-note">
            An input that is behind has not loaded on time, so the newest
            numbers that come from it may be missing.
          </p>
        )}
        {summary.unrecorded && (
          <p className="pop-note">Some inputs have no load record.</p>
        )}
        {!freshness.complete && (
          <p className="pop-note">
            Freshness could be traced for only part of the upstream data.
          </p>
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
