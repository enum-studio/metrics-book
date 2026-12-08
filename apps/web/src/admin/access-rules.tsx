import { Select } from "../shell/page";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { sentence } from "../shell/text";
import {
  attributesOf,
  attributesText,
  changeAccess,
  expired,
  fieldOf,
  matcherOf,
  rolesOf,
  testAccess,
  type AccessChange,
  type AccessResult,
  type Assignment,
} from "./access";
import { BUTTON, PRIMARY, INPUT, Refused, stamp } from "./ui";
import { DataRow, DataTable } from "../shell/data-table";

/** After a change, the people and the rules are read again: the database decided. */
export function useChange(onDone?: (result: AccessResult) => void) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (change: AccessChange) => changeAccess(change),
    onSuccess: async (result) => {
      onDone?.(result);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["access"] }),
        queryClient.invalidateQueries({ queryKey: ["people"] }),
      ]);
    },
  });
}

const MATCHERS = [
  ["email", "Email address"],
  ["domain", "Domain"],
  ["idp_group", "Identity provider group"],
] as const;

/**
 * One form for every kind of rule, as `mb access assignments create` takes
 * them. An address nobody has signed in with yet becomes an invitation.
 */
export function GiveAccess({
  providers,
  roles,
}: {
  providers: readonly string[];
  roles: readonly string[];
}) {
  const id = useId();
  const [matcher, setMatcher] = useState<(typeof MATCHERS)[number][0]>("email");
  const [done, setDone] = useState<AccessResult | null>(null);
  const change = useChange(setDone);
  const submit = (form: FormData) => {
    const field = (name: string) => fieldOf(form, name);
    const value = field("value");
    setDone(null);
    change.mutate({
      kind: "create",
      ...(matcher === "email"
        ? { email: value }
        : matcher === "domain"
          ? { domain: value }
          : { idp_group: value }),
      provider: field("provider"),
      roles: rolesOf(field("roles")),
      attributes: {},
    });
  };
  return (
    <section aria-labelledby={`${id}-title`} className="flex flex-col gap-3">
      <h2 id={`${id}-title`} className="section-title">
        Give access
      </h2>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          submit(new FormData(event.currentTarget));
        }}
        className="grid gap-3 md:grid-cols-[auto_minmax(12rem,1fr)_minmax(8rem,12rem)_minmax(8rem,14rem)_auto] md:items-end"
      >
        <label className="flex flex-col gap-1">
          <span className="look-label text-label text-ink-secondary">
            Match
          </span>
          <Select
            className="w-full"
            value={matcher}
            onChange={(event) => {
              const next = MATCHERS.find(
                ([value]) => value === event.target.value,
              );
              if (next !== undefined) setMatcher(next[0]);
            }}
          >
            {MATCHERS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </Select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="look-label text-label text-ink-secondary">
            {MATCHERS.find(([value]) => value === matcher)?.[1]}
          </span>
          <input
            name="value"
            required
            className={INPUT}
            type={matcher === "email" ? "email" : "text"}
            autoComplete="off"
            placeholder={
              matcher === "email"
                ? "name@example.com"
                : matcher === "domain"
                  ? "example.com"
                  : "finance-team"
            }
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="look-label text-label text-ink-secondary">
            Sign-in provider
          </span>
          <input
            name="provider"
            required
            className={INPUT}
            list={`${id}-providers`}
            autoComplete="off"
            placeholder={providers[0] ?? "google"}
          />
          <datalist id={`${id}-providers`}>
            {providers.map((provider) => (
              <option key={provider} value={provider} />
            ))}
          </datalist>
        </label>
        <label className="flex flex-col gap-1">
          <span className="look-label text-label text-ink-secondary">
            Roles
          </span>
          <input
            name="roles"
            required
            className={INPUT}
            list={`${id}-roles`}
            autoComplete="off"
            placeholder="viewer"
          />
          <datalist id={`${id}-roles`}>
            {roles.map((role) => (
              <option key={role} value={role} />
            ))}
          </datalist>
        </label>
        <button
          type="submit"
          className={`${PRIMARY} justify-self-start`}
          disabled={change.isPending}
        >
          Add
        </button>
      </form>
      <Refused error={change.error} />
      {done?.assignment !== undefined && (
        <p role="status" className="max-w-(--measure) text-ink">
          {done.assignment.state === "pending" ? (
            <>
              Invited {done.assignment.email}. No email was sent: ask them to
              sign in at{" "}
              <a className="underline" href={done.sign_in_url}>
                {done.sign_in_url}
              </a>{" "}
              with {done.assignment.provider} before{" "}
              {stamp(done.assignment.expires_at)}.
            </>
          ) : (
            <>
              Added access for {matcherOf(done.assignment).value}:{" "}
              {done.assignment.roles.map(sentence).join(", ")}.
            </>
          )}
        </p>
      )}
    </section>
  );
}

