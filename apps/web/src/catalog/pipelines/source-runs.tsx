import { Link } from "@tanstack/react-router";
import { LINK_CARD_TARGET, LinkCard } from "../../shell/link-card";
import { usePhone } from "../../shell/phone";
import { readable } from "../../shell/text";
import {
  ageWords,
  clockIn,
  dayLabel,
  lengthWords,
  momentWords,
  readerZone,
  utcClock,
  zoneName,
} from "./period";
import type { Sources } from "./queries";
import { plannedWithin } from "./source-schedules";
import { sourceState } from "./source-state";
import { count, StatusPill } from "./status";

type Source = Sources["sources"][number];
type Activity = NonNullable<Source["activity"]>;
type PeriodRun = Activity["runs"][number];
type Day = NonNullable<Sources["period"]>["days"][number];

const DAY = 86_400_000;
const HOUR = 3_600_000;
const STAGES = ["load", "transform", "publish"] as const;
const TRIGGER = {
  schedule: "Schedule",
  manual: "Started by hand",
  deploy: "A deploy",
} as Record<string, string>;
const triggerWords = (trigger: string) => TRIGGER[trigger] ?? readable(trigger);

export const name = (source: Source) => source.label ?? readable(source.name);
const detailLink = (source: Source, failed: boolean) =>
  ({
    to: "/catalog/data-sources/$source",
    params: { source: source.id },
    search: failed ? { tab: "history", only: "failed" } : { tab: "history" },
  }) as const;

/** Sets custom properties through the CSSOM; the CSP refuses style attributes. */
const vars =
  (values: Record<`--${string}`, string>) => (element: HTMLElement | null) => {
    for (const [key, value] of Object.entries(values))
      element?.style.setProperty(key, value);
  };

/** What a mark on the timeline says. Each has its own shape, so colour never carries it alone. */
const MARKS = {
  loaded: "Loaded",
  failed: "Failed",
  missed: "Did not run",
  skipped: "Skipped",
  models: "Models only",
  planned: "Planned",
} as const;
type Mark = keyof typeof MARKS;

/** Where a run broke after its load, as the api tells it. */
const BROKE = {
  transform: "before the models were built",
  publish: "before the reports were published",
  finish: "after publishing",
};

/** An anonymous reader is told only of the stages a run recorded. */
const brokeAt = (run: PeriodRun) =>
  run.broke_at ??
  (["transform", "publish"] as const).find((name) =>
    run.stages.some(
      ({ stage, status }) => stage === name && status === "failed",
    ),
  ) ??
  null;

const runEnd = (run: PeriodRun) =>
  Date.parse(run.started_at) +
  Math.max(
    run.finished_at
      ? Date.parse(run.finished_at) - Date.parse(run.started_at)
      : 0,
    run.duration_ms ?? 0,
  );

const runMark = (run: PeriodRun): Mark =>
  run.status === "failed"
    ? "failed"
    : run.status === "skipped"
      ? "skipped"
      : run.loaded
        ? "loaded"
        : "models";

const stageWords = (stages: ReadonlySet<string>) =>
  STAGES.filter((stage) => stages.has(stage))
    .join(", ")
    .replace(/^./u, (first) => first.toUpperCase());

type Placed = {
  key: string;
  mark: Mark;
  at: number;
  end: number;
  title: string;
};

