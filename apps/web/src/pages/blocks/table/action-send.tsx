import { queryOptions, useQuery } from "@tanstack/react-query";
import { Check, Clock } from "lucide-react";
import { api, read } from "../../../api/client";
import type { operations } from "../../../api/schema";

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
export type ResultState = "waiting" | "done" | "failed" | "unknown";

const MARKS = {
  waiting: ["bg-sunken text-ink-secondary", <Clock key="m" size={18} />],
  done: ["bg-accent-soft text-accent", <Check key="m" size={18} />],
  failed: ["bg-worse-soft text-worse", "!"],
  unknown: ["bg-warning-soft text-warning", "?"],
} as const;

/** What a press came to, and what it sent. */
export function ActionResult({
  state,
  title,
  said,
  rows = [],
}: {
  state: ResultState;
  title: string;
  said: readonly string[];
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

/** Where a send stands. One that could not be read may have gone through. */
export function sendState(status: Send["status"] | undefined, unread: boolean) {
  if (status === "done" || status === "failed") return status;
  return status === "unknown" || unread ? "unknown" : "waiting";
}

const LOOK_FIRST = "Look at it before you do it again.";

export function ActionSendStatus({
  sendId,
  confirms = false,
  rows,
}: {
  sendId: string;
  /** The service itself answered, so a done send was confirmed by it. */
  confirms?: boolean;
  rows?: readonly ResultRow[];
}) {
  const send = useQuery(actionSendQuery(sendId));
  const state = sendState(send.data?.status, send.error !== null);
  const advice = send.data?.advice;
  // A handler's own sentence for the person comes before the api's advice.
  const message = send.data?.run?.message;
  const said = [message, advice].filter(
    (each): each is string => typeof each === "string" && each !== "",
  );
  const title = {
    waiting: "Not done yet",
    done: "Done",
    failed: "It did not go through",
    unknown: "We cannot tell if it went through",
  }[state];
  return (
    <ActionResult
      state={state}
      title={title}
      rows={rows}
      said={
        state === "waiting"
          ? [
              send.data?.status === "sending"
                ? "It is being sent."
                : "It is waiting to be sent.",
              "Closing this does not stop it.",
            ]
          : state === "unknown"
            ? send.error
              ? [send.error.message, LOOK_FIRST]
              : said.length > 0
                ? said
                : [LOOK_FIRST]
            : state === "done" && said.length === 0 && confirms
              ? ["The service has confirmed it."]
              : said
      }
    />
  );
}
