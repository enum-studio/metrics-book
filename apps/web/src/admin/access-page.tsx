import { useQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useState } from "react";
import { DataRow, DataTable } from "../shell/data-table";
import { Hint } from "../shell/hint";
import { Select } from "../shell/page";
import { EmptyState } from "../shell/states";
import { sentence } from "../shell/text";
import { meQuery } from "../shell/theme";
import { ApiError } from "../api/client";
import {
  actionRightsQuery,
  ASSIGNMENTS_READ,
  assignmentsQuery,
  pausesQuery,
  type Assignment,
  type Attributes,
} from "./access";
import {
  admits,
  ChangeRoles,
  GiveAccess,
  PersonTitle,
  RemoveAccess,
  Suspension,
  TestAddress,
} from "./access-forms";
import { ActionRightsList } from "./action-rights";
import { PausesList } from "./pauses";
import { AccessTabs, useAccessFilter } from "./access-tabs";
import { PEOPLE_READ, peopleQuery } from "./data";
import { ImpersonateButton, impersonates, useImpersonate } from "./impersonate";
import { shortDate } from "./ops/format";
import { entriesOf, hasAccess, STATUS_WORDS, type Entry } from "./people-list";
import { PersonPanel, StatusText, type Act } from "./person-panel";
import { useRoles } from "./roles";
import { AdminSearch, BUTTON, PRIMARY, Refused, Result, stamp } from "./ui";
import { extrasOf, isRight } from "./rights";
import type { PeopleShown } from "./url-state";

const route = getRouteApi("/shell/notree/administration/admin/access");

/** Who the list can hold. Someone refused, or left without a role, is no member. */
const SHOWN: readonly {
  show: PeopleShown | undefined;
  label: string;
  has: (entry: Entry) => boolean;
  empty: { title: string; text: string };
}[] = [
  {
    show: undefined,
    label: "Members",
    has: hasAccess,
    empty: {
      title: "Nobody has access yet",
      text: "Add the first person to give them access.",
    },
  },
  {
    show: "invited",
    label: "Invited",
    has: ({ status }) =>
      status === "invited" || status === "invitation_expired",
    empty: {
      title: "No open invitations",
      text: "Someone you add is listed here until they sign in.",
    },
  },
  {
    show: "suspended",
    label: "Suspended",
    has: ({ status }) => status === "suspended",
    empty: {
      title: "Nobody is suspended",
      text: "A suspended person keeps their roles and cannot sign in.",
    },
  },
  {
    show: "no-access",
    label: "No access",
    has: (entry) => !hasAccess(entry),
    empty: {
      title: "Nobody was refused",
      text: "Sign-ins that no rule lets in are listed here.",
    },
  },
];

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

/**
 * The cells every list shows for a set of roles: the roles people talk about,
 * the single rights beside them in words, and the team.
 */
function useAccessCells() {
  const { find, isTeam, hasTeams, nameOf, domainDatasets } = useRoles();
  const right = (name: string) => {
    const role = find(name);
    return role !== undefined && isRight(role) ? [role] : [];
  };
  return {
    head: ["Role", "On top of the role", ...(hasTeams ? ["Team"] : [])],
    cells: (
      roles: readonly string[],
      attributes: readonly Attributes[],
      offered: readonly string[] = [],
    ) => {
      const extras = extrasOf(roles.flatMap(right), attributes, domainDatasets);
      return [
        <span key="role" className="flex flex-col items-start gap-1">
          <Roles
            roles={roles.filter(
              (role) => !isTeam(role) && right(role).length === 0,
            )}
          />
          <Offered roles={offered} />
        </span>,
        extras,
        ...(hasTeams ? [roles.filter(isTeam).map(nameOf).join(", ")] : []),
      ];
    },
  };
}

/** The day is enough in a list; the minute is one hover away. */
function Day({ at }: { at: string | null | undefined }) {
  if (at == null) return <span className="text-ink-muted">Never</span>;
  const when = new Date(at);
  const day = shortDate(when.getTime());
  return (
    <time dateTime={at} title={`${stamp(at)} UTC`}>
      {isToday(when)
        ? "Today"
        : when.getUTCFullYear() === new Date().getUTCFullYear()
          ? day
          : `${day} ${String(when.getUTCFullYear())}`}
    </time>
  );
}