/** A source's runs and planned loads on one day, in the order they come. */
function placedOn(
  source: Source,
  day: Day,
  now: number,
  zone: string,
): Placed[] {
  const start = Date.parse(day.start);
  const end = Date.parse(day.end);
  const within = (at: number) => at >= start && at < end;
  const clocks = (at: number) => `${clockIn(at, zone)} (${utcClock(at)})`;
  const activity = source.activity;
  const planned = activity
    ? activity.planned
        .filter((entry) => entry.missed || !entry.ran)
        .map((entry) => ({
          at: Date.parse(entry.at),
          missed: entry.missed,
        }))
    : plannedWithin(source.refresh_schedules ?? [], start, end).map((at) => ({
        at,
        missed: false,
      }));
  return [
    ...planned
      .filter(({ at }) => within(at))
      .map(({ at, missed }) => ({
        key: `planned:${String(at)}`,
        mark: missed ? ("missed" as const) : ("planned" as const),
        at,
        end: at,
        title: `${clocks(at)} · ${missed ? "the planned load did not run" : at > now ? "planned" : "no load"}`,
      })),
    ...(activity?.runs ?? [])
      .filter((run) => within(Date.parse(run.started_at)))
      .map((run) => {
        const at = Date.parse(run.started_at);
        const mark = runMark(run);
        const stages = new Set<string>(run.stages.map(({ stage }) => stage));
        if (run.loaded) stages.add("load");
        const broke = brokeAt(run);
        return {
          key: run.run_id,
          mark,
          at,
          end: runEnd(run),
          title: [
            clocks(at),
            MARKS[mark].toLowerCase(),
            stages.size > 0 && stageWords(stages).toLowerCase(),
            broke && `failed ${BROKE[broke]}`,
            run.partial && "only some models",
            triggerWords(run.trigger).toLowerCase(),
            runEnd(run) > at && `took ${lengthWords(runEnd(run) - at)}`,
          ]
            .filter((part) => typeof part === "string")
            .join(" · "),
        };
      }),
  ].sort((left, right) => left.at - right.at);
}

/** Thin bars where a day holds many, so neighbours stay apart. */
const barWidth = (marks: number) =>
  marks <= 30 ? "0.4375rem" : marks <= 60 ? "0.25rem" : "0.125rem";

function DayTrack({
  source,
  marks,
  day,
  now,
}: {
  source: Source;
  marks: readonly Placed[];
  day: Day;
  now: number;
}) {
  const start = Date.parse(day.start);
  const span = Date.parse(day.end) - start;
  const percent = (time: number) =>
    Math.min(100, Math.max(0, ((time - start) / span) * 100));
  const number = (mark: Mark) =>
    marks.filter((entry) => entry.mark === mark).length;
  const planned = number("planned");
  const label = [
    count(marks.length - planned - number("missed"), "run"),
    number("failed") && `${String(number("failed"))} failed`,
    number("missed") &&
      `${count(number("missed"), "planned load")} did not run`,
    planned && `${String(planned)} planned`,
  ]
    .filter((part) => typeof part === "string")
    .join(", ");
  return (
    <div
      className="source-track"
      role="group"
      aria-label={`${name(source)}: ${label}`}
      data-source-track={name(source)}
      ref={vars({ "--bar": barWidth(marks.length) })}
    >
      {[6, 12, 18].map((hour) => (
        <i
          key={hour}
          className="source-grid"
          ref={vars({ "--x": `${String(percent(start + hour * HOUR))}%` })}
        />
      ))}
      {now >= start && now < start + span && (
        <i
          className="source-now"
          ref={vars({ "--x": `${String(percent(now))}%` })}
        />
      )}
      {marks.map(({ key, mark, at, end, title }) => {
        const place = vars({
          "--x": `${String(percent(at))}%`,
          "--w": `${String(percent(end) - percent(at))}%`,
        });
        const className = `source-mark source-mark-${mark}`;
        if (mark === "planned" || mark === "missed")
          return (
            <span key={key} ref={place} className={className} title={title} />
          );
        // The keyboard stops at failed runs; the rest open the same history.
        const failed = mark === "failed";
        return (
          <Link
            key={key}
            {...detailLink(source, failed)}
            ref={place}
            className={className}
            title={title}
            {...(failed
              ? { "aria-label": `Open the failed run: ${title}` }
              : { "aria-hidden": true, tabIndex: -1 })}
          />
        );
      })}
    </div>
  );
}

