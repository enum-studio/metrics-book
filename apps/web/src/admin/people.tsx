// Ported from Power BI Metrics Book's admin/access/people-table.tsx.
import { api, read } from "../api/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, Link, useLocation } from "@tanstack/react-router";
import { useState } from "react";
import { EmptyState } from "../shell/states";
import { sentence } from "../shell/text";
import { meQuery } from "../shell/theme";
import { viewAs } from "../shell/viewing";
import {
  AccessRules,
  GiveAccess,
  Invitations,
  useChange,
} from "./access-rules";
import {
  ASSIGNMENTS_READ,
  assignmentsQuery,
  matcherOf,
  testAccess,
} from "./access";
import { PEOPLE_READ, peopleQuery, type Person } from "./data";
import {
  AdminSearch,
  BUTTON,
  PRIMARY,
  INPUT,
  Page,
  Refused,
  Result,
  stamp,
} from "./ui";
import { DataRow, DataTable } from "../shell/data-table";

/** A person matches when every word is in their email address or a role. */
const matches = (person: Person, q: string) => {
  const found = [
    person.email,
    person.title ?? "",
    ...person.roles.map(sentence),
  ]
    .join(" ")
    .toLowerCase();
  return q
    .toLowerCase()
    .split(/\s+/u)
    .every((word) => found.includes(word));
};

/** The rules that admitted the person at their last sign-in. */
function GivenBy({ person }: { person: Person }) {
  const given =
    person.assignments?.map((rule) => {
      const matcher = matcherOf(rule);
      return { key: rule.id, text: `${matcher.kind}: ${matcher.value}` };
    }) ??
    person.rule_matches.map(({ rule, matcher }) => ({
      key: String(rule),
      text:
        matcher === null
          ? "Rule has changed"
          : "email" in matcher
            ? `Email: ${matcher.email}`
            : "domain" in matcher
              ? `Domain: ${matcher.domain}`
              : `Group: ${matcher.idp_group} (${matcher.provider})`,
    }));
  if (given.length === 0) return "No matching rule";
  return (
    <ul>
      {given.map(({ key, text }) => (
        <li key={key}>{text}</li>
      ))}
    </ul>
  );
}

/** When the person last tried to sign in, and what that attempt was given. */
function LastSignIn({ person }: { person: Person }) {
  if (person.last_sign_in === null) return stamp(null);
  return (
    <>
      {stamp(person.last_sign_in)}
      {person.decision === "deny" && person.verified !== true ? (
        <>
          <p className="font-medium text-warning">
            Refused at sign-in, unverified
          </p>
          <p className="text-meta text-ink-muted">
            The email address was not verified, so this may not have been this
            person.
          </p>
        </>
      ) : (
        <p className="text-ink-secondary">
          {person.decision === "deny"
            ? "Refused at sign-in"
            : person.decision === "allow"
              ? "Allowed at sign-in"
              : "Decision not recorded"}
        </p>
      )}
    </>
  );
}

/**
 * What holds now, as the api decides it the way a sign-in would; never what
 * a past sign-in was given.
 */
function Status({ person }: { person: Person }) {
  if (person.suspended)
    return (
      <>
        <span className="font-medium text-worse">Suspended</span>
        <p className="text-meta text-ink-muted">
          Cannot sign in, whatever their rules give.
        </p>
      </>
    );
  if (person.access_now === "allow") return "Allowed now";
  if (person.access_now === "deny") return "Refused now";
  return (
    <>
      No account yet
      <p className="text-meta text-ink-muted">
        Check access tests their address against the rules.
      </p>
    </>
  );
}

/**
 * Suspending and unsuspending both ask first. A suspension needs a reason,
 * which the audit log keeps; it signs the person out at once. Unsuspending
 * lets them sign in again with whatever their rules give them now.
 */
function Suspension({
  person,
  id,
  onClose,
}: {
  person: Person;
  id: string;
  onClose: () => void;
}) {
  const [reason, setReason] = useState("");
  const change = useChange(onClose);
  const verb = person.suspended ? "Unsuspend" : "Suspend";
  return (
    <form
      className="flex flex-col items-start gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        change.mutate(
          person.suspended
            ? { kind: "unsuspend", person_id: id }
            : { kind: "suspend", person_id: id, reason: reason.trim() },
        );
      }}
    >
      <p className="max-w-(--measure) text-ink">
        {person.suspended
          ? `Unsuspend ${person.email}? They can sign in again at once, with the access their rules give. Their old sessions stay ended.`
          : `Suspend ${person.email}? They are signed out at once and cannot sign in until someone unsuspends them, whatever their rules give.`}
      </p>
      {!person.suspended && (
        <label className="flex w-full max-w-(--measure) flex-col gap-1">
          <span className="look-label text-label text-ink-secondary">
            Reason, kept in the audit log
          </span>
          <input
            required
            className={INPUT}
            value={reason}
            onChange={(event) => {
              setReason(event.target.value);
            }}
          />
        </label>
      )}
      <span className="flex flex-wrap gap-2">
        <button
          type="submit"
          className={PRIMARY}
          disabled={
            change.isPending || (!person.suspended && reason.trim() === "")
          }
        >
          {verb}
        </button>
        <button type="button" className={BUTTON} onClick={onClose}>
          Cancel
        </button>
      </span>
      <Refused error={change.error} />
    </form>
  );
}

