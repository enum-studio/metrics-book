import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import {
  useChangedHands,
  usePersonOnScreen,
} from "../../../api/account-reference";
import { api, ApiError, read } from "../../../api/client";
import { queryRetryDelay } from "../../../api/query-retry";
import {
  ANSWERED_FOR_HEADER,
  ReadForAnother,
  readFor,
} from "../../../api/reader";
import type { operations } from "../../../api/schema";
import { sentence } from "../../../shell/text";
import {
  answerRows,
  AnswerTables,
  notShown,
  type ResultRow,
} from "./action-answer";
import {
  canContinue,
  type Chain,
  CONTINUED,
  keptWords,
  lastFinished,
  looksAgain,
  MARKS,
  NamedSteps,
  SaidLine,
  StepLine,
  type Steps,
  underWay,
  type Wait,
} from "./action-steps";

type Send =
  operations["get_action_send"]["responses"][200]["content"]["application/json"];
/**
 * A refusal that asking again does not change. A lost connection, a 429 or a
 * server's error may pass, so the send is still asked after.
 */
export const gaveUp = (error: unknown) =>
  error instanceof ReadForAnother ||
  (error instanceof ApiError &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 429);
/** The waits after one, two, three and more failures in a row. */
const AFTER_FAILURES = [1000, 2000, 5000, 15_000] as const;
/** By query, where its count of failures stood at its last answer. */
const failuresSince = new WeakMap<
  object,
  { answers: number; errors: number }
>();
/**
 * Each ask writes an audit row, so failures are asked after ever more slowly,
 * and one a second again after an answer.
 */
function askAgainIn(
  query: object,
  state: {
    dataUpdateCount: number;
    errorUpdateCount: number;
    error: Error | null;
  },
) {
  let since = failuresSince.get(query) ?? { answers: 0, errors: 0 };
  if (since.answers !== state.dataUpdateCount)
    since = {
      answers: state.dataUpdateCount,
      errors: state.errorUpdateCount,
    };
  failuresSince.set(query, since);
  const failed = state.errorUpdateCount - since.errors;
  const wait = AFTER_FAILURES[failed - 1] ?? (failed > 0 ? 15_000 : 1000);
  // Longer where a 429 names it.
  return Math.max(wait, queryRetryDelay(0, state.error));
}
/**
 * Often while it runs. While its handler waits nothing changes before the time it
 * looks again, so it is asked after seldom, and at once when that time comes.
 */
const WAITING_MS = 15_000;
const untilItWakes = (send: Send | undefined) =>
  send?.status === "waiting" && send.wakes_at !== undefined
    ? Math.min(Math.max(Date.parse(send.wakes_at) - Date.now(), 0), WAITING_MS)
    : 0;

/**
 * Who lost access while a send waited is told nothing of it by its own address any
 * more. Their list still says how it stands and ends, and names nothing they may
 * not see.
 */
async function lineInList(id: string, person: string | undefined) {
  const answer = await api.GET("/api/v1/action-sends", {
    params: { query: { limit: 100 } },
  });
  const { sends } = await read(Promise.resolve(answer));
  if (answer.response.headers.has(ANSWERED_FOR_HEADER))
    readFor(answer.response, person);
  const line = sends.find(({ send_id }) => send_id === id);
  return line satisfies Send | undefined;
}

/** One send, or an error where it was read for anyone but `person`. */
export async function sendFor(id: string, person: string | undefined) {
  const answer = await api.GET("/api/v1/actions/sends/{id}", {
    params: { path: { id } },
  });
  const send = await read(Promise.resolve(answer));
  // The api names whom every answer was read for. One that names nobody holds
  // no result, or it is not shown.
  if (
    answer.response.headers.has(ANSWERED_FOR_HEADER) ||
    send.result !== undefined
  )
    readFor(answer.response, person);
  return send;
}

/**
 * One send, for the person on the screen alone. What it gave back came from an
 * outside service and is masked by what they may see at each ask, so it is held
 * under their name, never kept across a reload, and gone when nothing shows it.
 */
export const actionSendQuery = (id: string, person?: string) =>
  queryOptions({
    queryKey: ["pages", "action_sends", id, person ?? null],
    queryFn: async ({ client, queryKey }): Promise<Send> => {
      try {
        return await sendFor(id, person);
      } catch (error) {
        const last = client.getQueryData<Send>(queryKey);
        if (!(error instanceof ApiError && error.status === 404 && last?.waits))
          throw error;
        // A list that could not be read is asked again, as its failure says.
        const line = await lineInList(id, person);
        if (line === undefined) throw error;
        return line;
      }
    },
    retry: false,
    gcTime: 0,
    meta: { keep: () => false },
    refetchInterval: (query) =>
      !gaveUp(query.state.error) &&
      (query.state.data === undefined || underWay(query.state.data))
        ? Math.max(
            askAgainIn(query, query.state),
            untilItWakes(query.state.data),
          )
        : false,
  });
