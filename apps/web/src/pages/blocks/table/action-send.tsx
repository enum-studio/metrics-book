import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Clock } from "lucide-react";
import { useEffect } from "react";
import { api, read } from "../../../api/client";
import type { operations } from "../../../api/schema";
import { sentence } from "../../../shell/text";

type Send =
  operations["get_action_send"]["responses"][200]["content"]["application/json"];
export const actionSendQuery = (id: string) =>
  queryOptions({
    queryKey: ["pages", "action_sends", id],
    queryFn: () =>
      read(api.GET("/api/v1/actions/sends/{id}", { params: { path: { id } } })),
    retry: false,
    refetchInterval: (query) =>
      query.state.error === null &&
      (query.state.data === undefined ||
        ["pending", "sending"].includes(query.state.data.status))
        ? 1000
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
type Told = Pick<Send, "status" | "effect" | "advice"> & {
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
 * Where a send stands, by the api's own word on what it did; its calls are never
 * read for this. One that could not be read may have gone through. A done send
 * with no `effect` is one whose record of calls is gone.
 */
export function sendState(
  send: Pick<Send, "status" | "effect"> | undefined,
  unread: boolean,
): ResultState {
  const over = ended(send);
  if (over === undefined) return unread ? "unknown" : "waiting";
  const effect = over.effect ?? (over.status === "done" ? "all" : "unknown");
  return (
    { none: "failed", part: "part", all: "done", unknown: "unknown" } as const
  )[effect];
}

const TITLES: Record<ResultState, string> = {
  waiting: "Not done yet",
  done: "Done",
  failed: "Nothing was done",
  part: "Only part of it was done",
  unknown: "We cannot tell if it went through",
};

const LOOK_FIRST = "Look at it before you do it again.";

/**
 * Under the heading: the handler's own message, else the api's advice. Where
 * nobody can tell what was done, the advice always stands, the message below it.
 */
function saidOf({ advice, message }: Told, state: ResultState): string[] {
  const said =
    state === "unknown" ? [advice || LOOK_FIRST, message] : [message || advice];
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
    said:
      state === "waiting"
        ? [
            send.status === "sending"
              ? "It is being sent."
              : "It is waiting to be sent.",
          ]
        : saidOf(send, state),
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
    .filter((call) => call.write !== false)
    .map(({ operation, status, refused, unclear }) => {
      const [connection = "", name = ""] = operation.split(".");
      const answered = status !== null && status >= 200 && status < 300;
      const state: ResultStep["state"] = answered
        ? refused
          ? "refused"
          : unclear
            ? "unknown"
            : "done"
        : status !== null && status >= 400 && status < 500 && status !== 408
          ? "refused"
          : // With no answer, only an effect of none says that it never left.
            status === null && send.effect === "none"
            ? "not_sent"
            : "unknown";
      return {
        operation: sentence(name),
        service: sentence(connection),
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
  const state = sendState(shown, send.error !== null && line === undefined);
  const words = shown && resultWords({ ...shown, done });
  const client = useQueryClient();
  const finished = over !== undefined;
  // What an app says live may have changed with the send (D17).
  useEffect(() => {
    if (finished) void client.invalidateQueries({ queryKey: ["live"] });
  }, [finished, client]);
  const said =
    state === "waiting"
      ? [
          ...(words?.said ?? ["It is waiting to be sent."]),
          "You can close this, it carries on.",
        ]
      : words === undefined || state !== words.state
        ? [...(send.error ? [send.error.message] : []), LOOK_FIRST]
        : state === "done" && words.said.length === 0 && confirms
          ? ["The service has confirmed it."]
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