/** What every rule gives this address now, as `mb access test` reports it. */
function AccessNow({ email }: { email: string }) {
  const tested = useQuery({
    queryKey: ["access", "test", email],
    queryFn: () => testAccess(email),
    // Each run writes an audit row and spends the api's 20 tests a minute, so
    // a focus or reconnect never asks again; granting access invalidates it.
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  if (tested.isPending)
    return <p className="text-ink-secondary">Checking access.</p>;
  if (tested.isError) return <Refused error={tested.error} />;
  const given = tested.data.rules.filter((rule) => rule.outcome !== "no_match");
  return (
    <div className="flex flex-col gap-1">
      <p>{tested.data.summary}</p>
      {given.length > 0 && (
        <ul>
          {given.map((rule) => (
            <li key={rule.assignment_id ?? rule.rule}>
              {Object.entries(rule.matcher)
                .map(([key, value]) => `${sentence(key)}: ${value}`)
                .join(", ")}
              : {rule.roles.map(sentence).join(", ")}
              {rule.outcome === "conditional" &&
                ` (if ${rule.requires.map(sentence).join(", ").toLowerCase()})`}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * Any address, a person or not, against the rules. The api answers; the
 * address stays in this component, not the link, because it is personal data.
 */
function WhoWouldGetIn() {
  const [typed, setTyped] = useState("");
  const [asked, setAsked] = useState("");
  return (
    <section
      aria-labelledby="would-get-in-title"
      className="flex flex-col gap-3"
    >
      <h2 id="would-get-in-title" className="section-title">
        Who would get in
      </h2>
      <form
        className="grid gap-3 md:grid-cols-[minmax(12rem,24rem)_auto] md:items-end"
        onSubmit={(event) => {
          event.preventDefault();
          setAsked(typed);
        }}
      >
        <label className="flex flex-col gap-1">
          <span className="look-label text-label text-ink-secondary">
            Email address to test
          </span>
          <input
            required
            className={INPUT}
            type="email"
            autoComplete="off"
            placeholder="name@example.com"
            value={typed}
            onChange={(event) => {
              setTyped(event.target.value);
            }}
          />
        </label>
        <button type="submit" className={`${PRIMARY} justify-self-start`}>
          Test address
        </button>
      </form>
      <div aria-live="polite" className="empty:sr-only">
        {asked !== "" && <AccessNow email={asked} />}
      </div>
    </section>
  );
}

export function PersonTitle({
  person,
  onClose,
}: {
  person: Pick<Person, "email" | "title">;
  onClose: () => void;
}) {
  const [title, setTitle] = useState(person.title ?? "");
  const client = useQueryClient();
  const change = useMutation({
    mutationFn: () =>
      read(
        api.PUT("/api/v1/admin/people/{email}/title", {
          params: { path: { email: person.email } },
          body: { title },
        }),
      ),
    onSuccess: async () => {
      await Promise.all([
        client.invalidateQueries(peopleQuery),
        client.invalidateQueries({ queryKey: ["metric-owners"] }),
      ]);
      onClose();
    },
  });
  return (
    <form
      className="flex flex-col items-start gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        change.mutate();
      }}
    >
      <label className="flex w-full max-w-(--measure) flex-col gap-1">
        <span className="look-label text-label text-ink-secondary">
          Title for {person.email}
        </span>
        <input
          className={INPUT}
          value={title}
          onChange={(event) => {
            setTitle(event.target.value);
          }}
        />
      </label>
      <span className="flex flex-wrap gap-2">
        <button className={PRIMARY} type="submit" disabled={change.isPending}>
          Save title
        </button>
        <button className={BUTTON} type="button" onClick={onClose}>
          Cancel
        </button>
      </span>
      <Refused error={change.error} />
    </form>
  );
}

function PersonRow({ person, own }: { person: Person; own: boolean }) {
  const [checking, setChecking] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [suspending, setSuspending] = useState(false);
  const view = useMutation({ mutationFn: viewAs });
  const id = person.id;
  const verb = person.suspended ? "Unsuspend" : "Suspend";
  return (
    <DataRow
      cells={[
        <span key="person">
          {person.email}
          {person.title && (
            <span className="block text-ink-secondary">{person.title}</span>
          )}
        </span>,
        person.roles.map(sentence).join(", ") || "No roles",
        <GivenBy key="given" person={person} />,
        <LastSignIn key="last" person={person} />,
        <Status key="status" person={person} />,
      ]}
      lead={4}
      actions={
        <>
          <span className="flex flex-wrap items-start gap-2">
            <button
              type="button"
              className={BUTTON}
              aria-expanded={editingTitle}
              aria-label={`Edit title for ${person.email}`}
              onClick={() => {
                setEditingTitle(!editingTitle);
              }}
            >
              Edit title
            </button>
            <button
              type="button"
              className={BUTTON}
              aria-expanded={checking}
              aria-label={`Check the access of ${person.email}`}
              onClick={() => {
                setChecking(!checking);
              }}
            >
              Check access
            </button>
            {/* The api refuses a suspended person as it does a missing one. */}
            {id !== null && !own && !person.suspended && (
              <button
                type="button"
                className={BUTTON}
                disabled={view.isPending}
                aria-label={`View as ${person.email}`}
                onClick={() => {
                  view.mutate(id);
                }}
              >
                View as
              </button>
            )}
            {id !== null && !own && (
              <button
                type="button"
                className={BUTTON}
                aria-expanded={suspending}
                aria-label={`${verb} ${person.email}`}
                onClick={() => {
                  setSuspending(!suspending);
                }}
              >
                {verb}
              </button>
            )}
          </span>
          <Refused error={view.error} />
        </>
      }
      detail={
        editingTitle || checking || (suspending && id !== null) ? (
          <div className="flex flex-col gap-4">
            {editingTitle && (
              <PersonTitle
                person={person}
                onClose={() => {
                  setEditingTitle(false);
                }}
              />
            )}
            {checking && <AccessNow email={person.email} />}
            {suspending && id !== null && (
              <Suspension
                person={person}
                id={id}
                onClose={() => {
                  setSuspending(false);
                }}
              />
            )}
          </div>
        ) : undefined
      }
    />
  );
}

const route = getRouteApi("/shell/notree/administration/admin/people");
export default function People() {
  const { q } = route.useSearch();
  const shownQuery = useLocation({
    select: ({ search }) => (typeof search.q === "string" ? search.q : ""),
  });
  const navigate = route.useNavigate();
  const query = useQuery(peopleQuery);
  const rules = useQuery(assignmentsQuery);
  const { data: me } = useQuery(meQuery);
  const live = rules.data?.assignments ?? [];
  const providers = [...new Set(live.map((rule) => rule.provider))].sort();
  const roles = [
    ...new Set([
      ...live.flatMap((rule) => rule.roles),
      ...(query.data?.people.flatMap((person) => person.roles) ?? []),
    ]),
  ].sort();
  return (
    <Page
      title="People"
      note="Changes apply at once and go to the audit log. All times are UTC."
    >
      <Link to="/admin/curation" className="link">
        Curate team homes
      </Link>
      <GiveAccess providers={providers} roles={roles} />
      <WhoWouldGetIn />
      <section aria-label="People" className="flex flex-col gap-3">
        <h2 className="section-title">Members</h2>
        <Result query={query} what="people">
          {({ people, complete }) => {
            const shown = people.filter((person) =>
              matches(person, (q ?? "").trim()),
            );
            return people.length === 0 ? (
              <EmptyState title="Nobody has signed in yet">
                People appear here after their first sign-in attempt.
              </EmptyState>
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <AdminSearch
                    label="Search people"
                    placeholder="Search by email address or role"
                    value={shownQuery}
                    onChange={(value) => {
                      void navigate({
                        search: { q: value || undefined },
                        replace: true,
                      });
                    }}
                  />
                  <p className="text-meta text-ink-secondary" role="status">
                    {shown.length} of {people.length} shown
                  </p>
                </div>
                {!complete && (
                  <p className="page-note">
                    Only the first {PEOPLE_READ.toLocaleString("en-GB")} people,
                    by email address, are listed and searched.
                  </p>
                )}
                {shown.length === 0 ? (
                  <EmptyState title="Nobody matches this search">
                    Try another email address or role.
                  </EmptyState>
                ) : (
                  <DataTable
                    label="People"
                    head={[
                      "Email",
                      "Roles",
                      "Given by",
                      "Last sign-in",
                      "Status",
                      "",
                    ]}
                  >
                    {shown.map((person) => (
                      <PersonRow
                        key={person.email}
                        person={person}
                        own={person.id === me?.id}
                      />
                    ))}
                  </DataTable>
                )}
              </>
            );
          }}
        </Result>
      </section>
      <Result query={rules} what="access rules">
        {({ assignments, complete }) => (
          <>
            <Invitations rules={assignments} />
            <AccessRules rules={assignments} />
            {!complete && (
              <p className="page-note">
                Only the first {ASSIGNMENTS_READ.toLocaleString("en-GB")} rules
                are shown.
              </p>
            )}
          </>
        )}
      </Result>
    </Page>
  );
}
