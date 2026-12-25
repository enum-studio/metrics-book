import {
  infiniteQueryOptions,
  useInfiniteQuery,
  useQuery,
} from "@tanstack/react-query";
import { getRouteApi, Link, Navigate } from "@tanstack/react-router";
import { useState } from "react";
import { meQuery } from "../api/account";
import { api, ApiError, read } from "../api/client";
import type { operations } from "../api/schema";
import {
  ActionSendStatus,
  RESULT_DOTS,
  resultWords,
} from "../pages/blocks/table/action-send";
import {
  ContinueDialog,
  SendFooter,
} from "../pages/blocks/table/action-continue";
import {
  canContinue,
  SaidLine,
  stepWords,
  underWay,
} from "../pages/blocks/table/action-steps";
import { RowName } from "../pages/blocks/records/row-name";
import { shellQuery } from "../pages/data";
import { type Column, DataRow, DataTable } from "../shell/data-table";
import { dayHeading } from "../shell/dates";
import { SideSheet } from "../shell/side-sheet";
import { EmptyState, ErrorState, Loading, RefusalState } from "../shell/states";

type Sent =
  operations["list_action_sends"]["responses"][200]["content"]["application/json"]["sends"][number];

/** How often a list with a send that waits asks again, and after a failure. */
const WAITING_MS = 15_000;
const FAILED_MS = 60_000;

const refused = (error: Error | null) =>
  error instanceof ApiError && (error.status === 403 || error.status === 401);

export const sentListQuery = (everyone: boolean) =>
  infiniteQueryOptions({
    queryKey: ["sent", everyone ? "everyone" : "mine"],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      read(
        api.GET("/api/v1/action-sends", {
          params: {
            query: { ...(everyone && { everyone }), cursor: pageParam },
          },
          signal,
        }),
      ),
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    // Read before something is sent again, so each visit asks: a send made a
    // moment ago is in it. Nothing read earlier stands in while it does, where a
    // missing line would read as not sent.
    staleTime: 0,
    gcTime: 0,
    // A send that waits ends within minutes, and its line says so by itself. Each
    // page takes one of the 60 queries a minute that the person's own charts share,
    // and asking again reads every page there is, so it does only with one of them.
    // A failure slows it down and never ends it.
    refetchInterval: ({ state: { data, error } }) =>
      data?.pages.length !== 1 ||
      !data.pages.some((page) => page.sends.some(underWay)) ||
      refused(error)
        ? false
        : error === null
          ? WAITING_MS
          : FAILED_MS,
  });

const moment = (sent: Sent) =>
  `${dayHeading(sent.requested_at)} ${new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(sent.requested_at))}`;

const whose = (who: NonNullable<Sent["who"]>) =>
  who.name ?? "Someone who is no longer here";

const WHO: Column = { label: "Who", className: "lg:whitespace-nowrap" };
/** In a card the action heads it, with the moment at the end of the same line. */
const HEAD: readonly Column[] = [
  {
    label: "When",
    className:
      "whitespace-nowrap cards:order-none cards:row-start-1 cards:justify-self-end",
  },
  {
    label: "Action",
    className:
      "cards:order-none cards:row-start-1 cards:pe-36 cards:font-medium",
  },
  "On",
  WHO,
  "Result",
];

/** The row by its name, with its key small beside it, or as the api calls it. */
function OnRow({ on }: { on: NonNullable<Sent["on"]> }) {
  return (
    <RowName
      name={{
        text: on.name ?? null,
        hidden: on.name_hidden === true,
        ...(on.not_in_data && { not_in_data: true }),
      }}
      entityKey={on.key ?? on.label}
      missing="Not in our data when this was sent"
    />
  );
}