/**
 * Revoke asks first. For a live address rule it says whether other rules
 * still give that address access, as `mb access test` would.
 */
function RevokeRule({ rule }: { rule: Assignment }) {
  const [asking, setAsking] = useState(false);
  const change = useChange();
  const others = useMutation({
    mutationFn: async (email: string) =>
      (await testAccess(email)).rules.filter(
        (other) =>
          other.assignment_id !== rule.id && other.outcome !== "no_match",
      ),
  });
  const what = rule.state === "pending" ? "invitation" : "rule";
  const name = `Revoke the ${what} for ${matcherOf(rule).value}`;
  const question =
    rule.state === "pending"
      ? `Revoke the invitation for ${rule.email ?? ""}? It stops working at once.`
      : rule.email === null
        ? "Revoke this rule? Everyone it admits loses its roles, unless another rule gives them."
        : others.data === undefined
          ? "Checking which other rules give this address access."
          : others.data.length === 0
            ? `Revoke this rule? No other rule gives ${rule.email} access, so they lose it at their next request.`
            : `Revoke this rule? Other rules still give ${rule.email} access: ${others.data
                .map(
                  (other) =>
                    `${Object.entries(other.matcher)
                      .filter(([key]) => key !== "provider")
                      .map(([, value]) => value)
                      .join(
                        " ",
                      )} (${other.roles.map(sentence).join(", ")}${other.outcome === "conditional" ? ", if its conditions hold" : ""})`,
                )
                .join("; ")}.`;
  return (
    <span className="flex flex-col items-start gap-2">
      {asking ? (
        <span className="flex flex-col items-start gap-2">
          <span className="max-w-(--measure) text-ink">{question}</span>
          <span className="flex flex-wrap gap-2">
            <button
              type="button"
              className={BUTTON}
              disabled={change.isPending || others.isPending}
              onClick={() => {
                setAsking(false);
                change.mutate({
                  kind: "revoke",
                  id: rule.id,
                  revision: rule.revision,
                });
              }}
            >
              Revoke {what}
            </button>
            <button
              type="button"
              className={BUTTON}
              onClick={() => {
                setAsking(false);
              }}
            >
              Cancel
            </button>
          </span>
        </span>
      ) : (
        <button
          type="button"
          className={BUTTON}
          aria-label={name}
          onClick={() => {
            setAsking(true);
            if (rule.state === "active" && rule.email !== null)
              others.mutate(rule.email);
          }}
        >
          Revoke
        </button>
      )}
      <Refused error={others.error ?? change.error} />
    </span>
  );
}

/** Pending invitations: who may still accept, by when, and a way to stop it. */
export function Invitations({ rules }: { rules: readonly Assignment[] }) {
  const pending = rules.filter((rule) => rule.state === "pending");
  return (
    <section aria-label="Invitations" className="flex flex-col gap-3">
      <h2 className="section-title">Invitations</h2>
      {pending.length === 0 ? (
        <p className="text-ink-secondary">No invitation is waiting.</p>
      ) : (
        <DataTable
          label="Invitations"
          head={["Email", "Sign-in provider", "Roles", "Expires", ""]}
        >
          {pending.map((rule) => (
            <DataRow
              key={rule.id}
              cells={[
                rule.email,
                rule.provider,
                rule.roles.map(sentence).join(", "),
                expired(rule) ? (
                  <span key="expires" className="text-warning">
                    Expired {stamp(rule.expires_at)}
                  </span>
                ) : (
                  stamp(rule.expires_at)
                ),
              ]}
              actions={<RevokeRule rule={rule} />}
            />
          ))}
        </DataTable>
      )}
    </section>
  );
}

