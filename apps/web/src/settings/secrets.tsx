import { useQuery } from "@tanstack/react-query";
import { Fragment, useState, type ReactNode } from "react";
import { Page, AdminSearch } from "../admin/ui";
import { ApiError } from "../api/client";
import type { components } from "../api/schema";
import { ago } from "../pages/freshness";
import { DataGroup, DataRow, DataTable } from "../shell/data-table";
import { EmptyState, ErrorState, Loading } from "../shell/states";
import { sentence } from "../shell/text";
import { meQuery } from "../shell/theme";
import { secretHintsQuery, secretsQuery } from "./secrets-data";

// The Secrets page (docs/specs/2026-12-15-secrets-screen.md, S4 to S8). It
// shows names, states, dates and the last four characters the api allows, and
// never a value. What it reads lives in memory while the page is open.

type Secret = components["schemas"]["Secret"];
type Held = Secret["containers"][number];
type Reporter = components["schemas"]["SecretReporter"];
type Hints = components["schemas"]["SecretHints"]["hints"];

const DAY_MS = 86_400_000;
const NOT_ALLOWED = "You cannot open Secrets. Ask an admin for access.";
const NOTE =
  "What this workspace connects with: what is set, what uses it and when to replace it. Values are never shown here.";

/** Project areas first, then the core's, each in the order a person meets them. */
const AREAS: Readonly<Record<string, string>> = {
  pipelines: "Pipelines",
  warehouse: "Warehouse",
  syncs: "Syncs",
  connections: "Connections",
  dbt: "dbt models",
  notifications: "Notifications",
  sign_in: "Sign-in",
  search: "Search",
  app_database: "App database and sessions",
  monitoring: "Monitoring",
  delivery: "Delivery",
  backups: "Backups",
  provider: "Secrets provider",
};
const AREA_ORDER = Object.keys(AREAS);

const DATE = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});
const DAY = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "long",
  timeZone: "UTC",
});
const CLOCK = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZone: "UTC",
});
/** "14 December, 06:10 UTC". */
const moment = (at: number) => `${DAY.format(at)}, ${CLOCK.format(at)} UTC`;

const plural = (n: number, one: string, many: string) =>
  `${String(n)} ${n === 1 ? one : many}`;

/**
 * Only an https: address becomes a link, and only when the host the browser
 * opens is the one the text shows: no user name before an @, no look-alike
 * letters. The rest of the text stays text.
 */
