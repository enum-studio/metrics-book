import { useQuery } from "@tanstack/react-query";
import { type OwnWork, useOwnWork } from "../apps/work";
import { BlockFailure } from "../pages/blocks/state";
import { shellQuery } from "../pages/data";
import { DataGroup, DataRow, DataTable } from "../shell/data-table";
import { calendarDate } from "../shell/dates";
import { LINK_CARD_TARGET } from "../shell/link-card";
import { Loading } from "../shell/states";
import { AnswerLink } from "../shell/ui";

type Item = OwnWork["items"][number];

/** The pieces by app, in the order of the answer: the earliest due first. */
function byApp(items: readonly Item[]) {
  const apps = new Map<string, Item[]>();
  for (const item of items) {
    const own = apps.get(item.app);
    if (own) own.push(item);
    else apps.set(item.app, [item]);
  }
  return [...apps];
}

function List({ work }: { work: OwnWork }) {
  const all = work.counts.reduce((sum, { count }) => sum + count, 0);
  return (
    <>
      {all > work.items.length && (
        <p data-waiting-cut className="text-meta text-ink-secondary">
          The first {work.items.length} of {all}, the earliest due first.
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
        {byApp(work.items).map(([app, items]) => (
          <DataGroup key={app} label={items[0]?.app_label ?? app}>
            {items.map((item, index) => (
              <DataRow
                // Two pieces may share a title and what they open.
                key={index}
                linked
                lead={1}
                cells={[
                  <AnswerLink
                    key="title"
                    href={item.link}
                    data-waiting={item.work}
                    className={`link ${LINK_CARD_TARGET}`}
                  >
                    {item.title}
                  </AnswerLink>,
                  item.label,
                  item.due !== null && (
                    <time key="due" dateTime={item.due}>
                      {calendarDate(item.due)}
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
 * What waits for the person in the project's apps, each piece a link to the
 * app's own screen. Absent when nothing waits, and nothing is asked for a
 * person who may open no app.
 */
export function Waiting() {
  const apps = useQuery(shellQuery).data?.apps ?? [];
  const work = useOwnWork(apps.length > 0);
  if (work === undefined) return null;
  const { data, error } = work;
  if (error === null && data?.items.length === 0) return null;
  return (
    <section data-inbox-waiting className="mt-6 flex min-w-0 flex-col gap-2">
      <h2 className="section-title">Waiting for you</h2>
      {error !== null && (
        <BlockFailure
          error={error}
          retry={() => {
            void work.refetch();
          }}
        />
      )}
      {error === null && data === undefined && (
        <Loading what="what waits for you" />
      )}
      {data !== undefined && data.items.length > 0 && <List work={data} />}
    </section>
  );
}
