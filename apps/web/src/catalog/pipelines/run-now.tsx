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

/** How often the page asks after a run that is going, and after a lost answer. */
const GOING_MS = 10_000;
const LOST_MS = 60_000;
/** A free worker takes a run within seconds; past this the page says it has not. */
const TAKEN_MS = 5 * 60_000;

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
  // A lost answer is said at once, also offline: the next one is a minute away.
  retry: false,
  networkMode: "always",
  refetchInterval: ({ state }) =>
    state.status === "error" ? LOST_MS : goingOf(state.data) ? GOING_MS : false,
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

/**
 * Starts every load, build and publish now. Only for a reader the api lets
 * start one. `loading` says that the timeline shows a load going.
 */
export function RunNow({ now, loading }: { now: number; loading: boolean }) {
  const client = useQueryClient();
  const chain = useQuery(chainQuery);
  // What the open dialog shows is what a start confirms: a later answer does
  // not change it under the reader.
  const [asked, setAsked] = useState<Start | null>(null);
  const [opening, setOpening] = useState(false);
  const run = useMutation({
    mutationFn: startChain,
    // Sent now or not at all, never when a lost connection comes back.
    networkMode: "always",
    retry: false,
    onSuccess: async ({ request_id }) => {
      // An answer still on its way knows nothing of this run.
      await client.cancelQueries({ queryKey: chainQuery.queryKey });
      client.setQueryData(
        chainQuery.queryKey,
        (last): Chain | undefined =>
          last && {
            ...last,
            request: {
              id: request_id,
              state: "requested",
              requested_at: new Date().toISOString(),
              started_at: null,
              finished_at: null,
            },
          },
      );
      setAsked(null);
    },
    onError: async (error) => {
      const { data, isSuccess } = await chain.refetch();
      // Without the new facts there is nothing to ask again about.
      if (kindOf(error) === "confirmation_required")
        setAsked((open) => open && (isSuccess ? data.start : null));
    },
  });

  const going = goingOf(chain.data);
  const isOpen = going !== null;
  const { state, id } = chain.data?.request ?? {};
  const seen = useRef<string>(undefined);
  // Values only: an object made anew would run this on every render, and each
  // read of the sources renders the page again.
  useEffect(() => {
    if (state === undefined) return;
    const mark = `${String(id)} ${state}`;
    // A run that is going adds stages to the timeline between two answers.
    if (seen.current !== undefined && (seen.current !== mark || isOpen))
      void client.invalidateQueries({ queryKey: sourcesQuery.queryKey });
    seen.current = mark;
  }, [chain.dataUpdatedAt, client, isOpen, id, state]);
  const { reset } = run;
  const closed = asked === null;
  // The run that goes is the news now, and stays it when it ends.
  useEffect(() => {
    if (isOpen && closed) reset();
  }, [closed, isOpen, reset]);
  useEffect(() => {
    if (loading)
      void client.invalidateQueries(
        { queryKey: chainQuery.queryKey },
        { cancelRefetch: false },
      );
  }, [client, loading]);

  const refusal = run.isError ? refused(run.error, now) : null;
  const held =
    going !== null ||
    !chain.data ||
    chain.isError ||
    opening ||
    run.isPending ||
    undefined;
  const words = going
    ? GOING[going.state](going.requested_at, now)
    : run.isPending
      ? "Starting a run"
      : refusal && !asked
        ? refusal.title
        : chain.isError && "Cannot tell whether a run is in progress";
  const open = async () => {
    run.reset();
    setOpening(true);
    const { data, isSuccess } = await chain.refetch();
    setOpening(false);
    if (isSuccess && !goingOf(data)) setAsked(data.start);
  };
  return (
    <div className="source-run-now">
      <p role="status" className="text-ink-secondary">
        {words}
      </p>
      <button
        type="button"
        className="mb-button"
        // aria-disabled, not disabled: the dialog gives the focus back to it.
        aria-disabled={held}
        onClick={() => {
          if (!held) void open();
        }}
      >
        <Play size={16} aria-hidden="true" />
        Start a run now
      </button>
      {asked && (
        <Confirm
          start={asked}
          now={now}
          pending={run.isPending}
          refusal={run.isPending ? null : refusal}
          onStart={() => {
            run.mutate(asked);
          }}
          onClose={() => {
            setAsked(null);
            // Closed while it was being sent, the page says how it went.
            if (!run.isPending) run.reset();
          }}
        />
      )}
    </div>
  );
}

const GOING = {
  requested: (at: string, now: number) =>
    `Run requested ${clockIn(at, readerZone())}${now - Date.parse(at) > TAKEN_MS ? ", but it has not started yet" : ""}`,
  running: () => "A run is in progress",
  stopped: () => "The run stopped before it finished",
};

function Confirm({
  start,
  now,
  pending,
  refusal,
  onStart,
  onClose,
}: {
  start: Start;
  now: number;
  pending: boolean;
  refusal: Refusal | null;
  onStart: () => void;
  onClose: () => void;
}) {
  return (
    <Modal
      title={refusal?.final ? refusal.title : "Start a run now"}
      submit={refusal?.final ? undefined : "Start the run"}
      pending={pending}
      onSubmit={onStart}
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

const kindOf = (error: Error) =>
  error instanceof ApiError ? error.kind : undefined;

/** The api's refusals in the screen's own words: its advice names settings and commands. */
function refused(error: Error, now: number): Refusal {
  const final = (title: string, words: string) => ({
    title,
    words,
    final: true,
  });
  const again = (words: string) => ({
    title: "No run was started",
    words,
    final: false,
  });
  const lost = final(
    "The run may have started",
    "No answer came back. Check the timeline before starting another.",
  );
  if (!(error instanceof ApiError)) return lost;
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
            `Nothing was started. More can start from ${whenWords(nextUtcDay(now), now, readerZone())}.`,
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
  if (error.status === 403)
    return final("You cannot start a run", "Nothing was started.");
  if (error.status >= 400 && error.status < 500)
    return again("Nothing was started. Reload the page and try again.");
  return lost;
}

const nextUtcDay = (now: number) => {
  const day = new Date(now);
  return Date.UTC(
    day.getUTCFullYear(),
    day.getUTCMonth(),
    day.getUTCDate() + 1,
  );
};