function DayAxis({ day, now, zone }: { day: Day; now: number; zone: string }) {
  const start = Date.parse(day.start);
  const span = Date.parse(day.end) - start;
  const here =
    now >= start && now < start + span ? ((now - start) / span) * 100 : null;
  return (
    <>
      {[0, 6, 12, 18, 24].map((hour) => {
        const at = hour === 24 ? 100 : ((hour * HOUR) / span) * 100;
        // The time now takes the place of an hour it would sit on: always this
        // close, and further off where the axis is narrow.
        const away = here === null ? Infinity : Math.abs(at - here);
        if (away < 12) return null;
        return (
          <span
            key={hour}
            ref={vars({ "--x": `${String(at)}%` })}
            data-edge={hour === 0 ? "start" : hour === 24 ? "end" : undefined}
            data-crowded={
              away < 25
                ? "narrow"
                : hour === 6 || hour === 18 || away < 38
                  ? "narrowest"
                  : undefined
            }
          >
            {hour === 24 ? "24:00" : clockIn(start + hour * HOUR, zone)}
          </span>
        );
      })}
      {here !== null && (
        <span
          className="source-axis-now"
          ref={vars({ "--x": `${String(here)}%` })}
          data-edge={here < 5 ? "start" : here > 95 ? "end" : undefined}
        >
          {clockIn(now, zone)}
        </span>
      )}
    </>
  );
}

/** What a day held, worst first, with how many of each. */
function dayParts(day: Activity["days"][number] | undefined): [Mark, number][] {
  if (!day) return [];
  const parts: [Mark, number][] = [
    ["missed", day.missed],
    ["failed", day.failed],
    ["skipped", day.skipped],
    ["loaded", day.passed],
  ];
  return parts.filter(([, number]) => number > 0);
}

const dayWords = (day: Activity["days"][number] | undefined) =>
  !day
    ? "no data"
    : `${count(day.runs, "run")}${day.failed ? `, ${String(day.failed)} failed` : ""}${
        day.missed ? `, ${count(day.missed, "planned load")} did not run` : ""
      }`;

function DaysTrack({ source, days }: { source: Source; days: readonly Day[] }) {
  // Thirty cells have no room for a thumb on a phone: the day picker drills in.
  const tappable = !(usePhone() && days.length > 14);
  return (
    <div
      className="source-days"
      role="group"
      aria-label={`${name(source)} by day`}
      data-source-track={name(source)}
      ref={vars({ "--days": String(days.length) })}
    >
      {days.map((day) => {
        const entry = source.activity?.days.find(
          (item) => item.date === day.date,
        );
        const parts = dayParts(entry).map(([mark, number]) => (
          <i
            key={mark}
            className={`source-part source-mark-${mark}`}
            ref={vars({ "--n": String(number) })}
          />
        ));
        const words = `${dayLabel(day.date)}: ${dayWords(entry)}`;
        return tappable ? (
          <Link
            key={day.date}
            to="/catalog/data-sources"
            search={{ period: "day", day: day.date }}
            className="source-day"
            title={words}
            aria-label={`${name(source)}, ${words}. Open the day.`}
          >
            {parts}
          </Link>
        ) : (
          <span
            key={day.date}
            className="source-day"
            role="img"
            aria-label={`${name(source)}, ${words}`}
          >
            {parts}
          </span>
        );
      })}
    </div>
  );
}

function DaysAxis({ days }: { days: readonly Day[] }) {
  return (
    <span className="source-days" ref={vars({ "--days": String(days.length) })}>
      {days.map((day, index) => {
        const last = index === days.length - 1;
        const label =
          days.length <= 8
            ? dayLabel(day.date).slice(0, 3)
            : (days.length - 1 - index) % 7 === 0
              ? dayLabel(day.date).slice(4)
              : "";
        return (
          <span
            key={day.date}
            className={`flex min-w-0 whitespace-nowrap ${
              last && days.length > 8 ? "justify-end" : "justify-center"
            }`}
          >
            {label}
          </span>
        );
      })}
    </span>
  );
}

/** The days to draw when an answer names none: the UTC day around now. */
const utcDay = (now: number): Day => {
  const start = Math.floor(now / DAY) * DAY;
  return {
    date: new Date(start).toISOString().slice(0, 10),
    start: new Date(start).toISOString(),
    end: new Date(start + DAY).toISOString(),
  };
};

const tableCount = (source: Source) =>
  source.resources.reduce(
    (total, resource) => total + resource.tables.length,
    0,
  );

