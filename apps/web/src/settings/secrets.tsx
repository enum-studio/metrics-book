import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useState } from "react";
import { AdminSearch } from "../admin/ui";
import { ApiError } from "../api/client";
import type { components } from "../api/schema";
import { firstSentence } from "../catalog/datasets-list";
import { matches } from "../catalog/list-filter";
import { ago } from "../pages/freshness";
import { DataGroup, DataRow, DataTable } from "../shell/data-table";
import { Hint } from "../shell/hint";
import { Select, TechnicalName } from "../shell/page";
import { EmptyState, ErrorState, Loading } from "../shell/states";
import { sentence } from "../shell/text";
import { meQuery } from "../shell/theme";
import { isSecretArea, SECRET_AREAS } from "./secret-areas";
import { alikeSecrets, secretTitle, type Alike } from "./secret-names";
import {
  LAST_FOUR_WHY,
  plural,
  ReplaceBy,
  SecretPanel,
  StateChip,
  stateIn,
  UsedBy,
  Words,
  type HintsOf,
  type Secret,
} from "./secret-panel";
import { secretHintsQuery, secretsQuery } from "./secrets-data";

// The Secrets page (docs/specs/2026-12-15-secrets-screen.md, S4 to S8). It
// shows names, states, dates and the last four characters the api allows, and
// never a value. What it reads lives in memory while the page is open. The
// address holds the chosen type alone: never a name, nor what was searched.

const route = getRouteApi("/shell/notree/settings/secrets");

type Reporter = components["schemas"]["SecretReporter"];
type Hints = components["schemas"]["SecretHints"]["hints"];

const NOT_ALLOWED = "You cannot open Secrets. Ask an admin for access.";
const NOTE =
  "What this workspace connects with: what is set, what uses it and when to replace it. Values are never shown here.";

const AREA_ORDER = Object.keys(SECRET_AREAS);
const areaName = (area: string) =>
  isSecretArea(area) ? SECRET_AREAS[area] : sentence(area);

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

/** A column's name with the (?) that explains its values. */
const explained = (label: string, why: string) => ({
  label,
  className: "whitespace-nowrap",
  heading: (
    <span className="inline-flex items-center gap-1">
      {label}
      <Hint about={label}>{why}</Hint>
    </span>
  ),
});
const REPLACE_BY = explained(
  "Replace by",
  "Counted from the day the value was set. Where only the day it was first seen is known, it may be older and due sooner.",
);
const LAST_FOUR = explained("Last four", LAST_FOUR_WHY);

const rowId = (name: string) => `secret-${name}`;

/** The state of the whole, and where it holds when the containers disagree. */
function Status({ secret }: { secret: Secret }) {
  const { containers, state } = secret;
  const same = containers.filter((held) => stateIn(secret, held) === state);
  return (
    <>
      <StateChip state={state} />
      {same.length > 0 && same.length < containers.length && (
        <span className="text-meta text-ink-muted">
          {` in ${same.map(({ container }) => container).join(", ")}`}
        </span>
      )}
    </>
  );
}

/** The first day one of its containers needs a new value. */
const soonest = (secret: Secret) =>
  secret.containers
    .filter(({ rotate_by }) => rotate_by !== null)
    .sort((a, b) => (a.rotate_by ?? "").localeCompare(b.rotate_by ?? ""))
    .at(0);

/**
 * Optional, and every container says it has none: it waits in its area's fold.
 * One that a container holds is in use, though the api calls it not set, and
 * one that a container has not reported may be.
 */
const unused = ({ state, containers }: Secret) =>
  state === "not_set" && containers.every((held) => held.state === "missing");

/** Once where the containers hold the same value. */
const lastFours = (hints: NonNullable<HintsOf>) =>
  [...new Set(hints.map(({ hint }) => `…${hint}`))].join(" ");

function SecretRow({
  secret,
  alike,
  hints,
  withHints,
  now,
  explain = false,
  onOpen,
}: {
  secret: Secret;
  alike: Alike | undefined;
  hints: HintsOf;
  withHints: boolean;
  now: number;
  /** Says under the name what it is for, in the first words of its description. */
  explain?: boolean;
  onOpen: () => void;
}) {
  const next = soonest(secret);
  return (
    <DataRow
      className="cursor-pointer"
      onSelect={onOpen}
      cells={[
        <span key="secret" className="block">
          <button
            type="button"
            id={rowId(secret.name)}
            className="row-link text-left [overflow-wrap:anywhere]"
          >
            {alike === undefined ? (
              secretTitle(secret.name)
            ) : (
              <span>
                {alike.part}{" "}
                <span className="font-normal text-ink-secondary">
                  {alike.rest}
                </span>
              </span>
            )}
          </button>
          <TechnicalName
            value={secret.name}
            className="block font-normal text-ink-muted"
          />
          {explain && secret.description !== "" && (
            <span className="line-clamp-2 text-meta font-normal text-ink-secondary">
              <Words text={firstSentence(secret.description)} />
            </span>
          )}
        </span>,
        <UsedBy key="used" secret={secret} />,
        <Status key="status" secret={secret} />,
        next && <ReplaceBy key="replace" held={next} now={now} />,
        ...(withHints
          ? [
              hints && hints.length > 0 && (
                <code key="hint" className="font-mono text-meta">
                  {lastFours(hints)}
                </code>
              ),
            ]
          : []),
      ]}
    />
  );
}