function Result({
  sent,
  goOn,
  follow,
}: {
  sent: Sent;
  goOn: () => void;
  follow: (sendId: string) => void;
}) {
  const next = sent.continued_by;
  const { state, title, said } = resultWords({
    ...sent,
    done: sent.when_done?.title,
  });
  // In a list the step stands on a line of its own, below the reason.
  const step = stepWords(sent);
  const lines = [said.find((each) => each !== step), step].filter(
    (each) => each !== undefined,
  );
  return (
    <div className="flex items-baseline gap-2">
      <span
        aria-hidden="true"
        className={`size-2 shrink-0 rounded-full ${RESULT_DOTS[state]}`}
      />
      <div className="min-w-0">
        {title}
        {lines.map((each) => (
          <SaidLine
            key={each}
            text={each}
            className="text-meta"
            next={
              next === undefined
                ? undefined
                : () => {
                    follow(next);
                  }
            }
          />
        ))}
        {canContinue(sent) && (
          <button
            type="button"
            className="mb-button mt-2"
            aria-haspopup="dialog"
            onClick={(event) => {
              if (event.detail <= 1) goOn();
            }}
          >
            Continue<span className="sr-only">: {sent.label}</span>
          </button>
        )}
      </div>
    </div>
  );
}

function SentTable({
  label,
  sends,
  everyone,
  open,
  goOn,
  follow,
}: {
  label: string;
  sends: readonly Sent[];
  everyone: boolean;
  open: (sent: Sent) => void;
  goOn: (sent: Sent) => void;
  follow: (sendId: string) => void;
}) {
  return (
    <DataTable
      label={label}
      head={everyone ? HEAD : HEAD.filter((column) => column !== WHO)}
    >
      {sends.map((sent) => (
        <DataRow
          key={sent.send_id}
          linked={sent.opens}
          lead={1}
          cells={[
            sent.opens ? (
              // It covers the whole line, so it needs no height of its own to be tapped.
              <button
                key="when"
                type="button"
                aria-haspopup="dialog"
                className="row-link min-h-0! cursor-pointer font-normal text-ink-secondary tabular-nums"
                onClick={() => {
                  open(sent);
                }}
              >
                {moment(sent)}
                <span className="sr-only">, {sent.label}</span>
              </button>
            ) : (
              <span
                key="when"
                className="font-normal text-ink-secondary tabular-nums"
              >
                {moment(sent)}
              </span>
            ),
            <span key="action" className="font-medium text-ink">
              {sent.label}
            </span>,
            sent.on &&
              (sent.on.visible ? (
                <OnRow key="on" on={sent.on} />
              ) : (
                <span className="text-ink-muted">
                  {sent.on.unnamed === "changed"
                    ? "No longer known"
                    : sent.on.label}
                </span>
              )),
            ...(everyone ? [sent.who && whose(sent.who)] : []),
            <Result
              key="result"
              sent={sent}
              goOn={() => {
                goOn(sent);
              }}
              follow={follow}
            />,
          ]}
        />
      ))}
    </DataTable>
  );
}

/** What came of one send, in the panel that a press opens. */
function SentPanel({
  sent,
  close,
  goOn,
  follow,
}: {
  sent: Sent;
  close: () => void;
  goOn: () => void;
  follow: (sendId: string) => void;
}) {
  return (
    <SideSheet
      label={sent.label}
      heading={
        <h2 className="pl-1 text-heading font-semibold break-words text-ink">
          {sent.label}
          {sent.on?.visible === true && (
            <>
              {" · "}
              <OnRow on={sent.on} />
            </>
          )}
        </h2>
      }
      opener={null}
      onClose={close}
      // A table that came back gets the room it has in the panel of its action.
      width="sm:max-w-md lg:has-[[data-result-table]]:max-w-3xl"
      footer={<SendFooter send={sent} goOn={goOn} close={close} />}
    >
      <ActionSendStatus
        sendId={sent.send_id}
        openNext={follow}
        line={sent}
        done={sent.when_done?.title}
        confirms={sent.when_done?.confirmed}
        rows={[
          ["When", moment(sent)],
          ...(sent.who ? [["Who", whose(sent.who)] as const] : []),
        ]}
      />
    </SideSheet>
  );
}

/** Why the list could not be read again, beside the lines it has. */
function Unread({ error, retry }: { error: Error; retry: () => void }) {
  return (
    <div
      role="alert"
      className="my-4 flex max-w-(--measure) flex-col items-start gap-2"
    >
      <p className="text-ink-secondary">
        The list could not be read just now. {error.message}
      </p>
      <button type="button" className="mb-button" onClick={retry}>
        Try again
      </button>
    </div>
  );
}

