import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Clock } from "lucide-react";
import { useEffect } from "react";
import { api, ApiError, read } from "../../../api/client";
import { queryRetryDelay } from "../../../api/query-retry";
import type { operations } from "../../../api/schema";
import { sentence } from "../../../shell/text";

type Send =
  operations["get_action_send"]["responses"][200]["content"]["application/json"];
/**
 * A refusal that asking again does not change. A lost connection, a 429 or a
 * server's error may pass, so the send is still asked after.
 */
export const gaveUp = (error: unknown) =>
  error instanceof ApiError &&
  error.status >= 400 &&
  error.status < 500 &&
  error.status !== 429;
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
export const actionSendQuery = (id: string) =>
  queryOptions({
    queryKey: ["pages", "action_sends", id],
    queryFn: () =>
      read(api.GET("/api/v1/actions/sends/{id}", { params: { path: { id } } })),
    retry: false,
    refetchInterval: (query) =>
      !gaveUp(query.state.error) &&
      (query.state.data === undefined ||
        ["pending", "sending"].includes(query.state.data.status))
        ? askAgainIn(query, query.state)
        : false,
  });
/** A term and what it holds, such as Sent and when. */
export type ResultRow = readonly [string, string];
/** `failed`: nothing was done. `part`: some of it was. */
export type ResultState = "waiting" | "done" | "failed" | "part" | "unknown";

const MARKS = {
  waiting: ["bg-sunken text-ink-secondary", <Clock key="m" size={18} />],
  done: ["bg-accent-soft text-accent", <Check key="m" size={18} />],
  failed: ["bg-worse-soft text-worse", "!"],
  part: ["bg-warning-soft text-warning", "!"],
  unknown: ["bg-warning-soft text-warning", "?"],
} as const;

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

/** What a press came to, and what it sent. */
export function ActionResult({
  state,
  title,
  said,
  steps = [],
  rows = [],
}: {
  state: ResultState;
  title: string;
  said: readonly string[];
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
          <p key={each} className="break-words text-ink-secondary">
            {each}
          </p>
        ))}
      </div>
      {steps.length > 0 && (
        <ol aria-label="Steps" className="border-t border-border">
          {steps.map((step, at) => {
            const [kind, line] = STEPS[step.state];
            const [colours, icon] = MARKS[kind];
            return (
              <li key={at} className="flex gap-3 border-b border-border py-3">
                <span
                  aria-hidden="true"
                  className={`grid size-6 shrink-0 place-items-center rounded-full text-meta font-semibold ${colours}`}
                >
                  {icon}
                </span>
                <span className="min-w-0 break-words">
                  <span className="block font-semibold">{step.operation}</span>
                  <span className="block text-meta text-ink-secondary">
                    {step.state === "done" && (
                      <span className="sr-only">Done in </span>
                    )}
                    {line(step.service)}
                  </span>
                </span>
              </li>
            );
          })}
        </ol>
      )}
      {rows.length > 0 && (
        <dl className="border-t border-border">
          {rows.map(([term, value]) => (
            <div
              key={term}
              className="flex justify-between gap-4 border-b border-border py-2"
            >
              <dt className="text-ink-secondary">{term}</dt>
              <dd className="min-w-0 text-right break-words whitespace-pre-wrap tabular-nums">
                {value}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

/** What the words of a result are made from: a send's status, or its line in a list. */
type Told = Pick<Send, "status" | "effect" | "advice" | "local"> & {
  message?: string | null | undefined;
  /** The action's own `done` line, the heading where all of it was done. */
  done?: string | undefined;
};
const told = (send: Send): Told => ({ ...send, message: send.run?.message });

const ended = <T extends Pick<Send, "status">>(send: T | undefined) =>
  send !== undefined && !["pending", "sending"].includes(send.status)
    ? send
    : undefined;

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

const LOOK_FIRST = "Look at it before you do it again.";
/** For an app under development, which the server itself cannot reach. */
const HERE = "Delivered on this computer, not by the server.";

/**
 * Under the heading: the handler's own message, else the api's advice. Where a
 * part was done, or nobody can tell what was, the advice says where to look: it
 * always stands, the message below it.
 */
function saidOf(
  { advice, message, local }: Told,
  state: ResultState,
): string[] {
  const said =
    state === "unknown" || state === "part"
      ? [advice || LOOK_FIRST, message]
      : [message || advice];
  if (local) said.push(HERE);
  return [
    ...new Set(
      said.filter(
        (each): each is string => typeof each === "string" && each !== "",
      ),
    ),
  ];
}

/** The heading of a send and the lines under it, for the panel and the page Sent. */
export function resultWords(send: Told) {
  const state = sendState(send, false);
  return {
    state,
    title:
      state === "done" && send.effect === "all"
        ? (send.done ?? TITLES.done)
        : TITLES[state],
    // A send that waits says it in the heading alone.
    said: state === "waiting" ? [] : saidOf(send, state),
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

/** A lookup changes nothing, so only the calls that write are steps. */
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
    });
}

export function ActionSendStatus({
  sendId,
  confirms = false,
  done,
  line,
  rows,
}: {
  sendId: string;
  /** The service itself answered, so a done send was confirmed by it. */
  confirms?: boolean;
  /** The action's own `done` line, the heading where all of it was done. */
  done?: string | undefined;
  /** What its line in a list says, which holds until the status answers. */
  line?: Told;
  rows?: readonly ResultRow[];
}) {
  const send = useQuery(actionSendQuery(sendId));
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
  const words = shown && resultWords({ ...shown, done });
  const client = useQueryClient();
  const finished = over !== undefined;
  // What an app says live may have changed with the send (D17).
  useEffect(() => {
    if (finished) void client.invalidateQueries({ queryKey: ["live"] });
  }, [finished, client]);
  const said =
    state === "waiting"
      ? ["You can close this, it carries on."]
      : words === undefined || state !== words.state
        ? [...(send.error ? [send.error.message] : []), LOOK_FIRST]
        : state === "done" &&
            words.said.every((each) => each === HERE) &&
            confirms
          ? ["The service has confirmed it.", ...words.said]
          : words.said;
  const unread =
    line !== undefined && over === undefined && send.error
      ? [`We could not check it again just now. ${send.error.message}`]
      : [];
  return (
    <ActionResult
      state={state}
      title={words?.state === state ? words.title : TITLES[state]}
      steps={over ? stepsOf(over) : []}
      rows={rows}
      said={[...said, ...unread]}
    />
  );
}
