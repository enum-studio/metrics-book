import {
  useMutation,
  useQueryClient,
  type UseQueryResult,
} from "@tanstack/react-query";
import { useId, useState, type ReactNode } from "react";
import { refreshMenu } from "../api/stale-menu";
import { DataSpan, DataTable } from "../shell/data-table";
import { EmptyState, ErrorState, Loading } from "../shell/states";
import {
  changePause,
  pausesQuery,
  type PauseChange,
  type Pauses,
} from "./access";
import { Modal } from "./modal";
import { clockTime, shortDate } from "./ops/format";
import { BUTTON, INPUT, Refused, stamp } from "./ui";

type App = Pauses["apps"][number];
type Connection = Pauses["connections"][number];
type Item = App | Connection;
type Kind = PauseChange["kind"];
type Permission = App["permissions"][number];

const together = new Intl.ListFormat("en-GB", {
  type: "unit",
  style: "short",
});
const number = (value: number) => value.toLocaleString("en-GB");
/** The database refuses a longer reason. */
const REASON_MOST = 200;

/** In UTC, as the rest of Access. "14:05" today, else "2 Nov, 14:05", with the year where it is another. */
function since(at: string, now = new Date()) {
  const when = new Date(at);
  const time = clockTime(when.getTime());
  if (when.toISOString().slice(0, 10) === now.toISOString().slice(0, 10))
    return time;
  const year =
    when.getUTCFullYear() === now.getUTCFullYear()
      ? ""
      : ` ${String(when.getUTCFullYear())}`;
  return `${shortDate(when.getTime())}${year}, ${time}`;
}

/** Applies one change, shows it at once and reads again what can be paused. */
function useChange() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: changePause,
    onSuccess: ({ paused, waiting }, { kind, name }) => {
      const changed = <T extends Item>(items: T[]) =>
        items.map((item) =>
          item.name === name ? { ...item, paused, waiting } : item,
        );
      client.setQueryData(
        pausesQuery.queryKey,
        (read) =>
          read && {
            ...read,
            ...(kind === "app"
              ? { apps: changed(read.apps) }
              : { connections: changed(read.connections) }),
          },
      );
      // The navigation of this browser says which apps are paused.
      if (kind === "app") void refreshMenu(client);
    },
    onSettled: () => {
      void client.invalidateQueries({ queryKey: pausesQuery.queryKey });
    },
  });
}

/** What it is, whose, and who paused it when and why. */
function Title({
  item,
  under,
  error,
}: {
  item: Item;
  under: string;
  /** Why it could not be resumed. */
  error: Error | null;
}) {
  const { label, paused } = item;
  return (
    <div className="flex flex-col items-start text-meta font-normal text-ink-secondary [overflow-wrap:anywhere]">
      <span className="text-ui font-semibold text-ink">{label}</span>
      <span>{under}</span>
      {paused !== null && (
        <>
          <span className="mt-2 font-medium text-warning">
            Paused by {paused.by.name ?? paused.by.email},{" "}
            <time dateTime={paused.at} title={`${stamp(paused.at)} UTC`}>
              {since(paused.at)} UTC
            </time>
          </span>
          {paused.reason !== null && <span>{paused.reason}</span>}
        </>
      )}
      {error !== null && (
        <div className="mt-2">
          <Refused error={error} />
        </div>
      )}
    </div>
  );
}

function Can({ permission }: { permission: Permission }) {
  return (
    <span className="flex flex-wrap items-baseline gap-x-2 text-ink">
      <span className="cards:font-medium">{permission.label}</span>
      {permission.sensitive && (
        <span className="text-meta font-medium text-warning">Sensitive</span>
      )}
      {permission.writes && (
        <span className="text-meta font-normal text-ink-secondary">
          Changes something
        </span>
      )}
    </span>
  );
}

function Who({ roles }: Pick<Permission, "roles">) {
  if (roles.length === 0)
    return <span className="text-ink-secondary">No role has this</span>;
  return roles.map(({ role, label, people }) => (
    <span
      key={role}
      className="flex flex-wrap items-baseline gap-x-1.5 text-ink"
    >
      <span>{label}</span>{" "}
      <span className="text-meta whitespace-nowrap text-ink-secondary">
        {people === 0
          ? "nobody yet"
          : `${number(people)} ${people === 1 ? "person" : "people"}`}
      </span>
    </span>
  ));
}

/** One row, whose button asks before it pauses and resumes at once. */
function Row({
  kind,
  item,
  under,
  lines,
  canChange,
  onPause,
}: {
  kind: Kind;
  item: Item;
  under: string;
  lines: readonly { key: string; cells: readonly ReactNode[] }[];
  canChange: boolean;
  onPause: () => void;
}) {
  const { mutate, isPending, error } = useChange();
  const verb = item.paused === null ? "Pause" : "Resume";
  return (
    <DataSpan
      title={
        <Title
          item={item}
          under={under}
          // Someone else may have resumed it since.
          error={item.paused === null ? null : error}
        />
      }
      lines={lines}
      {...(canChange && {
        actions: (
          // One width for both words, so nothing moves when they change.
          <button
            type="button"
            className={`${BUTTON} min-w-20 pointer-coarse:min-w-22`}
            aria-label={`${verb} ${item.label}`}
            disabled={isPending}
            onClick={() => {
              if (item.paused === null) onPause();
              else mutate({ kind, name: item.name });
            }}
          >
            {verb}
          </button>
        ),
      })}
    />
  );
}

