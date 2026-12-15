import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link, useLocation } from "@tanstack/react-router";
import { useState } from "react";
import { DataRow, DataTable } from "../shell/data-table";
import { Hint } from "../shell/hint";
import { EmptyState } from "../shell/states";
import { sentence } from "../shell/text";
import { meQuery } from "../shell/theme";
import { ASSIGNMENTS_READ, assignmentsQuery, type Assignment } from "./access";
import {
  admits,
  ChangeRoles,
  GiveAccess,
  PersonTitle,
  RemoveAccess,
  Suspension,
  TestAddress,
} from "./access-forms";
import { PEOPLE_READ, peopleQuery } from "./data";
import { ImpersonateButton, impersonates, useImpersonate } from "./impersonate";
import { shortDate } from "./ops/format";
import { entriesOf, hasAccess, STATUS_WORDS, type Entry } from "./people-list";
import { PersonPanel, StatusText, type Act } from "./person-panel";
import { useRoles } from "./roles";
import { AdminSearch, BUTTON, PRIMARY, Refused, Result, stamp } from "./ui";
import type { PeopleView } from "./url-state";

const route = getRouteApi("/shell/notree/administration/admin/people");

const VIEWS = [
  { view: undefined, label: "People" },
  { view: "no-access", label: "No access" },
  { view: "automatic", label: "Domains and groups" },
] as const satisfies readonly { view: PeopleView | undefined; label: string }[];

const EMPTY = {
  people: {
    title: "Nobody has access yet",
    text: "Add the first person to give them access.",
  },
  "no-access": {
    title: "Nobody was refused",
    text: "Sign-ins that no rule lets in are listed here.",
  },
  automatic: {
    title: "No domain or group gets in by itself",
    text: "Add a rule to let in everyone at a domain or in a group.",
  },
};

/** True when every word typed is somewhere in what the row shows. */
const found = (q: string, ...shown: (string | null | undefined)[]) => {
  const text = shown.join(" ").toLowerCase();
  return q
    .toLowerCase()
    .split(/\s+/u)
    .every((word) => text.includes(word));
};
type Name = (role: string) => string;
const entryFound = (
  q: string,
  { email, person, roles, offered, status }: Entry,
  nameOf: Name,
) =>
  found(
    q,
    email,
    person?.title,
    STATUS_WORDS[status],
    ...[...roles, ...offered].flatMap((role) => [role, nameOf(role)]),
  );
const ruleFound = (q: string, rule: Assignment, nameOf: Name) =>
  found(
    q,
    admits(rule),
    rule.provider,
    ...rule.roles.flatMap((role) => [role, nameOf(role)]),
  );

/** Three fit on one line; of more, two do beside the count of the rest. */
const ROLES_SHOWN = 3;
const CHIP =
  "inline-block max-w-full truncate rounded-full bg-sunken px-2 text-meta leading-5 text-ink";
function Roles({ roles }: { roles: readonly string[] }) {
  const { nameOf, meaning } = useRoles();
  if (roles.length === 0) return <span className="text-ink-muted">None</span>;
  const shown = roles.slice(
    0,
    roles.length > ROLES_SHOWN ? ROLES_SHOWN - 1 : ROLES_SHOWN,
  );
  const rest = roles.slice(shown.length);
  return (
    <span className="flex flex-wrap gap-1">
      {shown.map((role) => (
        <span key={role} className={CHIP} title={meaning(role)}>
          {nameOf(role)}
        </span>
      ))}
      {rest.length > 0 && (
        <span className={CHIP} title={rest.map(nameOf).join(", ")}>
          +{rest.length}
          <span className="sr-only">: {rest.map(nameOf).join(", ")}</span>
        </span>
      )}
    </span>
  );
}

/** Beside the roles they hold, the ones an open invitation would add. */
function Offered({ roles }: { roles: readonly string[] }) {
  const { nameOf } = useRoles();
  return (
    roles.length > 0 && (
      <span className="text-meta text-ink-secondary">
        Invited as {roles.map(nameOf).join(", ")}
      </span>
    )
  );
}