const DAY_MS = 86_400_000;
/** When they last signed in, or what stands in the way of it. */
function LastSignIn({ entry: { status, person, own } }: { entry: Entry }) {
  if (status === "active") return <Day at={person?.last_sign_in} />;
  if (status === "invited") {
    const ends = own.flatMap(({ state, expires_at }) =>
      state === "pending" && expires_at !== null
        ? [Date.parse(expires_at)]
        : [],
    );
    const left = Math.ceil((Math.max(...ends) - Date.now()) / DAY_MS);
    return (
      <span className="text-ink-secondary">
        Invited
        {Number.isFinite(left) &&
          `, ${String(left)} ${left === 1 ? "day" : "days"} left`}
      </span>
    );
  }
  return (
    <>
      <StatusText status={status} />
      {(status === "refused" || status === "no_access") &&
        person?.last_sign_in != null && (
          <span className="text-ink-secondary">
            , <Day at={person.last_sign_in} />
          </span>
        )}
    </>
  );
}

/** Today in words: it is what an admin looks for. */
const isToday = (when: Date) =>
  when.toISOString().slice(0, 10) === new Date().toISOString().slice(0, 10);

type Open = (email: string, opener: HTMLElement | null) => void;
function People({
  label,
  entries,
  attributesOf,
  impersonate,
  onOpen,
}: {
  label: string;
  entries: readonly Entry[];
  attributesOf: (entry: Entry) => readonly Attributes[];
  /** Each row ends in Impersonate. Nobody without access can be impersonated. */
  impersonate: boolean;
  onOpen: Open;
}) {
  const access = useAccessCells();
  const start = useImpersonate();
  return (
    <>
      <Refused error={start.error} />
      <DataTable
        label={label}
        head={[
          "Person",
          ...access.head,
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
              // Wide enough that a long right beside it does not break an address.
              <span
                key="person"
                className="flex flex-col items-start lg:min-w-52"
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
              ...access.cells(entry.roles, attributesOf(entry), entry.offered),
              <LastSignIn key="last" entry={entry} />,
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

function SignInRules({
  rules,
  onOpen,
}: {
  rules: readonly Assignment[];
  onOpen: (rule: Assignment) => void;
}) {
  const access = useAccessCells();
  return (
    <DataTable
      label="Sign-in rules"
      head={[
        "Who gets in",
        ...access.head,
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
            ...access.cells(rule.roles, [rule.attributes]),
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

export default function AccessPage() {
  const { tab, show } = route.useSearch();
  const [q, setQ] = useAccessFilter(tab);
  const navigate = route.useNavigate();
  const people = useQuery(peopleQuery);
  const rules = useQuery(assignmentsQuery);
  // The table asks much of the policies, so only its own tab reads it.
  const actions = useQuery({
    ...actionRightsQuery,
    ...(tab !== "actions" && { enabled: false }),
  });
  const pauses = useQuery({
    ...pausesQuery,
    ...(tab !== "apps" && { enabled: false }),
  });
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
  const matching = entries.filter((entry) => entryFound(typed, entry, nameOf));
  const lists = SHOWN.map((list) => ({
    ...list,
    entries: matching.filter(list.has),
  }));
  const listed = lists.find((list) => list.show === show);
  const signIn = shared.filter((rule) => ruleFound(typed, rule, nameOf));
  const held = [
    ...new Set([...live, ...entries].flatMap(({ roles }) => roles)),
  ].sort();
  const done = () => {
    setDoing(null);
  };
  const entryOf = (email: string) =>
    entries.find((entry) => entry.email === email);
  /** The live sign-in rules that let them in at their last sign-in. */
  const sharedOf = (entry: Entry) =>
    shared.filter(({ id }) =>
      entry.person?.assignments?.some((rule) => rule.id === id),
    );
  const opened = open === null ? undefined : entryOf(open.email);
  // Withdrawn or removed while their panel was open: it must not come back by
  // itself when the address does.
  // Only a refusal closes what is open. A background read that fails keeps the
  // data it had, and an open form keeps what was typed in it.
  const refused = [people.error, rules.error].some(
    (error) =>
      error instanceof ApiError &&
      (error.status === 401 || error.status === 403),
  );
  const canRead =
    people.data !== undefined && rules.data !== undefined && !refused;
  if (open !== null && (!canRead || opened === undefined)) setOpen(null);
  if (doing !== null && !canRead) setDoing(null);
  const onRules = tab === "rules";
  const onActions = tab === "actions";
  const actionCount = people.data?.actions;
  // A link to the tab stands also while the count is not in.
  const actionsTab =
    (actionCount ?? 0) > 0 || (onActions && actionCount === undefined);
  const onApps = tab === "apps";
  const appCount = people.data?.pausable;
  const appsTab = (appCount ?? 0) > 0 || (onApps && appCount === undefined);
  return (
    <div className="flex min-w-0 flex-col gap-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <h1 className="page-title">Access</h1>
          {/* One string: the Hint reads it out, which it cannot do with pieces. */}
          <Hint about="this page">
            {`Who can sign in and what they can do. Changes apply at once and go to the audit log.${onApps ? "" : " All times are UTC."}`}
          </Hint>
        </div>
        {/* Someone who may not read the page may not add to it either. */}
        {!onActions && !onApps && !people.isError && !rules.isError && (
          <button
            type="button"
            className={PRIMARY}
            disabled={!canRead}
            onClick={() => {
              setDoing({ kind: onRules ? "add-rule" : "add" });
            }}
          >
            {onRules ? "Add rule" : "Add person"}
          </button>
        )}
      </header>
      <AccessTabs
        tab={tab}
        counts={
          canRead
            ? {
                people: entries.filter(hasAccess).length,
                rules: shared.length,
              }
            : undefined
        }
        actions={actionsTab && !refused ? { count: actionCount } : undefined}
        apps={appsTab && !refused ? { count: appCount } : undefined}
      />
      {/* A refusal of the page is one of this tab too, whatever it read before. */}
      {onActions && !refused ? (
        <ActionRightsList query={actions} />
      ) : onApps && !refused ? (
        <PausesList query={pauses} />
      ) : (
        <Result query={people} what="people">
          {({ complete }) => (
            <Result query={rules} what="access">
              {({ complete: allRules }) => (
                <>
                  <div className="flex flex-wrap items-center gap-3">
                    <div className="w-full min-w-0 sm:w-72">
                      <AdminSearch
                        label={
                          onRules ? "Search sign-in rules" : "Search people"
                        }
                        placeholder={
                          onRules
                            ? "Find a domain or group"
                            : "Find a person or role"
                        }
                        value={q}
                        onChange={setQ}
                      />
                    </div>
                    {onRules ? (
                      // Where an address not in the list is answered: would a
                      // rule for its domain or group let it in?
                      <button
                        type="button"
                        className={BUTTON}
                        onClick={() => {
                          setDoing({ kind: "test-any" });
                        }}
                      >
                        Test an address
                      </button>
                    ) : (
                      <Select
                        aria-label="Who to show"
                        value={show ?? ""}
                        onChange={(event) => {
                          const next = SHOWN.find(
                            (each) => each.show === event.target.value,
                          )?.show;
                          void navigate({
                            search: (previous) => ({ ...previous, show: next }),
                            replace: true,
                          });
                        }}
                      >
                        {lists.map((list) => (
                          <option key={list.label} value={list.show ?? ""}>
                            {list.label} ({list.entries.length})
                          </option>
                        ))}
                      </Select>
                    )}
                  </div>
                  {onRules && signIn.length > 0 ? (
                    <SignInRules
                      rules={signIn}
                      onOpen={(rule) => {
                        setDoing({ kind: "change", rule });
                      }}
                    />
                  ) : !onRules &&
                    listed !== undefined &&
                    listed.entries.length > 0 ? (
                    <People
                      label={
                        listed.show === undefined ? "People" : listed.label
                      }
                      entries={listed.entries}
                      attributesOf={(entry) =>
                        [...entry.own, ...sharedOf(entry)]
                          // An open invitation limits nothing yet.
                          .filter(
                            ({ state }) =>
                              state === "active" || entry.status !== "active",
                          )
                          .map(({ attributes }) => attributes)
                      }
                      impersonate={
                        listed.show === undefined &&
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
                  ) : onRules ? (
                    <EmptyState title="Nobody gets in without an invitation">
                      Add a rule to let in everyone at a domain or in a group.
                    </EmptyState>
                  ) : (
                    <EmptyState title={listed?.empty.title ?? ""}>
                      {listed?.empty.text}
                    </EmptyState>
                  )}
                  {!complete && (
                    <p className="page-note">
                      Only the first {PEOPLE_READ.toLocaleString("en-GB")}{" "}
                      people, by email address, are listed and searched.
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
      )}
      {canRead && open !== null && opened !== undefined && (
        <PersonPanel
          entry={opened}
          shared={sharedOf(opened)}
          hasActions={actionCount !== 0}
          isSelf={opened.person?.id != null && opened.person.id === me?.id}
          opener={open.opener}
          onAct={setDoing}
          onClose={() => {
            setOpen(null);
          }}
        />
      )}
      {canRead && doing !== null && (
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