const STOPS: Record<Kind, string> = {
  app: "Nobody can open it, and its figures and tasks are gone from pages and inboxes until you resume it. Figures already loaded from its feeds stay as they are and get no newer.",
  connection:
    "Stops the actions that send through this connection. Syncs and pipelines keep running.",
};

function AskPause({
  kind,
  item,
  onClose,
}: {
  kind: Kind;
  item: Item;
  onClose: () => void;
}) {
  const { mutate, isPending, error } = useChange();
  const [reason, setReason] = useState("");
  const hint = useId();
  return (
    <Modal
      title={`Pause ${item.label}?`}
      submit={`Pause ${item.label}`}
      cancel="Keep running"
      pending={isPending}
      error={error}
      onClose={onClose}
      onSubmit={() => {
        mutate(
          { kind, name: item.name, reason: reason.trim() },
          { onSuccess: onClose },
        );
      }}
    >
      <div className="flex flex-col gap-2.5 text-ink-secondary">
        <p>{STOPS[kind]}</p>
        {item.waiting > 0 && (
          <p>
            <strong className="font-semibold text-ink">
              {item.waiting === 1
                ? "1 send is waiting."
                : `${number(item.waiting)} sends are waiting.`}
            </strong>{" "}
            {item.waiting === 1
              ? "It will not go out. People can send it again later."
              : "They will not go out. People can send them again later."}
          </p>
        )}
        <p>What is already on its way still finishes.</p>
      </div>
      <label className="flex flex-col gap-1.5">
        <span className="flex flex-wrap items-baseline gap-x-1.5">
          <span className="font-medium text-ink">Why</span>
          <span id={hint} className="text-ink-secondary">
            Optional, only administrators see it
          </span>
        </span>
        <input
          className={INPUT}
          aria-label="Why"
          aria-describedby={hint}
          autoComplete="off"
          maxLength={REASON_MOST}
          value={reason}
          onChange={(event) => {
            setReason(event.target.value);
          }}
        />
      </label>
    </Modal>
  );
}

const ACTION = {
  label: "Pause or resume",
  // The buttons under it say it already.
  heading: <span className="sr-only">Pause or resume</span>,
};
// Both tables start their columns at the same places.
const NAME = "w-[24%]";
const BUTTONS = "w-32";

/** What can be paused at once: the project's own apps and the systems it sends to. */
export function PausesList({ query }: { query: UseQueryResult<Pauses> }) {
  const [asking, setAsking] = useState<{ kind: Kind; name: string } | null>(
    null,
  );
  if (query.isPending) return <Loading what="the apps" />;
  if (query.isError)
    return (
      <ErrorState
        error={query.error}
        retry={() => {
          void query.refetch();
        }}
      />
    );
  const { apps, connections, can_change: canChange } = query.data;
  if (apps.length === 0 && connections.length === 0)
    return (
      <EmptyState title="This project has no apps">
        An app or an outside system is added to the project in git.
      </EmptyState>
    );
  const asked =
    asking === null
      ? undefined
      : (asking.kind === "app" ? apps : connections).find(
          ({ name }) => name === asking.name,
        );
  const last = canChange ? [ACTION] : [];
  const lastWidth = canChange ? [BUTTONS] : [];
  return (
    <div className="flex min-w-0 flex-col gap-7">
      {apps.length > 0 && (
        <section className="flex min-w-0 flex-col gap-2.5">
          <h2 className="section-title">Your own apps</h2>
          <DataTable
            label="Your own apps"
            head={["App", "What people can do there", "Who", ...last]}
            columnWidths={[NAME, "w-[36%]", "", ...lastWidth]}
            grouped
            fixed
          >
            {apps.map((app) => (
              <Row
                key={app.name}
                kind="app"
                item={app}
                under={app.owner}
                lines={
                  app.permissions.length === 0
                    ? [{ key: "", cells: ["Nothing yet", ""] }]
                    : app.permissions.map((permission) => ({
                        key: permission.name,
                        cells: [
                          <Can key="can" permission={permission} />,
                          <Who key="who" roles={permission.roles} />,
                        ],
                      }))
                }
                canChange={canChange}
                onPause={() => {
                  setAsking({ kind: "app", name: app.name });
                }}
              />
            ))}
          </DataTable>
        </section>
      )}
      {connections.length > 0 && (
        <section className="flex min-w-0 flex-col gap-2.5">
          <h2 className="section-title">Outside systems</h2>
          <DataTable
            label="Outside systems"
            head={["System", "Actions that go through it", ...last]}
            columnWidths={[NAME, "", ...lastWidth]}
            grouped
            fixed
          >
            {connections.map((connection) => (
              <Row
                key={connection.name}
                kind="connection"
                item={connection}
                under={connection.host}
                lines={[
                  {
                    key: "actions",
                    cells: [
                      connection.actions.length === 0 ? (
                        <span key="none" className="text-ink-secondary">
                          No actions
                        </span>
                      ) : (
                        <span key="actions" className="text-ink">
                          {together.format(connection.actions)}
                        </span>
                      ),
                    ],
                  },
                ]}
                canChange={canChange}
                onPause={() => {
                  setAsking({ kind: "connection", name: connection.name });
                }}
              />
            ))}
          </DataTable>
        </section>
      )}
      {asking !== null && asked !== undefined && canChange && (
        <AskPause
          key={`${asking.kind}/${asking.name}`}
          kind={asking.kind}
          item={asked}
          onClose={() => {
            setAsking(null);
          }}
        />
      )}
    </div>
  );
}