/** Roles and attributes change together, at the revision shown. */
function EditRule({
  rule,
  onClose,
}: {
  rule: Assignment;
  onClose: () => void;
}) {
  const change = useChange(onClose);
  return (
    <form
      className="flex max-w-(--measure) flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        change.mutate({
          kind: "update",
          id: rule.id,
          revision: rule.revision,
          roles: rolesOf(fieldOf(form, "roles")),
          attributes: attributesOf(fieldOf(form, "attributes")),
        });
      }}
    >
      <label className="flex flex-col gap-1">
        <span className="look-label text-label text-ink-secondary">Roles</span>
        <input
          name="roles"
          className={INPUT}
          defaultValue={rule.roles.join(", ")}
        />
      </label>
      <label className="flex flex-col gap-1">
        <span className="look-label text-label text-ink-secondary">
          Attributes, one per line as name: value, value
        </span>
        <textarea
          name="attributes"
          rows={3}
          className={`${INPUT} py-1.5`}
          defaultValue={attributesText(rule.attributes)}
        />
      </label>
      <span className="flex flex-wrap gap-2">
        <button type="submit" className={PRIMARY} disabled={change.isPending}>
          Save
        </button>
        <button type="button" className={BUTTON} onClick={onClose}>
          Cancel
        </button>
      </span>
      <Refused error={change.error} />
    </form>
  );
}

function RuleRow({ rule }: { rule: Assignment }) {
  const [editing, setEditing] = useState(false);
  const matcher = matcherOf(rule);
  return (
    <DataRow
      cells={[
        <span key="matches">
          <span className="text-ink-secondary">{matcher.kind}:</span>{" "}
          {matcher.value}
        </span>,
        rule.provider,
        rule.roles.map(sentence).join(", "),
        Object.keys(rule.attributes).length === 0 ? (
          "None"
        ) : (
          <ul key="attributes">
            {Object.entries(rule.attributes).map(([name, values]) => (
              <li key={name}>
                {sentence(name)}: {values.join(", ") || "none"}
              </li>
            ))}
          </ul>
        ),
        stamp(rule.accepted_at ?? rule.created_at),
      ]}
      actions={
        <span className="flex flex-wrap items-start gap-2">
          {!editing && (
            <button
              type="button"
              className={BUTTON}
              aria-label={`Edit the rule for ${matcher.value}`}
              onClick={() => {
                setEditing(true);
              }}
            >
              Edit
            </button>
          )}
          <RevokeRule rule={rule} />
        </span>
      }
      detail={
        editing ? (
          <EditRule
            rule={rule}
            onClose={() => {
              setEditing(false);
            }}
          />
        ) : undefined
      }
    />
  );
}

/** The live rules: who they match, through which provider, and what they give. */
export function AccessRules({ rules }: { rules: readonly Assignment[] }) {
  const active = rules.filter((rule) => rule.state === "active");
  return (
    <section aria-label="Access rules" className="flex flex-col gap-3">
      <h2 className="section-title">Access rules</h2>
      {active.length === 0 ? (
        <p className="text-ink-secondary">
          No rule in the database gives anyone access yet.
        </p>
      ) : (
        <DataTable
          label="Access rules"
          head={[
            "Matches",
            "Sign-in provider",
            "Roles",
            "Attributes",
            "Since",
            "",
          ]}
        >
          {active.map((rule) => (
            <RuleRow key={rule.id} rule={rule} />
          ))}
        </DataTable>
      )}
    </section>
  );
}