/** The day is enough in a list; the minute is one hover away. */
function Day({ at }: { at: string | null | undefined }) {
  if (at == null) return <span className="text-ink-muted">Never</span>;
  const when = new Date(at);
  const day = shortDate(when.getTime());
  return (
    <time dateTime={at} title={`${stamp(at)} UTC`}>
      {when.getUTCFullYear() === new Date().getUTCFullYear()
        ? day
        : `${day} ${String(when.getUTCFullYear())}`}
    </time>
  );
}

const WIDTHS = ["w-2/5"];

type Open = (email: string, opener: HTMLElement | null) => void;
function People({
  label,
  entries,
  impersonate,
  onOpen,
}: {
  label: string;
  entries: readonly Entry[];
  /** Each row ends in Impersonate. Nobody without access can be impersonated. */
  impersonate: boolean;
  onOpen: Open;
}) {
  const { isTeam, hasTeams } = useRoles();
  const start = useImpersonate();
  return (
    <>
      <Refused error={start.error} />
      <DataTable
        label={label}
        columnWidths={WIDTHS}
        head={[
          "Person",
          "Access",
          ...(hasTeams ? ["Team"] : []),
          { label: "Status", className: "whitespace-nowrap" },
          { label: "Last sign-in", className: "whitespace-nowrap" },
          ...(impersonate
            ? [
                {
                  label: "Impersonate",
                  // The buttons under it say it already.
                  heading: <span className="sr-only">Impersonate</span>,
                },
              ]
            : []),
        ]}
      >
        {entries.map((entry) => (
          <DataRow
            key={entry.email}
            className="cursor-pointer"
            onSelect={() => {
              const row = document.getElementById(`person-${entry.email}`);
              onOpen(entry.email, row);
            }}
            cells={[
              <span
                key="person"
                className="flex flex-wrap items-baseline gap-x-2"
              >
                <button
                  type="button"
                  id={`person-${entry.email}`}
                  className="row-link min-w-0 text-left [overflow-wrap:anywhere]"
                >
                  {entry.email}
                </button>
                {entry.person?.title != null && (
                  <span className="font-normal text-ink-secondary">
                    {entry.person.title}
                  </span>
                )}
              </span>,
              <span key="access" className="flex flex-col items-start gap-1">
                <Roles roles={entry.roles.filter((role) => !isTeam(role))} />
                <Offered roles={entry.offered} />
              </span>,
              ...(hasTeams
                ? [<Roles key="team" roles={entry.roles.filter(isTeam)} />]
                : []),
              <StatusText key="status" status={entry.status} />,
              entry.status === "unread" ? (
                <span key="last" className="text-ink-muted">
                  Not read
                </span>
              ) : (
                <Day key="last" at={entry.person?.last_sign_in} />
              ),
            ]}
            {...(impersonate && {
              actions: (
                <span className="row-action">
                  <ImpersonateButton entry={entry} start={start} />
                </span>
              ),
            })}
          />
        ))}
      </DataTable>
    </>
  );
}

function Automatic({
  rules,
  onOpen,
}: {
  rules: readonly Assignment[];
  onOpen: (rule: Assignment) => void;
}) {
  const { isTeam, hasTeams } = useRoles();
  return (
    <DataTable
      label="Domains and groups"
      columnWidths={WIDTHS}
      head={[
        "Who gets in",
        "Access",
        ...(hasTeams ? ["Team"] : []),
        "Signs in with",
        { label: "Since", className: "whitespace-nowrap" },
      ]}
    >
      {rules.map((rule) => (
        <DataRow
          key={rule.id}
          className="cursor-pointer"
          onSelect={() => {
            onOpen(rule);
          }}
          cells={[
            <button
              key="who"
              type="button"
              className="row-link text-left [overflow-wrap:anywhere]"
            >
              {admits(rule)}
            </button>,
            <Roles
              key="access"
              roles={rule.roles.filter((role) => !isTeam(role))}
            />,
            ...(hasTeams
              ? [<Roles key="team" roles={rule.roles.filter(isTeam)} />]
              : []),
            sentence(rule.provider),
            <Day key="since" at={rule.accepted_at ?? rule.created_at} />,
          ]}
        />
      ))}
    </DataTable>
  );
}