/**
 * Missing required ones first in their group, then as the project lists them.
 * Those that are alike stay together, where the first of them stands.
 */
function grouped(rows: readonly Secret[], alike: ReadonlyMap<string, Alike>) {
  const place = (area: string) => {
    const at = AREA_ORDER.indexOf(area);
    return at === -1 ? AREA_ORDER.length : at;
  };
  const missing = ({ state }: Secret) => state === "missing";
  return [...Map.groupBy(rows, ({ area }) => area)]
    .sort(([a], [b]) => place(a) - place(b))
    .map(([area, inArea]) => ({
      area,
      rows: [
        ...Map.groupBy(
          inArea,
          ({ name }) => alike.get(name)?.rest ?? `one ${name}`,
        ).values(),
      ]
        .map((some) => some.toSorted((a, b) => +missing(b) - +missing(a)))
        .sort((a, b) => +b.some(missing) - +a.some(missing))
        .flat(),
    }));
}

/** The closed row an area's unused optional secrets wait behind. */
function Fold({
  count,
  area,
  columns,
  open,
  onToggle,
}: {
  count: number;
  area: string;
  columns: number;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <DataRow
      className="cursor-pointer"
      onSelect={onToggle}
      fold={{
        open,
        label: `${plural(count, "optional secret", "optional secrets")} not in use in ${area}`,
        controls: undefined,
        toggle: onToggle,
      }}
      cells={[
        <span key="fold" className="font-normal text-ink-muted">
          {count} optional, not in use
        </span>,
        ...Array<null>(columns - 1).fill(null),
      ]}
    />
  );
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
  secrets,
}: {
  summary: components["schemas"]["SecretSummary"];
  secrets: readonly Secret[];
}) {
  // The api also counts as not set an optional one that only some containers hold.
  const inUse = secrets.filter(
    (secret) => secret.state === "not_set" && !unused(secret),
  ).length;
  const tiles = [
    ["Set", summary.set, ""],
    ["Missing", summary.missing, summary.missing > 0 ? "text-worse" : ""],
    ["Replace soon", summary.due, summary.due > 0 ? "text-warning" : ""],
    ...(summary.not_reported > 0
      ? ([["Not reported", summary.not_reported, ""]] as const)
      : []),
    ["Optional, not in use", summary.not_set - inUse, "text-ink-muted"],
  ] as const;
  return (
    <dl
      className={`kpi-tiles grid grid-cols-2 ${tiles.length > 4 ? "lg:grid-cols-5" : "lg:grid-cols-4"}`}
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

/** How old the reports are; which container said so is one hover away. */
function Reported({ list }: { list: components["schemas"]["SecretList"] }) {
  const { held_on_server } = list.summary;
  const oldest = list.containers
    .flatMap(({ reported_at }) => reported_at ?? [])
    .sort()
    .at(0);
  return (
    <p className="inline-flex items-center gap-1 text-meta text-ink-muted">
      {oldest === undefined ? "No report yet" : `Reported ${ago(oldest)}`}
      <Hint about="the reports">
        {[
          ...list.containers.map(({ container, reported_at }) =>
            reported_at === null
              ? `${container} has not reported.`
              : `${container} reported ${ago(reported_at)}.`,
          ),
          ...(held_on_server > 0
            ? [
                `${plural(held_on_server, "more is", "more are")} held on the server and not reported.`,
              ]
            : []),
        ].join(" ")}
      </Hint>
    </p>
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
  const { type } = route.useSearch();
  const navigate = route.useNavigate();
  // The search text and the open secret stay here: not in the address, not in storage.
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  // The areas whose fold a person opened or closed. A search opens the folds it
  // finds something in, so a new search text starts them afresh.
  const [folds, setFolds] = useState<ReadonlyMap<string, boolean>>(new Map());
  const now = Date.now();
  const { summary, secrets, not_shown } = list;
  const withHints = Object.values(hints).some((each) => each.length > 0);
  const openOnly = secrets.length === 0 && not_shown > 0;
  const alike = alikeSecrets(
    secrets
      .filter(({ origin }) => origin === "project")
      .map(({ name }) => name),
  );
  const counts = Map.groupBy(secrets, ({ area }) => area);
  const found = secrets.filter(
    (secret) =>
      (type === undefined || secret.area === type) &&
      matches(search, [
        secret.name,
        secretTitle(secret.name),
        secret.description,
        ...secret.used_by,
      ]),
  );
  const opened = secrets.find(({ name }) => name === open);
  // Gone from the list while its panel was open: it must not come back by itself.
  if (open !== null && opened === undefined) setOpen(null);
  const head = [
    "Secret",
    "Used by",
    "Status",
    REPLACE_BY,
    ...(withHints ? [LAST_FOUR] : []),
  ];
  const secretRow = (secret: Secret, explain = false) => (
    <SecretRow
      key={secret.name}
      secret={secret}
      alike={alike.get(secret.name)}
      hints={hints[secret.name]}
      withHints={withHints}
      now={now}
      explain={explain}
      onOpen={() => {
        setOpen(secret.name);
      }}
    />
  );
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
      <Counts summary={summary} secrets={secrets} />
      <div className="flex flex-wrap items-center justify-between gap-3">
        {!openOnly && (
          <div className="flex w-full min-w-0 flex-wrap items-center gap-2 sm:w-auto">
            <div className="w-full sm:w-72">
              <AdminSearch
                label="Find a secret"
                placeholder="Find a secret"
                value={search}
                onChange={(value) => {
                  setSearch(value);
                  setFolds(new Map());
                }}
              />
            </div>
            <Select
              aria-label="Type"
              className="w-full sm:w-56 *:[select]:h-9"
              value={type ?? ""}
              onChange={(event) => {
                const { value } = event.target;
                void navigate({
                  search: { type: isSecretArea(value) ? value : undefined },
                  replace: true,
                  resetScroll: false,
                });
              }}
            >
              <option value="">All types</option>
              {Object.entries(SECRET_AREAS)
                .filter(([area]) => counts.has(area) || area === type)
                .map(([area, label]) => (
                  <option key={area} value={area}>
                    {label} ({counts.get(area)?.length ?? 0})
                  </option>
                ))}
            </Select>
          </div>
        )}
        <Reported list={list} />
      </div>
      {openOnly ? (
        <p className="panel">
          You can see how many secrets there are, not which.
        </p>
      ) : (
        <>
          {found.length === 0 ? (
            <EmptyState title="No secret matches">
              Try another name, type or what uses it.
            </EmptyState>
          ) : (
            <DataTable
              label="Secrets"
              grouped
              columnWidths={["w-2/5"]}
              head={head}
            >
              {grouped(found, alike).map(({ area, rows }) => {
                const folded = rows.filter(unused);
                const shown = folds.get(area) ?? search.trim() !== "";
                return (
                  <DataGroup
                    key={area}
                    label={areaName(area)}
                    heading={
                      <>
                        {areaName(area)}{" "}
                        <span className="font-normal text-ink-muted">
                          {rows.length}
                        </span>
                      </>
                    }
                  >
                    {rows
                      .filter((secret) => !unused(secret))
                      .map((secret) => secretRow(secret))}
                    {folded.length > 0 && (
                      <Fold
                        count={folded.length}
                        area={areaName(area)}
                        columns={head.length}
                        open={shown}
                        onToggle={() => {
                          setFolds(new Map(folds).set(area, !shown));
                        }}
                      />
                    )}
                    {shown && folded.map((secret) => secretRow(secret, true))}
                  </DataGroup>
                );
              })}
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
        </>
      )}
      {opened !== undefined && (
        <SecretPanel
          secret={opened}
          alike={alike.get(opened.name)}
          hints={hints[opened.name]}
          reporting={new Set(list.containers.map(({ container }) => container))}
          opener={document.getElementById(rowId(opened.name))}
          now={now}
          onClose={() => {
            setOpen(null);
          }}
        />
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
    <div className="flex min-w-0 flex-col gap-5">
      <header className="grid min-w-0 gap-1">
        <div className="flex items-center gap-2">
          <h1 className="page-title">Secrets</h1>
          {allowed && <Hint about="this page">{NOTE}</Hint>}
        </div>
        {!me.isPending && !me.isError && !allowed && (
          <p className="max-w-(--measure) text-ink-secondary">{NOT_ALLOWED}</p>
        )}
      </header>
      {me.isPending ? (
        <Loading what="secrets" />
      ) : me.isError ? (
        <ErrorState error={me.error} />
      ) : allowed ? (
        <SecretsBody />
      ) : null}
    </div>
  );
}
