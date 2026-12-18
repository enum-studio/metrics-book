import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Bell, CalendarClock, Play, RotateCcw, Send } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Modal } from "../../admin/modal";
import { api, ApiError, read } from "../../api/client";
import type { components } from "../../api/schema";
import { aheadWords, clockIn, lengthWords, readerZone } from "./period";
import { sourcesQuery } from "./queries";
import { whenWords } from "./source-state";
import { count } from "./status";

type Chain = components["schemas"]["ChainStatus"];
type Start = Chain["start"];

/** How often the page asks after a run that is going, and after none. */
const GOING_MS = 10_000;
const IDLE_MS = 60_000;

const isGoing = (state: string): state is keyof typeof GOING => state in GOING;
/** The run that holds back another, and how it stands. */
const goingOf = (chain: Chain | undefined) => {
  const request = chain?.request;
  return request && isGoing(request.state)
    ? { state: request.state, requested_at: request.requested_at }
    : null;
};

export const chainQuery = queryOptions({
  queryKey: ["ops", "chain"],
  queryFn: ({ signal }) => read(api.GET("/api/v1/ops/chain", { signal })),
  staleTime: 0,
  meta: { keep: () => false },
  refetchInterval: (query) => (goingOf(query.state.data) ? GOING_MS : IDLE_MS),
});

const startChain = ({ replaces, rollback_run }: Start) =>
  read(
    api.POST("/api/v1/ops/chain", {
      body:
        replaces === null && rollback_run === null
          ? {}
          : {
              confirm: {
                ...(replaces !== null && { replaces }),
                ...(rollback_run !== null && { rollback_run }),
              },
            },
    }),
  );

/** Starts every load, build and publish now. Only for a reader the api lets start one. */
export function RunNow({ now }: { now: number }) {
  const client = useQueryClient();
  const chain = useQuery(chainQuery);
  const [asking, setAsking] = useState(false);
  const going = goingOf(chain.data);
  const { state, id } = chain.data?.request ?? {};
  const seen = useRef<string>(undefined);
  useEffect(() => {
    if (state === undefined) return;
    const mark = `${String(id)} ${state}`;
    // A run that is going adds stages to the timeline between two answers.
    if (seen.current !== undefined && (seen.current !== mark || going))
      void client.invalidateQueries({ queryKey: sourcesQuery.queryKey });
    seen.current = mark;
  }, [chain.dataUpdatedAt, client, going, id, state]);
  if (!chain.data) return null;
  return (
    <div className="source-run-now">
      <p role="status" className="text-ink-secondary">
        {going && GOING[going.state](going.requested_at)}
      </p>
      <button
        type="button"
        className="mb-button"
        disabled={going !== null}
        onClick={() => {
          void chain.refetch();
          setAsking(true);
        }}
      >
        <Play size={16} aria-hidden="true" />
        Start a run now
      </button>
      {asking && (
        <Confirm
          start={chain.data.start}
          now={now}
          onClose={() => {
            setAsking(false);
          }}
        />
      )}
    </div>
  );
}

const GOING = {
  requested: (at: string) => `Run requested ${clockIn(at, readerZone())}`,
  running: () => "A run is in progress",
  stopped: () => "The run stopped before it finished",
};

function Confirm({
  start,
  now,
  onClose,
}: {
  start: Start;
  now: number;
  onClose: () => void;
}) {
  const client = useQueryClient();
  const run = useMutation({
    mutationFn: startChain,
    // Refused or lost, what the page shows of the last run may be old.
    onSettled: () =>
      client.invalidateQueries({ queryKey: chainQuery.queryKey }),
    onSuccess: onClose,
  });
  const refusal = run.isError ? refused(run.error) : null;
  return (
    <Modal
      title={refusal?.final ? refusal.title : "Start a run now"}
      submit={refusal?.final ? undefined : "Start the run"}
      pending={run.isPending}
      onSubmit={() => {
        run.mutate(start);
      }}
      onClose={onClose}
    >
      {refusal?.final ? (
        <p role="alert">{refusal.words}</p>
      ) : (
        <>
          <p>
            Loads every source, rebuilds the models and publishes the reports.
            {start.usual_seconds !== null &&
              ` Usually takes ${lengthWords(start.usual_seconds * 1000)}.`}
          </p>
          <Effects start={start} now={now} />
          {refusal && (
            <p role="alert" className="text-worse">
              {refusal.words}
            </p>
          )}
        </>
      )}
    </Modal>
  );
}

/** Only what the person has to weigh: a run that sets nothing off lists nothing. */
function Effects({ start, now }: { start: Start; now: number }) {
  const lines: [string, ReactNode, string | false][] = [
    [
      "replaces",
      <CalendarClock key="icon" size={16} aria-hidden="true" />,
      start.replaces !== null &&
        `Takes the place of the run planned for ${whenWords(start.replaces, now, readerZone())}`,
    ],
    [
      "rollback",
      <RotateCcw key="icon" size={16} aria-hidden="true" />,
      start.rollback_run !== null &&
        "Replaces the earlier build that a rollback brought back",
    ],
    [
      "alerts",
      <Bell key="icon" size={16} aria-hidden="true" />,
      start.alert_rules > 0 &&
        `Checks ${count(start.alert_rules, "alert rule")}, which may send messages`,
    ],
    [
      "syncs",
      <Send key="icon" size={16} aria-hidden="true" />,
      start.syncs > 0 &&
        `Starts ${count(start.syncs, "sync")} that ${start.syncs === 1 ? "sends" : "send"} rows to other systems`,
    ],
  ];
  const shown = lines.filter(([, , words]) => words !== false);
  if (!shown.length) return null;
  return (
    <ul className="source-run-effects" aria-label="What this run sets off">
      {shown.map(([key, icon, words]) => (
        <li key={key}>
          {icon}
          <span>{words}</span>
        </li>
      ))}
    </ul>
  );
}

type Refusal = {
  words: string;
  /** Whether pressing the button again could not help. */
  final: boolean;
  title: string;
};

/** The api's refusals in the screen's own words: its advice names settings and commands. */
function refused(error: Error): Refusal {
  const final = (title: string, words: string) => ({
    title,
    words,
    final: true,
  });
  const again = (words: string) => ({ title: "", words, final: false });
  if (!(error instanceof ApiError)) throw error;
  switch (error.kind) {
    case "ops_busy":
      return final(
        "A run is already in progress",
        "Nothing new was started. The timeline shows how far it is.",
      );
    case "rollback_pending":
      return final(
        "A rollback is in progress",
        "Nothing was started. Wait until the rollback is done, then decide again.",
      );
    case "confirmation_required":
      return again(
        "Something changed since you opened this. Read it once more.",
      );
    case "chain_limit":
      return error.detail?.value === 0
        ? final("Runs by hand are turned off", "Nothing was started.")
        : final(
            "Today's runs by hand are used up",
            `Nothing was started. More can start from ${clockIn(nextUtcDay(), readerZone())}.`,
          );
    case "chain_limit_unset":
      return final(
        "Runs cannot start yet",
        "Nothing was started. The service that runs them is not ready.",
      );
  }
  if (error.status === 429)
    return again(
      `You have tried too often. Try again ${error.retryAfter === undefined ? "later" : aheadWords(error.retryAfter * 1000)}.`,
    );
  if (error.status >= 400 && error.status < 500) return again(error.message);
  return final(
    "The run may have started",
    "No answer came back. Check the timeline before starting another.",
  );
}

const nextUtcDay = () => {
  const now = new Date();
  return Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1,
  );
};