/**
 * One row a source: where it stands, what ran and what is planned over the
 * period, and the rows it brought. The ones that need attention come first.
 * One day is a 24-hour timeline; several days are a cell each.
 */
export function SourcesPanel({ data, now }: { data: Sources; now: number }) {
  const zone = readerZone();
  const { period } = data;
  const days = period?.days.length ? period.days : [utcDay(now)];
  const first = days[0] ?? utcDay(now);
  const one = days.length === 1;
  const rows = data.sources
    .map((source) => ({
      source,
      state: sourceState(source, now, zone),
      marks: one ? placedOn(source, first, now, zone) : [],
    }))
    .sort(
      (left, right) =>
        Number(right.state.tone === "bad") - Number(left.state.tone === "bad"),
    );
  const drawn = new Set(
    one
      ? rows.flatMap(({ marks }) => marks.map(({ mark }) => mark))
      : rows.flatMap(({ source }) =>
          (source.activity?.days ?? []).flatMap((day) =>
            dayParts(day).map(([mark]) => mark),
          ),
        ),
  );
  const activity = data.sources.flatMap((source) => source.activity ?? []);
  return (
    <section aria-label="Sources" className="source-panel">
      <div className="source-row source-head text-meta" aria-hidden="true">
        <span className="source-name">Source</span>
        <span className="source-state">Latest load</span>
        <span className={one ? "source-axis" : "min-w-0"}>
          {one ? (
            <DayAxis day={first} now={now} zone={zone} />
          ) : (
            <DaysAxis days={days} />
          )}
        </span>
        <span className="source-rows">Rows</span>
      </div>
      <ul>
        {rows.map(({ source, state: stands, marks }) => (
          <LinkCard
            as="li"
            key={source.id}
            className="source-row"
            data-tone={stands.tone}
          >
            <span className="source-name">
              <Link
                to="/catalog/data-sources/$source"
                params={{ source: source.id }}
                search={
                  stands.tone === "bad"
                    ? {
                        tab: "history",
                        ...(stands.kind === "failed" && { only: "failed" }),
                      }
                    : {}
                }
                className={`row-link font-semibold wrap-anywhere ${LINK_CARD_TARGET}`}
              >
                {name(source)}
              </Link>
              <span className="source-note">
                {count(tableCount(source), "table")}
              </span>
            </span>
            <span className="source-state">
              <span className="source-state-words">{stands.words}</span>
              <span className="source-note">
                {stands.note ??
                  (stands.at
                    ? ageWords((now - Date.parse(stands.at)) / 1000)
                    : null)}
              </span>
            </span>
            {one ? (
              <DayTrack source={source} marks={marks} day={first} now={now} />
            ) : (
              <DaysTrack source={source} days={days} />
            )}
            <span className="source-rows">
              {source.activity?.rows_loaded.toLocaleString("en-GB")}
              <span className="source-rows-label">
                {source.activity && " rows"}
              </span>
            </span>
          </LinkCard>
        ))}
      </ul>
      <div className="source-foot text-meta">
        <span className="flex flex-wrap gap-x-4 gap-y-1">
          {(Object.keys(MARKS) as Mark[])
            .filter((mark) => drawn.has(mark))
            .map((mark) => (
              <span key={mark} className="inline-flex items-center gap-1.5">
                <i className={`source-key source-mark-${mark}`} />
                {MARKS[mark]}
              </span>
            ))}
        </span>
        <span title={zone}>{zoneName(zone, Date.parse(first.start))}</span>
        {period?.counts_since && (
          <p className="basis-full">
            This period has more runs than one read counts. The counts cover
            what ran after {momentWords(period.counts_since, zone)}.
          </p>
        )}
        {activity.some(({ runs_truncated }) => runs_truncated) && (
          <p className="basis-full">
            Some sources ran more often than the timeline holds
            {period?.counts_since ? "." : "; the rows cover every run."}
          </p>
        )}
      </div>
    </section>
  );
}

type RunGroup = {
  id: string;
  trigger: string;
  started_at: string;
  took: number;
  stages: Set<string>;
  status: string;
  broke: PeriodRun["broke_at"];
  partial: boolean;
  outcomes: { source: Source; status: string; loaded: boolean }[];
};