export type { ResultRow } from "./action-answer";
/** `failed`: nothing was done. `part`: some of it was. */
export type ResultState = "waiting" | "done" | "failed" | "part" | "unknown";

/** A call that writes, as the person reads it. */
export type ResultStep = {
  operation: string;
  service: string;
  state: "done" | "refused" | "not_sent" | "unknown";
};

const STEPS = {
  done: ["done", (service: string) => service],
  refused: ["failed", (service: string) => `${service} refused it`],
  not_sent: ["waiting", (service: string) => `${service}: not sent`],
  unknown: [
    "unknown",
    (service: string) => `${service}: not known whether it went through`,
  ],
} as const;

/** Over the calls listed below the steps that the action names. */
const CALLS = "Calls to check";

/** Names and values, a line each. */
export function ResultRows({ rows }: { rows: readonly ResultRow[] }) {
  return (
    rows.length > 0 && (
      <dl className="border-t border-border">
        {rows.map(([term, value, name], at) => (
          <div
            // A result may have the name of a field that was typed.
            key={`${String(at)} ${term}`}
            className="flex justify-between gap-4 border-b border-border py-2"
          >
            <dt
              className="max-w-1/2 shrink-0 break-words text-ink-secondary"
              title={name}
            >
              {term}
            </dt>
            <dd className="min-w-0 text-right break-words whitespace-pre-wrap tabular-nums">
              {value}
            </dd>
          </div>
        ))}
      </dl>
    )
  );
}

/** What a press came to, and what it sent. */
export function ActionResult({
  state,
  title,
  said,
  next,
  named = [],
  waits = false,
  steps = [],
  rows = [],
}: {
  state: ResultState;
  title: string;
  said: readonly string[];
  /** Opens the send that goes on from this one. */
  next?: (() => void) | undefined;
  /** The steps that the action's file names, as far as the run came. */
  named?: Steps["steps"];
  /** Its handler ended a run and looks again later. */
  waits?: boolean;
  steps?: readonly ResultStep[];
  rows?: readonly ResultRow[];
}) {
  const [tone, mark] = MARKS[state];
  return (
    <div className="flex flex-col gap-5">
      <div role="status" className="flex flex-col items-start gap-2">
        <span
          aria-hidden="true"
          className={`mb-2 grid size-9 place-items-center rounded-full font-semibold ${tone}`}
        >
          {mark}
        </span>
        <h3 className="text-heading font-semibold text-ink">{title}</h3>
        {said.map((each) => (
          <SaidLine key={each} text={each} next={next} />
        ))}
      </div>
      <NamedSteps steps={named} waits={waits} />
      {steps.length > 0 && (
        <section className="flex flex-col gap-2">
          {named.length > 0 && (
            <h4 className="text-meta font-semibold text-ink-secondary">
              {CALLS}
            </h4>
          )}
          <ol
            aria-label={named.length > 0 ? CALLS : "Steps"}
            className="border-t border-border"
          >
            {steps.map((step, at) => {
              const [kind, line] = STEPS[step.state];
              return (
                <StepLine key={at} mark={kind} title={step.operation}>
                  {step.state === "done" && (
                    <span className="sr-only">Done in </span>
                  )}
                  {line(step.service)}
                </StepLine>
              );
            })}
          </ol>
        </section>
      )}
      <ResultRows rows={rows} />
    </div>
  );
}

/** What the words of a result are made from: a send's status, or its line in a list. */
type Told = Pick<Send, "effect" | "advice" | "local"> &
  Wait &
  Chain &
  Steps & {
    message?: string | null | undefined;
    /** The action's own `done` line, the heading where all of it was done. */
    done?: string | undefined;
  };
const told = (send: Send): Told => ({ ...send, message: send.run?.message });

const ended = <T extends Pick<Send, "status">>(send: T | undefined) =>
  send !== undefined && !underWay(send) ? send : undefined;

/**
 * Where a send stands, by the api's own word on what it did; its calls and its
 * status are never read for this. One that the api refuses to tell of, or says no
 * `effect` of, may have gone through.
 */
