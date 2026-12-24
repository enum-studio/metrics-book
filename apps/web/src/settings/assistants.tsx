import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId } from "react";
import {
  chooseAssistantApp,
  type Connection,
  connectionsQuery,
  revokeConnection,
} from "../admin/data";
import { ConfirmButton, Refused, Result } from "../admin/ui";
import { EmptyState, ErrorState } from "../shell/states";
import { AnswerLink } from "../shell/ui";
import { LEVELS } from "./assistant-levels";
import { SCOPE_LABELS } from "./grants";

type App = NonNullable<Connection["apps"]>[number];
type Did = NonNullable<Connection["recent"]>[number];

const utc = (options: Intl.DateTimeFormatOptions) => (at: Date) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", ...options }).format(at);
const fullDay = utc({ day: "numeric", month: "short", year: "numeric" });
const shortDay = utc({ day: "numeric", month: "short" });
const clock = utc({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** "Today 14:02", "Yesterday 16:20", "22 Dec 09:12", with the year once it is another. */
export function whenDone(value: string, now = new Date()): string {
  const at = new Date(value);
  const yesterday = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const day =
    fullDay(at) === fullDay(now)
      ? "Today"
      : fullDay(at) === fullDay(yesterday)
        ? "Yesterday"
        : at.getUTCFullYear() === now.getUTCFullYear()
          ? shortDay(at)
          : fullDay(at);
  return `${day} ${clock(at)}`;
}

/** Who vouches for the name: the host that serves the app's registration, or nobody. */
function vouched({ kind, client }: Connection): string {
  if (kind === "cli") return "Command line";
  const url = URL.canParse(client.id) ? new URL(client.id) : null;
  return url?.protocol === "https:" ? url.host : "Name not checked";
}

/** How one app is set for one assistant. It is stored as soon as it is pressed. */
function AppLevel({ connection, app }: { connection: string; app: App }) {
  const client = useQueryClient();
  const group = useId();
  const sends = useId();
  const choose = useMutation({
    mutationFn: (level: App["level"]) =>
      chooseAssistantApp(connection, app.name, level),
    onSettled: () => client.invalidateQueries({ queryKey: ["connections"] }),
  });
  const level = choose.isPending ? choose.variables : app.level;
  return (
    <li className="flex min-h-12 flex-wrap items-center justify-between gap-x-4 gap-y-1.5 border-b border-border py-2 max-sm:flex-col max-sm:items-stretch max-sm:py-3">
      <span className="min-w-0 text-ink [overflow-wrap:anywhere]">
        {app.label}
      </span>
      {app.sends_out && (
        <span
          id={sends}
          className="order-1 w-full text-meta text-ink-secondary max-sm:order-none"
        >
          Look also sends what the assistant types to {app.label}.
        </span>
      )}
      <span
        className="mb-segmented max-w-full"
        role="radiogroup"
        aria-label={app.label}
        aria-describedby={app.sends_out && sends}
        aria-busy={choose.isPending}
      >
        {LEVELS.filter(
          // Asking is there where something in the app asks, or once did.
          ([value]) => value !== "ask" || app.asks || app.level === "ask",
        ).map(([value, words]) => (
          <label
            key={value}
            className="has-checked:bg-surface has-checked:font-medium has-checked:text-ink has-focus-visible:outline-2 has-focus-visible:outline-ink max-sm:flex-auto"
          >
            <input
              className="sr-only"
              type="radio"
              name={group}
              checked={level === value}
              disabled={choose.isPending}
              onChange={() => {
                choose.mutate(value);
              }}
            />
            {words}
          </label>
        ))}
      </span>
      {choose.isError && (
        <div className="order-1 w-full">
          <Refused error={choose.error} />
        </div>
      )}
    </li>
  );
}

const OUTCOMES: Readonly<Record<Did["outcome"], string | null>> = {
  ok: null,
  refused: "Not allowed",
  failed: "Did not work",
};

/** How what it asked for stands, in the person's own words. */
const ASKED: Readonly<Record<NonNullable<Did["request"]>["state"], string>> = {
  waiting: "Waiting for you",
  approved: "You approved",
  declined: "You declined",
  expired: "Not answered in time",
  gone: "Ended with its connection",
};

function DidLast({ what, where, outcome, at, request }: Did) {
  const below = [where, OUTCOMES[outcome]].filter((each) => each !== null);
  return (
    <li className="flex min-h-12 items-center justify-between gap-4 border-b border-border py-2">
      <span className="min-w-0 [overflow-wrap:anywhere]">
        <span className="block text-ink">{what}</span>
        {request !== undefined &&
          (request.state === "waiting" ? (
            <AnswerLink
              href={`/requests/${request.id}`}
              className="link block text-meta"
            >
              {ASKED.waiting}
            </AnswerLink>
          ) : (
            <span className="block text-meta text-ink-secondary">
              {ASKED[request.state]}
            </span>
          ))}
        {below.length > 0 && (
          <span className="block text-meta text-ink-secondary">
            {below.join(" · ")}
          </span>
        )}
      </span>
      <time
        className="shrink-0 text-meta text-ink-secondary tabular-nums"
        dateTime={at}
      >
        {whenDone(at)}
      </time>
    </li>
  );
}

const HEADING = "text-meta font-semibold text-ink-secondary";

/** What it holds beside reading and the apps, which have rows of their own. */
const alsoMay = ({ scopes }: Connection) =>
  scopes
    .filter((scope) => scope === "alerts:write" || scope === "questions:write")
    .map((scope) => SCOPE_LABELS[scope] ?? scope);

function MayDo({ connection }: { connection: Connection }) {
  const { scopes, kind, apps, id } = connection;
  if (kind === "cli")
    return (
      <p className="text-ink-secondary">
        {scopes.map((scope) => SCOPE_LABELS[scope] ?? scope).join(", ")}
      </p>
    );
  const also = alsoMay(connection);
  return (
    <>
      <ul className="border-t border-border">
        {scopes.includes("metrics:read") && (
          <li className="flex min-h-12 flex-wrap items-center justify-between gap-x-4 border-b border-border py-2">
            <span className="min-w-0">
              <span className="block text-ink">Metrics, pages and reports</span>
              {also.length > 0 && (
                <span className="block text-meta text-ink-secondary">
                  {also.join(" · ")}
                </span>
              )}
            </span>
            <span className="text-ink-secondary">Look</span>
          </li>
        )}
        {apps?.map((app) => (
          <AppLevel key={app.name} connection={id} app={app} />
        ))}
      </ul>
      {!scopes.includes("apps:use") && (
        <p className="page-note">Connect it again to let it use your apps.</p>
      )}
    </>
  );
}

function Assistant({ connection }: { connection: Connection }) {
  const client = useQueryClient();
  const revoke = useMutation({
    mutationFn: () => revokeConnection(true, connection.id),
    onSuccess: () => client.invalidateQueries({ queryKey: ["connections"] }),
  });
  const heading = useId();
  const name = (connection.client.name ?? connection.client.id).slice(0, 64);
  const facts = [
    vouched(connection),
    `Connected ${fullDay(new Date(connection.created_at))}`,
    ...(connection.expires_at === null
      ? []
      : [`Ends ${fullDay(new Date(connection.expires_at))}`]),
  ];
  return (
    <section
      className="panel flex min-w-0 flex-col gap-4"
      aria-labelledby={heading}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2 id={heading} className="section-title [overflow-wrap:anywhere]">
            <bdi>{name}</bdi>
          </h2>
          <p className="text-meta text-ink-secondary">
            {facts.map((fact, index) => (
              <span key={fact}>
                {index > 0 && <span className="max-sm:hidden"> · </span>}
                <span className="max-sm:block sm:whitespace-nowrap">
                  {fact}
                </span>
              </span>
            ))}
          </p>
        </div>
        <ConfirmButton
          label="Disconnect"
          name={`Disconnect ${name}`}
          question={`Disconnect ${name}? It loses access right away and must connect again, with every app Off.${connection.kind === "cli" ? " Every command line sign-in approved in the same browser session ends with it." : ""}`}
          confirm="Disconnect"
          disabled={revoke.isPending}
          onConfirm={() => {
            revoke.mutate();
          }}
        />
      </div>
      {revoke.isError && <ErrorState error={revoke.error} />}
      <div className="grid min-w-0 gap-x-10 gap-y-5 xl:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-2">
          <h3 className={HEADING}>What it may do</h3>
          <MayDo connection={connection} />
        </div>
        {connection.recent !== undefined && (
          <div className="flex min-w-0 flex-col gap-2">
            <h3 className={HEADING}>What it did last</h3>
            {connection.recent.length === 0 ? (
              <p className="text-ink-secondary">Nothing yet.</p>
            ) : (
              <ul className="border-t border-border">
                {connection.recent.map((did) => (
                  <DidLast key={`${did.at} ${did.what}`} {...did} />
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

/** A person's own connections: one panel each, with what it may do and what it did last. */
export function OwnAssistants() {
  const query = useQuery(connectionsQuery(true));
  return (
    <Result query={query} what="connected apps">
      {({ connections, truncated }) => (
        <>
          {connections.length === 0 && (
            <EmptyState title="No connected apps yet">
              Connect an AI assistant below. You choose what it may do.
            </EmptyState>
          )}
          {connections.map((connection) => (
            <Assistant key={connection.id} connection={connection} />
          ))}
          {truncated && (
            <p role="status" className="text-ink-muted">
              Not all connected apps are listed here.
            </p>
          )}
        </>
      )}
    </Result>
  );
}