/** One row per run, however many sources it loaded, newest first. */
function groupRuns(sources: readonly Source[], day: Day): RunGroup[] {
  const groups = new Map<string, RunGroup>();
  for (const source of sources)
    for (const run of source.activity?.runs ?? []) {
      const at = Date.parse(run.started_at);
      if (at < Date.parse(day.start) || at >= Date.parse(day.end)) continue;
      const group = groups.get(run.run_id) ?? {
        id: run.run_id,
        trigger: run.trigger,
        started_at: run.started_at,
        took: 0,
        stages: new Set<string>(),
        status: run.run_status,
        broke: null,
        partial: false,
        outcomes: [],
      };
      group.took = Math.max(group.took, runEnd(run) - at);
      if (run.loaded) group.stages.add("load");
      if (run.partial) group.partial = true;
      for (const { stage } of run.stages) group.stages.add(stage);
      group.broke ??= brokeAt(run);
      group.outcomes.push({ source, status: run.status, loaded: run.loaded });
      groups.set(run.run_id, group);
    }
  return [...groups.values()].sort(
    (left, right) => Date.parse(right.started_at) - Date.parse(left.started_at),
  );
}

const RUN_LIST_LIMIT = 100;

function RunRow({ run, zone }: { run: RunGroup; zone: string }) {
  const failing = run.outcomes.filter(({ status }) => status === "failed");
  const status =
    failing.length || run.broke || run.status === "failed"
      ? "failed"
      : run.status === "running"
        ? "running"
        : run.outcomes.every((outcome) => outcome.status === "skipped")
          ? "skipped"
          : "passed";
  // A run that failed before its first load failed in no source.
  const failedIn = failing.filter(({ loaded }) => loaded);
  const target = failing[0]?.source ?? run.outcomes[0]?.source;
  if (!target) return null;
  const where = failedIn.length
    ? `in ${failedIn.map(({ source }) => name(source)).join(", ")}`
    : run.broke && BROKE[run.broke];
  return (
    <LinkCard as="li" className="run-row" data-run={run.id}>
      <Link
        className={`row-link tabular-nums ${LINK_CARD_TARGET}`}
        {...detailLink(target, failing.length > 0)}
      >
        <time dateTime={run.started_at} title={utcClock(run.started_at)}>
          {clockIn(run.started_at, zone)}
        </time>
      </Link>
      <span className="run-outcome">
        <StatusPill status={status} />
        {where && <span className="text-ink-secondary">{where}</span>}
      </span>
      <span>
        {stageWords(run.stages)}
        {run.partial && " (some models)"}
      </span>
      <span>{triggerWords(run.trigger)}</span>
      <span className="source-rows">
        {run.took > 0 ? lengthWords(run.took) : "Under 1 s"}
      </span>
    </LinkCard>
  );
}

/** The day's runs, one row each; a period of several days has no list. */
export function RunList({ data }: { data: Sources }) {
  const day = data.period?.days[0];
  if (!day || data.period?.days.length !== 1) return null;
  const zone = readerZone();
  const runs = groupRuns(data.sources, day);
  if (!runs.length) return null;
  return (
    <section aria-labelledby="day-runs" className="mt-2 min-w-0">
      <h2 id="day-runs" className="section-title mb-2">
        Runs <span className="tab-count">{runs.length}</span>
      </h2>
      <div className="source-panel">
        <div className="run-row source-head text-meta" aria-hidden="true">
          <span>Started</span>
          <span>Outcome</span>
          <span>Ran</span>
          <span>Started by</span>
          <span className="source-rows">Took</span>
        </div>
        <ul>
          {runs.slice(0, RUN_LIST_LIMIT).map((run) => (
            <RunRow key={run.id} run={run} zone={zone} />
          ))}
        </ul>
      </div>
      {runs.length > RUN_LIST_LIMIT && (
        <p className="mt-2 text-meta text-ink-muted">
          The latest {String(RUN_LIST_LIMIT)} of {String(runs.length)} runs.
        </p>
      )}
    </section>
  );
}
