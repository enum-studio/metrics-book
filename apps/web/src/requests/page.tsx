import { isDecimal } from "@metrics-book/charts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { ArrowRight, Check, Minus } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { ApiError } from "../api/client";
import { exact, Said, shown } from "../pages/blocks/records/leaving-row";
import { ALSO_SENT, inWords } from "../pages/blocks/records/leaving-words";
import { calledBy, RowName } from "../pages/blocks/records/row-name";
import { saidValue } from "../pages/blocks/records/said-rows";
import type { ResultRow } from "../pages/blocks/table/action-answer";
import { ResultRows } from "../pages/blocks/table/action-send";
import { spelled } from "../reports/unseen";
import { calendarDate, momentWords } from "../shell/dates";
import { ErrorState, Loading, RefusalState } from "../shell/states";
import { readable, sentence } from "../shell/text";
import { AnswerLink } from "../shell/ui";
import { answerRequest, type AssistantRequest, requestQuery } from "./data";
import { changedWords, nameOf, untilWords, vouched } from "./words";

type Shown = NonNullable<AssistantRequest["shown"]>;
type Field = Shown["fields"][number];
type Thing = NonNullable<Shown["thing"]>;
type Target = Shown["periods"][number];
type Stored = NonNullable<Shown["record"]>;

const HEADING = "text-meta font-semibold text-ink-secondary";

/** A value as it goes: every digit of a number, and a text's hidden marks written out. */
function said(
  { type, name, options, unit }: Omit<Field, "value" | "from">,
  value: unknown,
) {
  const digits = typeof value === "number" ? String(value) : value;
  if (type === "number" && typeof digits === "string" && isDecimal(digits))
    return `${exact(digits)}${unit === null ? "" : ` ${spelled(unit)}`}`;
  return saidValue(
    value,
    { name, type: type as "text", ...(options && { options }) },
    unit,
  );
}
const nothing = (value: unknown) =>
  value === null || value === undefined || value === "";

/** From what it is to what it becomes. */
function Becomes({ from, to }: { from?: ReactNode; to: ReactNode }) {
  return (
    <>
      {from !== undefined && (
        <>
          <span className="text-ink-secondary">{from}</span>
          <ArrowRight
            size={14}
            strokeWidth={1.5}
            role="img"
            aria-label="becomes"
            className="mx-2 inline align-[-0.125em] text-ink-secondary"
          />
        </>
      )}
      <strong className="font-semibold">{to}</strong>
    </>
  );
}

/** Both ends of a period, or the one day it is, and the length it is set for. */
function periodWords(from: string, to: string | null, grain: string | null) {
  const first = calendarDate(from);
  const last = to === null ? first : calendarDate(to);
  return `${first === last ? first : `${first} to ${last}`}${grain === null || grain === "day" ? "" : ` (${spelled(grain)})`}`;
}
const metricWords = (metric: string) => spelled(readable(metric));

/** Where a record on a metric is: the metric, the period and what narrows it. */
const placeRows = ({
  metric,
  from,
  to,
  grain,
  narrow,
}: Pick<
  Stored,
  "metric" | "from" | "to" | "grain" | "narrow"
>): ResultRow[] => [
  ...(metric === null
    ? []
    : [["Metric", metricWords(metric), metric] as const]),
  ...(from === null ? [] : [["Period", periodWords(from, to, grain)] as const]),
  ...narrow.map(
    ({ dimension, label, value }) =>
      [
        spelled(label),
        <Said key={dimension} text={spelled(value)} />,
        dimension,
      ] as const,
  ),
];

/** Each target that is set or taken away: its metric, its whole period, what narrows it. */
function Targets({ targets }: { targets: readonly Target[] }) {
  return (
    targets.length > 0 && (
      <dl className="border-t border-border">
        {targets.map(
          (
            { metric, from, to, grain, narrow, old, new: next, backfill },
            at,
          ) => (
            <div
              key={String(at)}
              data-request-target
              className="flex justify-between gap-4 border-b border-border py-2"
            >
              <dt className="min-w-0 break-words" title={metric}>
                {metricWords(metric)}
                <span className="block text-meta text-ink-secondary">
                  {periodWords(from, to, grain)}
                </span>
                {narrow.map(({ dimension, label, value }) => (
                  <span
                    key={dimension}
                    title={dimension}
                    className="block text-meta text-ink-secondary"
                  >
                    {spelled(label)}: <bdi>{spelled(value)}</bdi>
                  </span>
                ))}
              </dt>
              <dd className="max-w-1/2 shrink-0 text-right break-words tabular-nums">
                <Becomes
                  from={old === null ? undefined : exact(old)}
                  to={next === null ? "Hidden" : exact(next)}
                />
                {backfill && (
                  <span className="block text-meta font-medium text-warning">
                    Fills a closed period.
                  </span>
                )}
              </dd>
            </div>
          ),
        )}
      </dl>
    )
  );
}

