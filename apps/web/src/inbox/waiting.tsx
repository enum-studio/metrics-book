import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { type OwnWork, useOwnWork } from "../apps/work";
import { BlockFailure } from "../pages/blocks/state";
import { shellQuery } from "../pages/data";
import { spelled } from "../reports/unseen";
import { type OwnRequest, useOwnRequests } from "../requests/data";
import { dueWords, nameOf } from "../requests/words";
import { DataGroup, DataRow, DataTable } from "../shell/data-table";
import { calendarDate } from "../shell/dates";
import { LINK_CARD_TARGET } from "../shell/link-card";
import { Loading } from "../shell/states";
import { AnswerLink } from "../shell/ui";

type Item = OwnWork["items"][number];
/** One line, whether an app or an assistant put it there. */
type Line = {
  group: string;
  groupLabel: string;
  title: ReactNode;
  link: string;
  /** What kind of work it is, or who asks. */
  work: ReactNode;
  /** The name of the work, for a test. */
  name: string;
  due: { at: string; words: string } | null;
};

const ofWork = (item: Item): Line => ({
  group: item.app,
  groupLabel: item.app_label,
  title: item.title,
  link: item.link,
  work: item.label,
  name: item.work,
  due:
    item.due === null ? null : { at: item.due, words: calendarDate(item.due) },
});
const ofRequest = (request: OwnRequest): Line => ({
  group: request.in.name,
  groupLabel: request.in.label,
  title: (
    <>
      {request.label}
      {request.key !== null && (
        <>
          {" "}
          <bdi>{spelled(request.key)}</bdi>
        </>
      )}
    </>
  ),
  link: `/requests/${request.id}`,
  work: (
    <>
      Asked by <bdi>{nameOf(request.asked_by)}</bdi>
    </>
  ),
  name: "request",
  due: { at: request.expires_at, words: dueWords(request.expires_at) },
});

/**
 * The lines by app, in the order they are given: what an assistant asked for ends within a
 * day, so it stands first, and an app's work follows with the earliest due first.
 */
function byApp(lines: readonly Line[]) {
  return [...Map.groupBy(lines, ({ group }) => group)];
}

function List({
  requests,
  work,
}: {
  requests: readonly OwnRequest[];
  work: OwnWork | undefined;
}) {
  const all = work?.counts.reduce((sum, { count }) => sum + count, 0) ?? 0;
  const listed = work?.items.length ?? 0;
  return (
    <>
      {all > listed && (
        <p data-waiting-cut className="text-meta text-ink-secondary">
          The first {listed} of {all}
          {requests.length > 0 && " in your apps"}, the earliest due first.
        </p>
      )}
      <DataTable
        label="Waiting for you"
        head={[
          "What",
          "Work",
          { label: "Due", className: "whitespace-nowrap" },
        ]}
        grouped
      >
        {byApp([
          ...requests.map(ofRequest),
          ...(work?.items ?? []).map(ofWork),
        ]).map(([app, lines]) => (
          <DataGroup key={app} label={lines[0]?.groupLabel ?? app}>
            {lines.map((line, index) => (
              <DataRow
                // Two pieces may share a title and what they open.
                key={index}
                linked
                lead={1}
                cells={[
                  <AnswerLink
                    key="title"
                    href={line.link}
                    data-waiting={line.name}
                    className={`link ${LINK_CARD_TARGET}`}
                  >
                    {line.title}
                  </AnswerLink>,
                  line.work,
                  line.due !== null && (
                    <time key="due" dateTime={line.due.at}>
                      {line.due.words}
                    </time>
                  ),
                ]}
              />
            ))}
          </DataGroup>
        ))}
      </DataTable>
    </>
  );
}

/**
 * What waits for the person: what their assistants ask them for, and the work in the
 * project's apps, for a person who may open one. Undefined parts are not asked for.
 */
export function useWaiting(wanted: boolean) {
  const apps = useQuery(shellQuery).data?.apps ?? [];
  const work = useOwnWork(wanted && apps.length > 0);
  const requests = useOwnRequests(wanted);
  return {
    work,
    requests,
    some:
      (work?.data?.items.length ?? 0) > 0 ||
      (requests?.data?.requests.length ?? 0) > 0,
  };
}

/** Each piece is a link to where it is answered. Absent when nothing waits. */
export function Waiting({
  work,
  requests,
  some,
}: ReturnType<typeof useWaiting>) {
  const asked = [work, requests].filter((each) => each !== undefined);
  const failed = asked.filter(({ error }) => error !== null);
  // An app's work alone says that it is read: most people have no assistant that asks.
  const reading = work?.error === null && work.data === undefined;
  if (!some && failed.length === 0 && !reading) return null;
  return (
    <section data-inbox-waiting className="mt-6 flex min-w-0 flex-col gap-2">
      <h2 className="section-title">Waiting for you</h2>
      {failed.map((query, index) => (
        <BlockFailure
          key={index}
          error={query.error}
          retry={() => {
            void query.refetch();
          }}
        />
      ))}
      {reading && <Loading what="what waits for you" />}
      {some && (
        <List requests={requests?.data?.requests ?? []} work={work?.data} />
      )}
    </section>
  );
}