export default function SentPage() {
  const { show } = getRouteApi("/shell/notree/sent").useSearch();
  const { data: me } = useQuery(meQuery);
  const { data: shell } = useQuery(shellQuery);
  const everyone = show === "everyone";
  const list = useInfiniteQuery(sentListQuery(everyone));
  const [pressed, setPressed] = useState<Sent>();
  /** The one somebody is about to continue, and then the send that goes on from it. */
  const [continuing, setContinuing] = useState<Sent>();
  const [follows, setFollows] = useState<string>();
  const sends = list.data?.pages.flatMap((page) => page.sends) ?? [];
  // The line as the list has it now, which may have ended since the press.
  const opened =
    sends.find((sent) => sent.send_id === (follows ?? pressed?.send_id)) ??
    pressed;
  const refetch = () => {
    void list.refetch();
  };
  const follow = (next: string) => {
    setFollows(next);
    // It is newer than the line that names it, which may be all this list has.
    if (!sends.some(({ send_id }) => send_id === next)) refetch();
  };
  const more = () => {
    void list.fetchNextPage();
  };
  // Who reads everyone's and has sent nothing opens on everyone's, unless they chose.
  if (
    show === undefined &&
    shell?.sends_everyone === true &&
    list.data !== undefined &&
    sends.length === 0 &&
    !list.isFetching
  )
    return <Navigate to="/sent" search={{ show: "everyone" }} replace />;
  return (
    <>
      <h1 className="page-title">Sent</h1>
      {me?.may_admin === true && (
        <nav className="mb-segmented mt-4" aria-label="Whose sends">
          <Link
            to="/sent"
            search={{ show: "mine" }}
            activeOptions={{ exact: true, includeSearch: true }}
            aria-current={everyone ? undefined : "page"}
          >
            Mine
          </Link>
          <Link
            to="/sent"
            search={{ show: "everyone" }}
            aria-current={everyone ? "page" : undefined}
          >
            Everyone
          </Link>
        </nav>
      )}
      <div className="mt-4">
        {list.error instanceof ApiError && refused(list.error) ? (
          <RefusalState error={list.error} />
        ) : list.error && sends.length === 0 ? (
          <ErrorState error={list.error} retry={refetch} />
        ) : list.isPending || (list.isFetching && sends.length === 0) ? (
          <Loading what="what was sent" />
        ) : sends.length === 0 ? (
          <EmptyState
            title={
              everyone
                ? "Nobody has sent anything"
                : "You have not sent anything"
            }
          >
            What an action sends to another service, from a page or an app,
            shows here.
          </EmptyState>
        ) : (
          <>
            {list.error && !list.isFetchNextPageError && (
              <Unread error={list.error} retry={refetch} />
            )}
            <SentTable
              label={everyone ? "Sent by everyone" : "Sent by you"}
              sends={sends}
              everyone={everyone}
              open={(sent) => {
                setFollows(undefined);
                setPressed(sent);
              }}
              goOn={setContinuing}
              follow={follow}
            />
            {list.error && list.isFetchNextPageError ? (
              <Unread error={list.error} retry={more} />
            ) : (
              list.hasNextPage && (
                <button
                  type="button"
                  className="mb-button mt-4"
                  disabled={list.isFetchingNextPage}
                  onClick={more}
                >
                  Show more
                </button>
              )
            )}
          </>
        )}
      </div>
      {opened && (
        <SentPanel
          key={opened.send_id}
          sent={opened}
          close={() => {
            setFollows(undefined);
            setPressed(undefined);
          }}
          goOn={() => {
            setContinuing(opened);
          }}
          follow={follow}
        />
      )}
      {continuing && (
        <ContinueDialog
          sendId={continuing.send_id}
          label={continuing.label}
          about={
            continuing.on?.key === undefined
              ? null
              : { key: continuing.on.key, name: continuing.on.name }
          }
          close={() => {
            setContinuing(undefined);
          }}
          onSent={(next) => {
            setContinuing(undefined);
            setFollows(next);
          }}
        />
      )}
    </>
  );
}
