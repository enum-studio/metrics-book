import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Clock3, Users } from "lucide-react";
import { useRef, useState } from "react";
import { ApiError } from "../api/client";
import { usageQuery, type ResourceUsage, type UsageKind } from "../api/usage";
import { calendarDate } from "../shell/dates";
import { Popover } from "../shell/popover";
import type { ResourceRef } from "../shell/resource-kind";
import { DOORS, Meter, WeekBars, number } from "./parts";
import "./usage.css";

const people = (count: number) =>
  `${String(count)} ${count === 1 ? "person" : "people"}`;
const agents = (count: number) =>
  `${String(count)} ${count === 1 ? "agent" : "agents"}`;

/** No read at all in the kept history: the api's null unused_days with no last read day. */
export const neverRead = (usage: ResourceUsage) =>
  usage.unused_days === null &&
  usage.last_read_day === null &&
  usage.reads_30d === 0;

/**
 * The chip's words: who read it in the last 30 days, how long it has sat
 * unread, or since when nobody has. Empty when no reads are counted yet, so
 * the chip never names a window the counts do not cover.
 */
export function usageText(usage: ResourceUsage): string {
  if (usage.unused_days !== null)
    return `Not read in ${String(usage.unused_days)} days`;
  if (neverRead(usage))
    return usage.history_since === null
      ? ""
      : `Not read since ${calendarDate(usage.history_since)}`;
  return `Read by ${people(usage.people_30d)}${usage.agents_30d > 0 ? ` and ${agents(usage.agents_30d)}` : ""}`;
}

const ordinal = (n: number) => {
  const tail = n % 100;
  if (tail >= 11 && tail <= 13) return `${String(n)}th`;
  return `${String(n)}${["th", "st", "nd", "rd"][n % 10] ?? "th"}`;
};

/** What the popover shows: the same numbers as the chip, then how they split. */
export function UsageBody({
  usage,
  kind,
}: {
  usage: ResourceUsage;
  kind: ResourceRef["kind"];
}) {
  // The chip is empty, so this never opens, until a first rollup has run.
  if (neverRead(usage) && usage.history_since !== null)
    return (
      <div className="u-pop">
        <p>
          <strong>
            {`No one has read this since ${calendarDate(usage.history_since)}.`}
          </strong>
        </p>
        <p className="u-note">{usage.how_counted}</p>
        <Link to="/admin/usage" className="link">
          See every unused resource
        </Link>
      </div>
    );
  if (usage.unused_days !== null)
    return (
      <div className="u-pop">
        <p>
          <strong>No one has read this in {usage.unused_days} days.</strong>
        </p>
        <p className="u-note">
          Not in a page, a report email or an agent&apos;s answer. If it is no
          longer needed, retiring it is a pull request that removes it from the
          project.
        </p>
        <Link to="/admin/usage" className="link">
          See every unused resource
        </Link>
      </div>
    );
  const doors = DOORS.filter(({ key }) => usage.doors[key] > 0);
  const most = Math.max(1, ...doors.map(({ key }) => usage.doors[key]));
  return (
    <div className="u-pop">
      <dl className="u-big">
        <div>
          <dd>{number(usage.people_30d)}</dd>
          <dt>people</dt>
        </div>
        <div>
          <dd>{number(usage.agents_30d)}</dd>
          <dt>agents</dt>
        </div>
        <div>
          <dd>{number(usage.reads_30d)}</dd>
          <dt>reads</dt>
        </div>
      </dl>
      <p className="u-note">
        The {ordinal(usage.rank)} most read of {usage.of} {kind}s.
      </p>
      <h3 className="u-h">Each week</h3>
      <WeekBars weeks={usage.weeks} />
      {doors.length > 0 && (
        <>
          <h3 className="u-h">By door</h3>
          <ul className="u-doors">
            {doors.map(({ key, label, Icon }) => (
              <li key={key}>
                <Icon size={14} aria-hidden="true" />
                <span className="u-grow">{label}</span>
                <Meter share={usage.doors[key] / most} />
                <span className="u-num">{number(usage.doors[key])}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {usage.teams.length > 0 && (
        <>
          <h3 className="u-h">By team</h3>
          <p className="u-teams">
            {usage.teams.map((team) => (
              <span key={team.team}>
                {team.label} <strong>{team.people}</strong>
              </span>
            ))}
          </p>
        </>
      )}
      <p className="u-note">{usage.how_counted}</p>
    </div>
  );
}

/**
 * "Read by 28 people and 4 agents" and its popover (spec S2). The api answers
 * 404 for a resource the caller cannot see, and then there is no chip.
 */
export function UsageChip(props: ResourceRef) {
  return props.kind === "term" ? null : (
    <KindChip {...props} kind={props.kind} />
  );
}

function KindChip(props: ResourceRef & { kind: UsageKind }) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const usage = useQuery(usageQuery(props.kind, props.target));
  if (usage.isPending) return null;
  if (usage.isError)
    return usage.error instanceof ApiError &&
      usage.error.status === 404 ? null : (
      <span className="u-chip u-cold" title={usage.error.message}>
        Usage unavailable
      </span>
    );
  const text = usageText(usage.data);
  if (text === "") return null;
  const cold = usage.data.unused_days !== null || neverRead(usage.data);
  const Icon = cold ? Clock3 : Users;
  return (
    <>
      <button
        ref={anchor}
        type="button"
        className="u-chip"
        data-usage={cold ? "unused" : "used"}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={text}
        title={`${text}. Usage in the last 30 days.`}
        onClick={() => {
          setOpen(!open);
        }}
      >
        <Icon size={14} aria-hidden="true" />
        <span className="u-text">{text}</span>
        {/* The filter bar says this much; its name stays the sentence. */}
        <span
          className="u-total"
          aria-hidden="true"
          data-total={number(usage.data.people_30d + usage.data.agents_30d)}
        />
      </button>
      <Popover
        anchor={anchor}
        open={open}
        title="Usage, last 30 days"
        onClose={() => {
          setOpen(false);
        }}
      >
        <UsageBody usage={usage.data} kind={props.kind} />
      </Popover>
    </>
  );
}