/** The providers in use, the most used first: the likely answer for the next person. */
function providersOf(rules: readonly Assignment[]) {
  const count = new Map<string, number>();
  for (const { provider } of rules)
    count.set(provider, (count.get(provider) ?? 0) + 1);
  return [...count]
    .sort(([a, n], [b, m]) => m - n || a.localeCompare(b))
    .map(([provider]) => provider);
}

type Doing = Act | { kind: "add" | "add-rule" | "test-any" };

export default function PeoplePage() {
  const { view } = route.useSearch();
  const q = useLocation({
    select: ({ search }) => (typeof search.q === "string" ? search.q : ""),
  });
  const navigate = route.useNavigate();
  const people = useQuery(peopleQuery);
  const rules = useQuery(assignmentsQuery);
  const { data: me } = useQuery(meQuery);
  // An address is personal data, so who is open stays out of the link.
  const [open, setOpen] = useState<{
    email: string;
    opener: HTMLElement | null;
  } | null>(null);
  const [doing, setDoing] = useState<Doing | null>(null);
  const live = (rules.data?.assignments ?? []).filter(
    ({ state }) => state !== "revoked",
  );
  const { nameOf } = useRoles();
  const entries = entriesOf(people.data?.people ?? [], live, {
    complete: people.data?.complete,
  });
  const shared = live.filter(({ email }) => email === null);
  const typed = q.trim();
  const shown = entries.filter((entry) => entryFound(typed, entry, nameOf));
  const inside = shown.filter(hasAccess);
  const outside = shown.filter((entry) => !hasAccess(entry));
  const listed = view === undefined ? inside : outside;
  const automatic = shared.filter((rule) => ruleFound(typed, rule, nameOf));
  const counts = [inside.length, outside.length, automatic.length];
  const held = [
    ...new Set([...live, ...entries].flatMap(({ roles }) => roles)),
  ].sort();
  const done = () => {
    setDoing(null);
  };
  const entryOf = (email: string) =>
    entries.find((entry) => entry.email === email);
  const opened = open === null ? undefined : entryOf(open.email);
  // Withdrawn or removed while their panel was open: it must not come back by
  // itself when the address does.
  if (
    open !== null &&
    opened === undefined &&
    people.isSuccess &&
    rules.isSuccess
  )
    setOpen(null);
  const adding = view === "automatic" ? "Add rule" : "Add person";
  return (
    <div className="flex min-w-0 flex-col gap-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <h1 className="page-title">People</h1>
          <Hint about="this page">
            Changes apply at once and go to the audit log. All times are UTC.
          </Hint>
        </div>
        <button
          type="button"
          className={PRIMARY}
          disabled={rules.isPending}
          onClick={() => {
            setDoing({ kind: view === "automatic" ? "add-rule" : "add" });
          }}
        >
          {adding}
        </button>
      </header>
      <Result query={people} what="people">
        {({ complete }) => (
          <Result query={rules} what="access">
            {({ complete: allRules }) => (
              <>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <nav
                    aria-label="People and rules"
                    className="mb-segmented max-w-full"
                  >
                    {VIEWS.map((choice, index) => (
                      <Link
                        key={choice.label}
                        from="/admin/people"
                        to="."
                        search={(previous) => ({
                          ...previous,
                          view: choice.view,
                        })}
                        replace
                        resetScroll={false}
                        activeOptions={{ explicitUndefined: true }}
                        activeProps={{}}
                        aria-current={view === choice.view ? "page" : undefined}
                      >
                        {choice.label}
                        <span className="ml-1.5 font-normal text-ink-muted tabular-nums">
                          {counts[index]}
                        </span>
                      </Link>
                    ))}
                  </nav>
                  <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
                    {/* Where an address not in the list is answered: would a
                      rule for its domain or group let it in? */}
                    {view === "automatic" && (
                      <button
                        type="button"
                        className={BUTTON}
                        onClick={() => {
                          setDoing({ kind: "test-any" });
                        }}
                      >
                        Test an address
                      </button>
                    )}
                    <div className="min-w-0 flex-1 sm:w-72 sm:flex-none">
                      <AdminSearch
                        label="Search people"
                        placeholder="Search"
                        value={q}
                        onChange={(value) => {
                          void navigate({
                            search: (previous) => ({
                              ...previous,
                              q: value || undefined,
                            }),
                            replace: true,
                          });
                        }}
                      />
                    </div>
                  </div>
                </div>
                {view === "automatic" && automatic.length > 0 ? (
                  <Automatic
                    rules={automatic}
                    onOpen={(rule) => {
                      setDoing({ kind: "change", rule });
                    }}
                  />
                ) : view !== "automatic" && listed.length > 0 ? (
                  <People
                    label={view === undefined ? "People" : "No access"}
                    entries={listed}
                    impersonate={
                      view === undefined &&
                      impersonates(people.data?.people ?? [])
                    }
                    onOpen={(email, opener) => {
                      setOpen({ email, opener });
                    }}
                  />
                ) : typed !== "" ? (
                  <EmptyState title="Nothing matches this search">
                    Try another address, role or status.
                  </EmptyState>
                ) : (
                  <EmptyState title={EMPTY[view ?? "people"].title}>
                    {EMPTY[view ?? "people"].text}
                  </EmptyState>
                )}
                {!complete && (
                  <p className="page-note">
                    Only the first {PEOPLE_READ.toLocaleString("en-GB")} people,
                    by email address, are listed and searched.
                  </p>
                )}
                {!allRules && (
                  <p className="page-note">
                    Only the first {ASSIGNMENTS_READ.toLocaleString("en-GB")}{" "}
                    rules are listed and searched.
                  </p>
                )}
              </>
            )}
          </Result>
        )}
      </Result>
      {open !== null && opened !== undefined && (
        <PersonPanel
          entry={opened}
          shared={shared.filter(({ id }) =>
            opened.person?.assignments?.some((rule) => rule.id === id),
          )}
          isSelf={opened.person?.id != null && opened.person.id === me?.id}
          opener={open.opener}
          onAct={setDoing}
          onClose={() => {
            setOpen(null);
          }}
        />
      )}
      {doing !== null && (
        <Doings
          doing={doing}
          entry={"email" in doing ? entryOf(doing.email) : undefined}
          providers={providersOf(live)}
          held={held}
          onRemove={(rule) => {
            setDoing({ kind: "remove", rule });
          }}
          onClose={done}
        />
      )}
    </div>
  );
}