export function sendState(
  send: Pick<Send, "status" | "effect"> | undefined,
  unread: boolean,
): ResultState {
  const over = ended(send);
  if (over === undefined) return unread ? "unknown" : "waiting";
  const effect = over.effect ?? "unknown";
  return (
    { none: "failed", part: "part", all: "done", unknown: "unknown" } as const
  )[effect];
}

const TITLES: Record<ResultState, string> = {
  waiting: "Sending",
  done: "Done",
  failed: "Nothing was done",
  part: "Only part of it was done",
  unknown: "We cannot tell if it went through",
};

/** One whose handler has waited has long been sent: it is worked on, by itself. */
const RUNNING = "Running";

const LOOK_FIRST = "Look at it before you do it again.";
/** For an app under development, which the server itself cannot reach. */
const HERE = "Delivered on this computer, not by the server.";

/**
 * Under the heading: the handler's own message, else the api's advice. Where a
 * part was done, or nobody can tell what was, the advice says where to look: it
 * always stands, the message below it. One that can be continued says what is kept,
 * unless its steps are `drawn` below.
 */
function saidOf(send: Told, state: ResultState, drawn: boolean): string[] {
  const { advice, message, local, last_finished } = send;
  // What is missing is not for the person to do by hand where it can go on.
  const goesOn = canContinue(send) || send.continued_by !== undefined;
  const said = goesOn
    ? [
        message,
        ...(send.continued_by === undefined
          ? keptWords(send, drawn)
          : [CONTINUED]),
      ]
    : state === "unknown" || state === "part"
      ? [advice || LOOK_FIRST, message]
      : [message || advice];
  if (!goesOn) said.push(...lastFinished({ last_finished }));
  if (local) said.push(HERE);
  return [
    ...new Set(
      said.filter(
        (each): each is string => typeof each === "string" && each !== "",
      ),
    ),
  ];
}

/**
 * The heading of a send and the lines under it, for the page Sent and for the panel,
 * which has its steps `drawn` below them.
 */
export function resultWords(send: Told, drawn = false) {
  const state = sendState(send, false);
  return {
    state,
    title:
      state === "done" && send.effect === "all"
        ? (send.done ?? TITLES.done)
        : state === "waiting" && send.waits
          ? RUNNING
          : TITLES[state],
    // One under way says it in the heading, and when it looks again.
    said:
      state === "waiting"
        ? [looksAgain(send)].filter((each) => each !== undefined)
        : saidOf(send, state, drawn),
  };
}

/** The colour of a result where there is room for a dot alone. */
export const RESULT_DOTS: Record<ResultState, string> = {
  waiting: "bg-ink-muted",
  done: "bg-accent",
  failed: "bg-worse",
  part: "bg-warning",
  unknown: "bg-warning",
};

/**
 * A lookup changes nothing, so only the calls that write are steps. Where the action
 * names its own and all was done, those say it. Otherwise the writes that went
 * through are listed too: no named step says which of them did.
 */
function stepsOf(send: Send): ResultStep[] {
  return (send.run?.calls ?? [])
    .filter(
      // A refusal the handler named leaves nothing undone where all was done.
      (call) =>
        call.write !== false && !(send.effect === "all" && call.expected),
    )
    .map(({ operation, service, status, started, refused, unclear }) => {
      const [connection = "", name = ""] = operation.split(".");
      const answered = status !== null && status >= 200 && status < 300;
      // With no answer and no word on whether it left, only an effect of none
      // says that it never did.
      const unsent =
        started === false || (status === null && send.effect === "none");
      const state: ResultStep["state"] = unsent
        ? "not_sent"
        : answered
          ? refused
            ? "refused"
            : unclear
              ? "unknown"
              : "done"
          : status !== null && status >= 400 && status < 500 && status !== 408
            ? "refused"
            : "unknown";
      return {
        operation: sentence(name),
        service: service ?? sentence(connection),
        state,
      };
    })
    .filter(
      ({ state }) =>
        !(send.steps?.length && send.effect === "all" && state === "done"),
    );
}