/** The value of a single target, where its own line says all of it: what comes and what was. */
const saidByTarget = (
  { name, value, from }: Field,
  periods: readonly Target[],
) =>
  name === "value" &&
  (from === undefined || from === periods[0]?.old) &&
  periods.length === 1 &&
  periods[0]?.change === "set" &&
  periods[0].new === value;

/** What an approval changes, each value from what it is now to what it becomes. */
function becoming(
  { fields, periods, metric, goes_to }: Shown,
  open: AssistantRequest["open"],
): readonly ResultRow[] {
  // The link beside the thing names its app already.
  const services = goes_to.filter(
    (name) => open?.label.endsWith(name) !== true,
  );
  return [
    // A record that holds no target says where it is put. A target is a line of its own.
    ...(periods.length === 0
      ? placeRows({ metric, from: null, to: null, grain: null, narrow: [] })
      : periods.filter(({ change }) => change === "attach").flatMap(placeRows)),
    ...fields
      .filter((field) => !saidByTarget(field, periods))
      .map(
        (field) =>
          [
            sentence(field.name),
            <Becomes
              key={field.name}
              from={
                field.from === undefined
                  ? undefined
                  : nothing(field.from)
                    ? "empty"
                    : said(field, field.from)
              }
              to={nothing(field.value) ? "empty" : said(field, field.value)}
            />,
            field.name,
          ] as const,
      ),
    ...(services.length === 0
      ? []
      : [["Goes to", new Intl.ListFormat("en-GB").format(services)] as const]),
  ];
}

/** The columns of the thing. One that changed has what it was under it. */
const columnRows = (
  columns: Thing["columns"],
  asker: string,
): readonly ResultRow[] =>
  columns.map((column) => [
    column.label ?? inWords(column.name),
    column.was === undefined ? (
      // Several lines, such as the products of an order, stand right as one does.
      <span key={column.name} className="[&_bdi]:text-right">
        {shown(column)}
      </span>
    ) : (
      <>
        <strong className="block font-semibold">{shown(column)}</strong>
        <span className="block text-meta font-medium text-warning">
          {shown({ ...column, value: column.was })} when {asker} asked
        </span>
      </>
    ),
    column.name,
  ]);