/** The one modal that is open. */
function Doings({
  doing,
  entry,
  providers,
  held,
  onRemove,
  onClose,
}: {
  doing: Doing;
  entry: Entry | undefined;
  providers: readonly string[];
  held: readonly string[];
  onRemove: (rule: Assignment) => void;
  onClose: () => void;
}) {
  const person = entry?.person;
  switch (doing.kind) {
    case "add":
    case "add-rule":
    case "give":
      return (
        <GiveAccess
          kind={doing.kind === "add-rule" ? "rule" : "person"}
          {...("email" in doing && { email: doing.email })}
          {...("from" in doing &&
            doing.from !== undefined && { from: doing.from })}
          providers={providers}
          held={held}
          onClose={onClose}
        />
      );
    case "change":
      return (
        <ChangeRoles
          rule={doing.rule}
          held={held}
          {...(doing.rule.email === null && {
            onRemove: () => {
              onRemove(doing.rule);
            },
          })}
          onClose={onClose}
        />
      );
    case "remove":
      return <RemoveAccess rule={doing.rule} onClose={onClose} />;
    case "test":
      return <TestAddress email={doing.email} onClose={onClose} />;
    case "test-any":
      return <TestAddress onClose={onClose} />;
    case "title":
      return person === undefined ? null : (
        <PersonTitle person={person} onClose={onClose} />
      );
    case "suspension":
      return person?.id == null ? null : (
        <Suspension person={person} id={person.id} onClose={onClose} />
      );
  }
}