function PlainText({ text }: { text: string }) {
  return text
    .split(/(https:\/\/[^\s<>"')]*[^\s<>"').,;:!?])/u)
    .map((part, index) => {
      // Odd parts are what the pattern caught; the URL parser has the last word.
      if (index % 2 === 0) return part;
      try {
        const url = new URL(part);
        if (
          url.username !== "" ||
          url.password !== "" ||
          !part.toLowerCase().startsWith(`https://${url.host}`)
        )
          return part;
        return (
          <a
            key={String(index)}
            className="link"
            href={url.href}
            target="_blank"
            rel="noreferrer"
          >
            {part}
          </a>
        );
      } catch {
        return part;
      }
    });
}

/** One value for every container that agrees, else one line for each, named. */
function PerContainer({
  parts,
}: {
  parts: readonly { container: string; key: string; node: ReactNode }[];
}) {
  const [first] = parts;
  if (first === undefined) return null;
  if (parts.every((part) => part.key === first.key)) return first.node;
  return (
    <div className="grid gap-1">
      {parts.map(({ container, node }) => (
        <div key={container}>
          <span className="text-ink-muted">{container}</span> {node}
        </div>
      ))}
    </div>
  );
}

const Muted = ({ children }: { children: ReactNode }) => (
  <span className="text-meta text-ink-muted">{children}</span>
);

function Chip({
  status,
  children,
}: {
  status?: "better" | "worse";
  children: ReactNode;
}) {
  return (
    <span className="mb-status whitespace-nowrap" data-status={status}>
      {children}
    </span>
  );
}

function stateOf(secret: Secret, held: Held) {
  if (held.state === "set") return <Chip status="better">Set</Chip>;
  if (held.state === "missing")
    return secret.required ? (
      <Chip status="worse">Missing</Chip>
    ) : (
      <Chip>Not set, optional</Chip>
    );
  return <Chip>Not reported</Chip>;
}

function rotationOf(held: Held, now: number) {
  if (held.since === null || held.rotate_by === null)
    return <Muted>No date</Muted>;
  const by = Date.parse(held.rotate_by);
  // The api says what is due; this browser's clock only counts the days.
  const late = held.due && by < now;
  const days = Math.max(1, Math.floor((now - by) / DAY_MS));
  const headline = late
    ? `Rotation overdue by ${plural(days, "day", "days")}`
    : `Rotate by ${(held.due ? DAY : DATE).format(by)}${held.since_exact ? "" : " or sooner"}`;
  const since = DATE.format(Date.parse(held.since));
  return (
    <>
      <span className={held.due ? "text-warning" : undefined}>{headline}</span>
      <Muted>
        <span className="block">
          {held.since_exact
            ? `Set ${since}`
            : `First seen ${since}, may be older`}
        </span>
        {held.maybe_since !== null && (
          <span className="block">
            May have been replaced on{" "}
            {DATE.format(Date.parse(held.maybe_since))}
          </span>
        )}
      </Muted>
    </>
  );
}

function hintOf(secret: Secret, hints: Hints, held: Held) {
  const hint = hints[secret.name]?.find(
    ({ container }) => container === held.container,
  )?.hint;
  return { hint, key: hint ?? "" };
}

/** Names the containers of a secret that never report, so nobody waits for them. */
function Silent({ containers }: { containers: readonly string[] }) {
  if (containers.length === 0) return null;
  return (
    <Muted>
      <span className="block">
        {containers.join(", ")}:{" "}
        {containers.length === 1
          ? "This container does not report."
          : "These containers do not report."}{" "}
        Ask whoever runs the server.
      </span>
    </Muted>
  );
}

function SecretRow({
  secret,
  reporting,
  hints,
  withHints,
  now,
}: {
  secret: Secret;
  reporting: ReadonlySet<string>;
  hints: Hints;
  withHints: boolean;
  now: number;
}) {
  const held = secret.state === "held_on_server";
  const parts = secret.containers.map((each) => ({
    container: each.container,
    held: each,
  }));
  // Only a container that has a value can have its last four characters, and an
  // absent name is one whose characters this person may not see.
  const filled =
    held || hints[secret.name] === undefined
      ? []
      : parts.filter((each) => each.held.state === "set");
  return (
    <DataRow
      cells={[
        <span key="secret">
          <code className="font-mono text-meta [overflow-wrap:anywhere]">
            {secret.name}
          </code>
          <span className="block text-meta font-normal text-ink-muted">
            {secret.description}
          </span>
          {secret.how_to_get !== "" && (
            <span className="block text-meta font-normal text-ink-muted">
              <PlainText text={secret.how_to_get} />
            </span>
          )}
        </span>,
        secret.used_by.length === 0 ? (
          <Muted key="used">Nothing uses this</Muted>
        ) : (
          secret.used_by.join(", ")
        ),
        held ? (
          <Chip key="status">Held on the server</Chip>
        ) : (
          <Fragment key="status">
            <PerContainer
              parts={parts.map(({ container, held: each }) => ({
                container,
                key: each.state,
                node: stateOf(secret, each),
              }))}
            />
            <Silent
              containers={parts
                .filter(
                  ({ container, held: each }) =>
                    each.state === "not_reported" && !reporting.has(container),
                )
                .map(({ container }) => container)}
            />
          </Fragment>
        ),
        held ? (
          <Muted key="rotation">No date</Muted>
        ) : (
          <div key="rotation" className="lg:w-44">
            <PerContainer
              parts={parts.map(({ container, held: each }) => ({
                container,
                key: JSON.stringify([
                  each.since,
                  each.since_exact,
                  each.maybe_since,
                  each.rotate_by,
                  each.due,
                ]),
                node: rotationOf(each, now),
              }))}
            />
          </div>
        ),
        ...(withHints
          ? [
              filled.length === 0 ? (
                ""
              ) : (
                <PerContainer
                  key="hint"
                  parts={filled.map(({ container, held: each }) => {
                    const { hint, key } = hintOf(secret, hints, each);
                    return {
                      container,
                      key,
                      node:
                        hint === undefined ? (
                          <Muted>No hint</Muted>
                        ) : (
                          <code className="font-mono text-meta whitespace-nowrap">
                            …{hint}
                          </code>
                        ),
                    };
                  })}
                />
              ),
            ]
          : []),
      ]}
    />
  );
}

/** Missing required ones first in their group, then as the project lists them. */
function grouped(rows: readonly Secret[]) {
  const areas = [...new Set(rows.map(({ area }) => area))].sort((a, b) => {
    const [x, y] = [a, b].map((area) => {
      const at = AREA_ORDER.indexOf(area);
      return at === -1 ? AREA_ORDER.length : at;
    });
    return (x ?? 0) - (y ?? 0);
  });
  return areas.map((area) => ({
    area,
    rows: rows
      .filter((row) => row.area === area)
      .map((row, index) => ({ row, index }))
      .sort(
        (a, b) =>
          Number(b.row.state === "missing") -
            Number(a.row.state === "missing") || a.index - b.index,
      )
      .map(({ row }) => row),
  }));
}

function reporterNotice(reporter: Reporter) {
  const { container, reported_at } = reporter;
  if (reported_at === null)
    return (
      <>
        <strong>{container} has not reported.</strong> It reports when it
        starts.
      </>
    );
  if (reporter.stale)
    return (
      <>
        <strong>
          {container} last reported {moment(Date.parse(reported_at))}.
        </strong>{" "}
        It may be stopped, or unable to reach its secrets provider. Its rows
        show what it reported then, without hints.
      </>
    );
  if (reporter.other_version)
    return (
      <>
        <strong>{container} is running another version.</strong> Its rows show
        no hint, and a name it does not know shows as not reported.
      </>
    );
  return null;
}

function Counts({
  summary,
}: {
  summary: components["schemas"]["SecretSummary"];
}) {
  const tiles = [
    ["Set", summary.set, ""],
    ["Missing", summary.missing, summary.missing > 0 ? "text-worse" : ""],
    ["Rotation due", summary.due, summary.due > 0 ? "text-warning" : ""],
    ["Not set or not reported", summary.not_set + summary.not_reported, ""],
  ] as const;
  return (
    <dl
      className="kpi-tiles grid grid-cols-2 lg:grid-cols-4"
      aria-label="Counts"
    >
      {tiles.map(([label, value, colour]) => (
        <div key={label}>
          <dd
            className={`text-title look-numbers font-semibold tabular-nums ${colour}`}
          >
            {value}
          </dd>
          <dt className="text-meta text-ink-muted">{label}</dt>
        </div>
      ))}
    </dl>
  );
}

function SecretList({
  list,
  hints,
  hintsFailed,
}: {
  list: components["schemas"]["SecretList"];
  hints: Hints;
  hintsFailed: boolean;
}) {
  // The search text stays here: not in the address, not in storage.
  const [search, setSearch] = useState("");
  const now = Date.now();
  const { summary, secrets, not_shown } = list;
  const reporting = new Set(list.containers.map(({ container }) => container));
  const withHints = Object.keys(hints).length > 0;
  const openOnly = secrets.length === 0 && not_shown > 0;
  const needle = search.trim().toLocaleLowerCase();
  const found = secrets.filter(
    (secret) =>
      needle === "" ||
      [secret.name, secret.description, ...secret.used_by].some((text) =>
        text.toLocaleLowerCase().includes(needle),
      ),
  );
  const head = [
    "Secret",
    "Used by",
    "Status",
    "Rotation",
    ...(withHints ? ["Last four"] : []),
  ].map((label) => ({ label, className: "align-top" }));
  return (
    <>
      {list.containers.map((reporter) => {
        const notice = reporterNotice(reporter);
        return (
          notice !== null && (
            <p key={reporter.container} className="mb-notice" role="note">
              {notice}
            </p>
          )
        );
      })}
      <Counts summary={summary} />
      <p className="text-meta text-ink-muted">
        {list.containers
          .map(({ container, reported_at }) =>
            reported_at === null
              ? `${container} has not reported.`
              : `${container} reported ${ago(reported_at)}.`,
          )
          .join(" ")}
        {summary.held_on_server > 0 &&
          ` ${plural(summary.held_on_server, "more is", "more are")} held on the server and not reported.`}
      </p>
      {openOnly ? (
        <p className="panel">
          You can see how many secrets there are, not which.
        </p>
      ) : (
        <>
          <AdminSearch
            label="Find a secret"
            placeholder="Find a secret"
            value={search}
            onChange={setSearch}
          />
          {found.length === 0 ? (
            <EmptyState title="No secret matches">
              Try another name, description or what uses it.
            </EmptyState>
          ) : (
            <DataTable label="Secrets" head={head} grouped>
              {grouped(found).map(({ area, rows }) => (
                <DataGroup
                  key={area}
                  label={AREAS[area] ?? sentence(area)}
                  heading={
                    <>
                      {AREAS[area] ?? sentence(area)}{" "}
                      <span className="font-normal text-ink-muted">
                        {rows.length}
                      </span>
                    </>
                  }
                >
                  {rows.map((secret) => (
                    <SecretRow
                      key={secret.name}
                      secret={secret}
                      reporting={reporting}
                      hints={hints}
                      withHints={withHints}
                      now={now}
                    />
                  ))}
                </DataGroup>
              ))}
            </DataTable>
          )}
          {not_shown > 0 && (
            <p className="panel">
              {plural(not_shown, "more secret", "more secrets")} you may not
              see.
            </p>
          )}
          {not_shown === 0 &&
            !secrets.some(({ origin }) => origin === "project") && (
              <p className="text-ink-muted">
                This project has no secrets of its own yet.
              </p>
            )}
          {hintsFailed && (
            <p className="text-meta text-ink-muted">
              The last four characters cannot be read right now.
            </p>
          )}
          {withHints && (
            <p className="text-meta text-ink-muted">
              Only secrets marked as a vendor token show their last four
              characters.
            </p>
          )}
        </>
      )}
    </>
  );
}

function SecretsBody() {
  // Both reads start together. The last four characters show only once the
  // list has answered, so a refusal never leaves a hint on the page.
  const list = useQuery(secretsQuery);
  const hints = useQuery(secretHintsQuery);
  if (list.isPending) return <Loading what="secrets" />;
  if (list.isError)
    return list.error instanceof ApiError && list.error.status === 403 ? (
      <p className="max-w-(--measure) text-ink-secondary">{NOT_ALLOWED}</p>
    ) : (
      <ErrorState error={list.error} />
    );
  return (
    <SecretList
      list={list.data}
      // A failed refresh keeps the old answer in the query: never show it, the
      // person may have lost it.
      hints={hints.isError ? {} : (hints.data?.hints ?? {})}
      hintsFailed={hints.isError}
    />
  );
}

export default function Secrets() {
  const me = useQuery(meQuery);
  // The entry and the reads follow the profile's answer; the page never probes
  // the route, which would write a refusal to the audit log on every visit.
  const allowed = me.data?.may_open_secrets === true;
  return (
    <Page title="Secrets" note={me.isPending || allowed ? NOTE : NOT_ALLOWED}>
      {me.isPending ? (
        <Loading what="secrets" />
      ) : me.isError ? (
        <ErrorState error={me.error} />
      ) : allowed ? (
        <SecretsBody />
      ) : null}
    </Page>
  );
}