export function ActionSendStatus({
  sendId,
  confirms = false,
  done,
  line,
  rows = [],
  typed = [],
  after,
  asked,
  openNext,
}: {
  sendId: string;
  /** The service itself answered, so a done send was confirmed by it. */
  confirms?: boolean;
  /** The action's own `done` line, the heading where all of it was done. */
  done?: string | undefined;
  /** What its line in a list says, which holds until the status answers. */
  line?: Told;
  /** What was typed and the like: after the answer's own rows, and before a lookup's. */
  rows?: readonly ResultRow[];
  /** What was typed for a create that is done: a group of its own, last. */
  typed?: readonly ResultRow[] | undefined;
  /** One more sentence once all of it was done. */
  after?: string | undefined;
  /** What was asked, for a lookup: its answer stands with no mark of a deed. */
  asked?: string | undefined;
  /** Shows the send that goes on from this one, by its id. */
  openNext?: ((sendId: string) => void) | undefined;
}) {
  const person = usePersonOnScreen();
  const changed = useChangedHands(person);
  // Nothing keeps it once closed, so each opening asks what may be seen now.
  const send = useQuery({
    ...actionSendQuery(sendId, person),
    ...(changed && { enabled: false }),
  });
  const over = ended(send.data);
  const answer = send.data && told(send.data);
  const shown = ended(answer) ?? ended(line) ?? answer ?? line;
  // A line's own words hold until the status answers. Without one, an error that
  // may pass keeps the last answer, and with no answer at all nobody can tell.
  const state = sendState(
    shown,
    shown === undefined
      ? send.error !== null
      : line === undefined && gaveUp(send.error),
  );
  const words = shown && resultWords({ ...shown, done }, true);
  // Refused since, or read for someone else: nothing of the last answer stands.
  const stands = words?.state === state && !gaveUp(send.error);
  const next = shown?.continued_by;
  const client = useQueryClient();
  const finished = over !== undefined;
  // What an app says live may have changed with the send (D17).
  useEffect(() => {
    if (finished) void client.invalidateQueries({ queryKey: ["live"] });
  }, [finished, client]);
  if (changed)
    return <p role="alert">Someone else is signed in now. Reload the page.</p>;
  const said =
    state === "waiting"
      ? [...(words?.said ?? []), "You can close this, it carries on."]
      : words === undefined || state !== words.state
        ? [...(send.error ? [send.error.message] : []), LOOK_FIRST]
        : state === "done" &&
            words.said.every((each) => each === HERE) &&
            confirms &&
            asked === undefined
          ? ["The service has confirmed it.", ...words.said]
          : words.said;
  const unread =
    line !== undefined && over === undefined && send.error
      ? [`We could not check it again just now. ${send.error.message}`]
      : [];
  const gave = state === "done" && !gaveUp(send.error) ? over : undefined;
  const not =
    gave?.answer === undefined || gave.answer === "shown"
      ? []
      : [notShown(gave.answer, gave.does)];
  const tables = gave && (
    <AnswerTables told={gave} again={() => sendFor(sendId, person)} />
  );
  // A lookup that failed did nothing anywhere, so there is nothing to look after.
  const unanswered =
    asked !== undefined && state !== "waiting" && state !== "done";
  const title =
    asked !== undefined && state === "waiting"
      ? "Asking"
      : unanswered
        ? "No answer came back"
        : words?.state === state
          ? words.title
          : TITLES[state];
  if (asked !== undefined && state === "done")
    return (
      <div className="flex min-w-0 flex-col gap-4">
        <div role="status" className="flex flex-col gap-1">
          <h3 className="text-heading font-semibold break-words text-ink">
            {done ?? "Answer"}
          </h3>
          {[asked, ...said, ...not].map((each) => (
            <p key={each} className="break-words text-ink-secondary">
              {each}
            </p>
          ))}
        </div>
        <ResultRows rows={[...rows, ...(gave ? answerRows(gave) : [])]} />
        {tables}
      </div>
    );
  return (
    <div className="flex min-w-0 flex-col gap-5">
      <ActionResult
        state={state}
        title={title}
        named={stands ? shown?.steps : []}
        waits={shown?.status === "waiting"}
        steps={over ? stepsOf(over) : []}
        rows={[...(gave ? answerRows(gave) : []), ...rows]}
        next={
          next === undefined || openNext === undefined
            ? undefined
            : () => {
                openNext(next);
              }
        }
        said={[
          ...(!unanswered
            ? said
            : state === "failed"
              ? words?.state === state
                ? words.said
                : []
              : [
                  ...(send.error ? [send.error.message] : []),
                  "Nothing was changed. You can ask again.",
                ]),
          ...(state === "done" && after !== undefined ? [after] : []),
          ...not,
          ...unread,
        ]}
      />
      {tables}
      {typed.length > 0 && (
        <section className="flex flex-col gap-2">
          <h4 className="text-meta font-semibold text-ink-secondary">
            What you sent
          </h4>
          <ResultRows rows={typed} />
        </section>
      )}
    </div>
  );
}