function Part({
  heading,
  aside,
  children,
}: {
  heading: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4">
        <h2 className={HEADING}>{heading}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

const Card = ({
  children,
  footer,
}: {
  children: ReactNode;
  footer?: ReactNode;
}) => (
  <div
    data-request
    className="mt-5 max-w-[38rem] overflow-hidden rounded-card border border-border bg-surface"
  >
    <div className="flex flex-col gap-5 p-4">{children}</div>
    {footer !== undefined && (
      <div className="flex gap-2 border-t border-border px-4 py-3">
        {footer}
      </div>
    )}
  </div>
);

function Open({
  open,
  className,
}: {
  open: AssistantRequest["open"];
  className: string;
}) {
  return (
    open !== null && (
      <AnswerLink href={open.link} className={className}>
        {open.label}
      </AnswerLink>
    )
  );
}

/**
 * What was typed by the assistant: plain text of its own, under who wrote it. A text it
 * takes the place of stands under it, and not as the assistant's.
 */
function Written({
  texts,
  asker,
  word,
}: {
  texts: Shown["texts"];
  asker: string;
  word: string | undefined;
}) {
  const on = word === undefined ? "" : ` on the ${word}`;
  return texts.map(({ name, text, from }) => (
    <div key={name} className="flex flex-col gap-2">
      <section
        data-request-written={name}
        className="flex flex-col gap-1 rounded-control bg-sunken px-3 py-2.5"
      >
        <h2 className={HEADING}>
          {spelled(sentence(name))}
          {on},{" "}
          {text !== ""
            ? "written"
            : from === undefined
              ? "left empty"
              : "emptied"}{" "}
          by <bdi>{asker}</bdi>
        </h2>
        {text === "" ? (
          <p className="text-ink-secondary">Empty</p>
        ) : (
          <LongText text={spelled(text, true)} />
        )}
      </section>
      {from !== undefined && (
        <section
          data-request-before={name}
          className="flex flex-col gap-1 px-3 py-1"
        >
          <h2 className={HEADING}>
            {spelled(sentence(name))}
            {on} now
          </h2>
          <LongText text={spelled(from, true)} />
        </section>
      )}
    </div>
  ));
}

/** A text this short stands on a line, as any other value does. */
const ON_A_LINE = 60;
/** Where a record is: what it is on, the metric and the period, and what narrows it. */
const recordPlace = (record: Stored): ResultRow[] => [
  ...(record.key === null
    ? []
    : [
        [
          "On",
          <RowName
            key="key"
            name={record.name ?? undefined}
            entityKey={record.key}
          />,
        ] as const,
      ]),
  ...placeRows(record),
];

/** What the row is called, where that says more than the key in the heading. */
function nameRows(thing: Thing | null, key: string | null): ResultRow[] {
  const name = thing?.name ?? undefined;
  return key !== null &&
    name !== undefined &&
    (calledBy(name, key) !== undefined ||
      name.hidden ||
      name.not_in_data === true)
    ? [["Name", <RowName key="name" name={name} entityKey={key} />]]
    : [];
}

/** The record that is changed or hidden, as it is now: where it is and what it holds. */
function TheRecord({ record }: { record: Stored }) {
  const { word, fields } = record;
  const long = ({ type, value }: Stored["fields"][number]) =>
    type === "text" &&
    typeof value === "string" &&
    (value.length > ON_A_LINE || value.includes("\n"));
  const texts = fields.filter(long);
  return (
    <Part heading={`The ${word}`}>
      <ResultRows
        rows={[
          ...recordPlace(record),
          ...fields
            .filter((field) => !long(field))
            .map(
              (field) =>
                [
                  spelled(sentence(field.name)),
                  <Said key={field.name} text={said(field, field.value)} />,
                  field.name,
                ] as const,
            ),
        ]}
      />
      {texts.map(({ name: field, value }) => (
        <div
          key={field}
          data-request-held={field}
          className="flex flex-col gap-1"
        >
          <h3 className="text-ink-secondary">{spelled(sentence(field))}</h3>
          <LongText
            text={spelled(typeof value === "string" ? value : "", true)}
          />
        </div>
      ))}
    </Part>
  );
}

/** Longer than this, or on more lines, it is folded, and says so. */
const FOLD = { characters: 600, lines: 8 };
function LongText({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const long =
    text.length > FOLD.characters || text.split("\n").length > FOLD.lines;
  return (
    <>
      <p
        className={`break-words whitespace-pre-wrap text-ink ${long && !open ? "line-clamp-6" : ""}`}
      >
        <Said text={text} />
      </p>
      {long && (
        <button
          type="button"
          className="link self-start text-meta"
          aria-expanded={open}
          onClick={() => {
            setOpen(!open);
          }}
        >
          {open ? "Show less" : "Show all of it"}
        </button>
      )}
    </>
  );
}

const DELETES = {
  delete: "This deletes it.",
  hide: "This hides the record.",
} as const;

/** As long as an action's own dialogs hold their button for what is new. */
const READY_AFTER_MS = 500;

function Waits({
  request,
  asker,
  moved,
  pending,
  onAnswer,
}: {
  request: AssistantRequest;
  asker: string;
  /** The digest it had after an answer that did nothing, since it had changed. */
  moved: string | undefined;
  pending: boolean;
  onAnswer: (answer: { approve: string } | "decline") => void;
}) {
  const { shown: now, blocked, open, key } = request;
  const thing = now?.thing ?? null;
  const digest = now?.digest;
  const [opened] = useState(digest);
  const [read, setRead] = useState(digest);
  // New values never come under a press that was meant for the ones before.
  const unread = read !== digest;
  useEffect(() => {
    if (!unread) return;
    const timer = setTimeout(() => {
      setRead(digest);
    }, READY_AFTER_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [digest, unread]);
  const swapped = digest !== (moved ?? opened);
  const callout =
    blocked !== undefined
      ? `This cannot be approved now. ${blocked.message}`
      : now === undefined
        ? undefined
        : swapped
          ? `This changed while you had it open. ${changedWords(now, asker) ?? "Check it before you answer."}`
          : (changedWords(now, asker) ??
            (moved !== undefined
              ? "Something changed before your answer. Check it and answer again."
              : undefined));
  const leaving = thing?.columns.filter(({ leaves }) => leaves) ?? [];
  const about = thing?.columns.filter(({ leaves }) => !leaves) ?? [];
  const named = nameRows(thing, key);
  return (
    <Card
      footer={
        <>
          {now !== undefined && (
            <button
              // Another button for other values: a press begun on the ones
              // before ends on nothing.
              key={now.digest}
              type="button"
              className={`mb-button ${now.deletes === "delete" ? "destructive" : "primary"} max-sm:flex-1`}
              disabled={pending || unread}
              // The second click of a double click approves nothing.
              onClick={(event) => {
                if (event.detail > 1) return;
                onAnswer({ approve: now.digest });
              }}
            >
              Approve
            </button>
          )}
          <button
            type="button"
            className="mb-button max-sm:flex-1"
            disabled={pending}
            onClick={() => {
              onAnswer("decline");
            }}
          >
            Decline
          </button>
        </>
      }
    >
      {callout !== undefined && (
        <p role="alert" data-request-changed className="font-semibold">
          {callout}
        </p>
      )}
      {now !== undefined && (
        <Part heading="If you approve">
          {now.deletes !== null && (
            <p className="font-semibold">{DELETES[now.deletes]}</p>
          )}
          <ResultRows rows={becoming(now, open)} />
          <Targets
            targets={now.periods.filter(({ change }) => change !== "attach")}
          />
        </Part>
      )}
      {now !== undefined && (
        <Written
          texts={now.texts}
          asker={asker}
          word={now.record?.word ?? thing?.word}
        />
      )}
      {now?.record != null && <TheRecord record={now.record} />}
      {(named.length > 0 ||
        about.length > 0 ||
        (thing === null && open !== null)) && (
        <Part
          heading={thing === null ? "Where it is" : `The ${thing.word}`}
          aside={<Open open={open} className="link text-meta" />}
        >
          <ResultRows rows={[...named, ...columnRows(about, asker)]} />
        </Part>
      )}
      {leaving.length > 0 && (
        <Part heading={ALSO_SENT}>
          <ResultRows rows={columnRows(leaving, asker)} />
        </Part>
      )}
    </Card>
  );
}

const ended = (words: string) => words.replace(/[.\s]+$/u, "");

/** How an answered or ended one stands: the heading, one sentence, and whether it is well. */
function standing(
  { state, sent, expires_at, asked_by, answered_at }: AssistantRequest,
  asker: string,
): { title: string; says: string; done?: boolean } {
  const again = `${asker} can ask again.`;
  switch (state) {
    case "declined":
      return {
        title: "Declined",
        says: `Nothing was changed, and ${asker} can see that you declined.`,
      };
    case "expired":
      return {
        title: "Not answered in time",
        says: `You could answer until ${untilWords(expires_at)}. Nothing was changed. ${again}`,
      };
    case "gone":
      return {
        title: "No longer waiting",
        says: `${asked_by.kind === "cli" ? "The sign-in" : `The connection to ${asker}`} ended${answered_at === null ? "" : ` ${momentWords(answered_at)}`}, and what it asked for ended with it. Nothing was changed.`,
      };
    case "waiting":
    case "not_allowed":
      return {
        title: "No longer available to you",
        says: "You can no longer approve this. Nothing was changed.",
      };
    case "approved":
      break;
  }
  const where =
    sent === undefined || sent.goes_to.length === 0
      ? ""
      : ` to ${new Intl.ListFormat("en-GB").format(sent.goes_to)}`;
  switch (sent?.status) {
    case "done":
      return {
        title: "Done",
        says: `${ended(sent.done ?? "It went through")}, and ${asker} can see it.`,
        done: true,
      };
    case "failed":
      return {
        title: "Approved, but not done",
        says: sent.advice ?? "It did not go through. Sent says why.",
      };
    case "unknown":
      return {
        title: "Approved, but nobody can say whether it is done",
        says: sent.advice ?? `Check${where.replace(" to", "")} first.`,
      };
    case "waiting":
      return {
        title: "Approved",
        says: sent.advice ?? "It waits, and goes on by itself.",
      };
    case "pending":
    case "sending":
      return {
        title: "Approved",
        says: `It is on its way${where}. This page says when it is done.`,
      };
    case undefined:
      return { title: "Approved", says: "Sent says how it went." };
  }
}

function Over({
  request,
  before,
  asker,
}: {
  request: AssistantRequest;
  /** What the person saw as they answered. It is kept nowhere else by now. */
  before: Shown | undefined;
  asker: string;
}) {
  const { state, answered_at, open, key } = request;
  const { title, says, done = false } = standing(request, asker);
  const Mark = done ? Check : Minus;
  const verb =
    state === "approved"
      ? "Approved by"
      : state === "declined"
        ? "Declined by"
        : undefined;
  return (
    <Card
      footer={
        open === null ? undefined : <Open open={open} className="mb-button" />
      }
    >
      <div role="status" className="flex flex-col gap-3">
        <span
          aria-hidden="true"
          className={`grid size-9 place-items-center rounded-full ${done ? "bg-accent-soft text-accent" : "bg-sunken text-ink-secondary"}`}
        >
          <Mark size={18} strokeWidth={1.75} />
        </span>
        <h2 className="section-title">{title}</h2>
        <p className="text-ink-secondary">{says}</p>
      </div>
      {before?.record != null && (
        <Part heading={`The ${before.record.word}`}>
          <ResultRows rows={recordPlace(before.record)} />
        </Part>
      )}
      {before !== undefined && (
        <Targets
          targets={before.periods.filter(({ change }) => change !== "attach")}
        />
      )}
      {(verb !== undefined || before !== undefined) && (
        <ResultRows
          rows={[
            // A new record says itself where it was put.
            ...(before === undefined || before.record !== null
              ? []
              : before.periods
                  .filter(({ change }) => change === "attach")
                  .flatMap(placeRows)),
            ...nameRows(before?.thing ?? null, key),
            ...columnRows(
              (before?.thing?.columns ?? []).map((column) => ({
                ...column,
                was: undefined,
              })),
              asker,
            ),
            ...(verb !== undefined && answered_at !== null
              ? [[verb, `You, ${momentWords(answered_at)}`] as const]
              : []),
          ]}
        />
      )}
    </Card>
  );
}

const missing = (error: unknown): error is ApiError =>
  error instanceof ApiError && error.status === 404;

/**
 * What one assistant asks the person for. The heading and the buttons are the project's
 * and ours; what the assistant wrote stands apart, as plain text. An approval names
 * exactly what is on the page.
 */
export default function RequestPage() {
  const { id } = getRouteApi("/shell/notree/requests/$id").useParams();
  return <OneRequest key={id} id={id} />;
}

function OneRequest({ id }: { id: string }) {
  const client = useQueryClient();
  const query = useQuery(requestQuery(id));
  const [before, setBefore] = useState<Shown>();
  const answer = useMutation({
    mutationFn: (given: { approve: string } | "decline") =>
      answerRequest(id, given),
    onSuccess: ({ request }) => {
      client.setQueryData(requestQuery(id).queryKey, request);
    },
    // Also after a lost answer: the page then says how it stands.
    onSettled: () =>
      Promise.all(
        [["requests"], ["notifications"], ["sent"], ["own-work"]].map(
          (queryKey) => client.invalidateQueries({ queryKey }),
        ),
      ),
  });
  const request = query.data;
  if (query.error !== null && request === undefined)
    return missing(query.error) ? (
      <RefusalState error={query.error} />
    ) : (
      <ErrorState
        error={query.error}
        retry={() => {
          void query.refetch();
        }}
      />
    );
  if (request === undefined) return <Loading what="the request" />;
  const asker = nameOf(request.asked_by);
  const by = vouched(request.asked_by);
  const waits = request.state === "waiting";
  return (
    <>
      <h1 className="page-title [overflow-wrap:anywhere]">
        {request.label ?? "A request"}
        {request.key !== null && (
          <>
            {" "}
            <bdi>{spelled(request.key)}</bdi>
          </>
        )}
      </h1>
      <p className="page-note">
        <bdi>{asker}</bdi>
        {by !== null && ` (${by})`} asked {momentWords(request.asked_at)}.
        {waits && ` You can answer until ${untilWords(request.expires_at)}.`}
      </p>
      {answer.isError && (
        <ErrorState
          error={answer.error}
          retry={() => {
            answer.reset();
            void query.refetch();
          }}
        />
      )}
      {waits ? (
        <Waits
          request={request}
          asker={asker}
          moved={
            answer.data?.answered === false
              ? answer.data.request.shown?.digest
              : undefined
          }
          pending={answer.isPending}
          onAnswer={(given) => {
            setBefore(request.shown);
            answer.mutate(given);
          }}
        />
      ) : (
        <Over
          request={request}
          before={
            answer.data?.answered === true && request.state === "approved"
              ? before
              : undefined
          }
          asker={asker}
        />
      )}
    </>
  );
}
