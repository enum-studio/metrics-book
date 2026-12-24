import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api, ApiError, read } from "../api/client";
import { CopyValue, Select } from "../shell/page";
import { sentence } from "../shell/text";
import {
  attributesOf,
  attributesText,
  changeAccess,
  matcherOf,
  previewAccess,
  testAccess,
  type AccessChange,
  type AccessResult,
  type Assignment,
} from "./access";
import { peopleQuery, type Person } from "./data";
import {
  mayBeSensitive,
  refusedStop,
  stopFor,
  unchecked,
  useQuestion,
  type Stop,
  type Subject,
} from "./gain";
import { Labelled, Modal } from "./modal";
import { RolePicker, useRoles } from "./roles";
import { BUTTON, INPUT, Refused, stamp } from "./ui";

/** A rule's attributes, each as it is stored unless its line was changed. */
const edited = (rule: Assignment | undefined, text: string) =>
  attributesOf(text, rule?.attributes);

const BEFORE_REMOVAL = "test-before-removal";

/** Whom a change is about: its rule as it was, else what a new one names. */
const subjectOf = (asked: AccessChange, known?: Subject): Subject =>
  known ??
  (asked.kind === "create"
    ? {
        email: asked.email ?? null,
        domain: asked.domain ?? null,
        idp_group: asked.idp_group ?? null,
        roles: [],
      }
    : { email: null, domain: null, idp_group: null, roles: [] });

/**
 * One change of access, from the press that confirms it. Where it may give
 * somebody a sensitive permission the api is asked first, and `step` shows what
 * it opens before it is made, in the form's place. Removing and suspending
 * never ask.
 *
 * After a change, the people and the rules are read again: the database
 * decided. After a refusal too, since a stale revision stays stale until then.
 * `onDone` runs only while the form is still open, so a late answer closes no
 * form opened after it, and a late preview makes no change.
 */
function useChange(
  onDone: (result: AccessResult) => void,
  /** The rule or person changed, where the change itself names none. */
  known?: Subject,
) {
  const queryClient = useQueryClient();
  const [unread, setUnread] = useState<Error | null>(null);
  const [stop, setStop] = useState<Stop | null>(null);
  const readAgain = () => {
    void queryClient.invalidateQueries({
      queryKey: ["access"],
      // Each test writes an audit row; the next removal asks its own.
      predicate: ({ queryKey }) => queryKey[1] !== BEFORE_REMOVAL,
    });
    void queryClient.invalidateQueries({ queryKey: ["people"] });
  };
  const change = useMutation({
    mutationFn: async (asked: AccessChange) => {
      try {
        return await changeAccess(asked);
      } catch (error) {
        if (error instanceof ApiError && error.kind === "access.sensitive_self")
          setStop(await refusedStop(asked, subjectOf(asked, known), error));
        throw error;
      }
    },
    onSettled: readAgain,
  });
  const check = useMutation({
    mutationKey: ["access", "preview"],
    mutationFn: async (asked: AccessChange) => {
      try {
        return await previewAccess(asked);
      } catch (error) {
        if (!(await mayBeSensitive(queryClient))) return null;
        throw unchecked(error);
      }
    },
    onError: readAgain,
  });
  const make = (asked: AccessChange) => {
    change.mutate(asked, { onSuccess: onDone });
  };
  const ask = (asked: AccessChange) => {
    change.reset();
    if (asked.kind === "revoke" || asked.kind === "suspend") {
      make(asked);
      return;
    }
    check.mutate(asked, {
      onSuccess: (preview) => {
        const found =
          preview && stopFor(asked, subjectOf(asked, known), preview);
        if (found === null) make(asked);
        else setStop(found);
      },
    });
  };
  const step = useQuestion(
    stop,
    () => {
      if (stop !== null) make(stop.asked);
    },
    () => {
      change.reset();
      setStop(null);
    },
  );
  return {
    isPending: check.isPending || change.isPending,
    isChecking: check.isPending,
    // Who can make it instead says what a refusal to its maker would.
    error:
      stop !== null && stop.could !== null
        ? null
        : (unread ?? check.error ?? change.error),
    /** `read` makes the change of what was typed, or throws the sentence that refuses it. */
    mutateTyped: (read: () => AccessChange) => {
      let asked;
      try {
        asked = read();
      } catch (error) {
        setUnread(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      setUnread(null);
      ask(asked);
    },
    mutate: ask,
    /** What stands between the press and the change, for the form's modal. */
    step,
  };
}

/** Who a rule lets in, in words. */
export const admits = (rule: Parameters<typeof matcherOf>[0]) => {
  const { kind, value } = matcherOf(rule);
  return kind === "Email"
    ? value
    : kind === "Domain"
      ? `Everyone at ${value}`
      : `Group ${value}`;
};

const MATCHERS = {
  email: {
    label: "Email address",
    placeholder: "name@example.com",
    type: "email",
  },
  domain: { label: "Domain", placeholder: "example.com", type: "text" },
  idp_group: { label: "Group", placeholder: "finance-team", type: "text" },
} as const;
type Matcher = keyof typeof MATCHERS;

/** What the api saved and says will not do what it looks like it does. */
function Warnings({ said }: { said: readonly string[] | undefined }) {
  return said?.map((each) => (
    <p key={each} role="status" className="text-worse">
      {each}
    </p>
  ));
}

/**
 * Gives one address access, or everyone at a domain or in a group of the
 * identity provider. An address nobody has signed in with yet becomes an
 * invitation, whose link the admin passes on: no email is sent.
 */
export function GiveAccess({
  kind,
  email = "",
  from,
  providers,
  held,
  onClose,
}: {
  kind: "person" | "rule";
  /** The address to start from, for someone already on the page. */
  email?: string;
  /** An invitation that ran out, to send again as it was. */
  from?: Assignment;
  /** Sign-in providers in use, the most used first. */
  providers: readonly string[];
  held: readonly string[];
  onClose: () => void;
}) {
  const id = useId();
  const [matcher, setMatcher] = useState<Matcher>(
    kind === "person" ? "email" : "domain",
  );
  const [value, setValue] = useState(email);
  // For someone already here, the most used provider may be the wrong one, and
  // an invitation for another than theirs gives them nothing.
  const [provider, setProvider] = useState(
    from?.provider ?? (email === "" ? (providers[0] ?? "") : ""),
  );
  const [roles, setRoles] = useState<string[]>(from?.roles ?? []);
  const [attributes, setAttributes] = useState(
    attributesText(from?.attributes ?? {}),
  );
  const [done, setDone] = useState<AccessResult | null>(null);
  const change = useChange(setDone);
  const { nameOf } = useRoles();
  const added = done?.assignment;
  if (done !== null && added !== undefined)
    return added.state === "pending" ? (
      <Modal title={`${added.email ?? ""} is invited`} onClose={onClose}>
        <p role="status">
          No email was sent. Send them this link and ask them to sign in with{" "}
          {sentence(added.provider)} before {stamp(added.expires_at)}.
        </p>
        <CopyValue
          label="Sign-in link"
          value={done.sign_in_url ?? ""}
          showLabel={false}
        />
        <Warnings said={done.warnings} />
      </Modal>
    ) : (
      <Modal title="Access added" onClose={onClose}>
        <p role="status">
          {admits(added)} now gets {added.roles.map(nameOf).join(", ")}.
        </p>
        <Warnings said={done.warnings} />
      </Modal>
    );
  const field = MATCHERS[matcher];
  return (
    <Modal
      step={change.step}
      title={kind === "person" ? "Add person" : "Add rule"}
      submit={kind === "person" ? "Add person" : "Add rule"}
      pending={change.isPending}
      checking={change.isChecking}
      disabled={roles.length === 0}
      error={change.error}
      onClose={onClose}
      onSubmit={() => {
        change.mutateTyped(() => ({
          kind: "create",
          ...(matcher === "email"
            ? { email: value.trim() }
            : matcher === "domain"
              ? { domain: value.trim() }
              : { idp_group: value.trim() }),
          provider: provider.trim(),
          roles,
          attributes: edited(from, attributes),
        }));
      }}
    >
      {kind === "rule" && (
        <Labelled label="Let in">
          <Select
            className="w-full"
            data-first
            value={matcher}
            onChange={(event) => {
              setMatcher(
                event.target.value === "domain" ? "domain" : "idp_group",
              );
            }}
          >
            <option value="domain">Everyone at a domain</option>
            <option value="idp_group">A group from the sign-in provider</option>
          </Select>
        </Labelled>
      )}
      <Labelled label={field.label}>
        <input
          required
          className={INPUT}
          type={field.type}
          data-first={kind === "person" ? "" : undefined}
          autoComplete="off"
          placeholder={field.placeholder}
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
          }}
        />
      </Labelled>
      <Labelled label="Signs in with">
        <input
          required
          className={INPUT}
          list={`${id}-providers`}
          autoComplete="off"
          placeholder="google"
          value={provider}
          onChange={(event) => {
            setProvider(event.target.value);
          }}
        />
        <datalist id={`${id}-providers`}>
          {providers.map((name) => (
            <option key={name} value={name} />
          ))}
        </datalist>
      </Labelled>
      <RolePicker chosen={roles} held={held} onChange={setRoles} />
      {from !== undefined && Object.keys(from.attributes).length > 0 && (
        <Attributes value={attributes} onChange={setAttributes} />
      )}
    </Modal>
  );
}

function Attributes({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  // Open for a rule that has some, and left as it is while they are edited.
  const [open] = useState(value !== "");
  return (
    <details open={open || undefined}>
      <summary className="cursor-pointer text-ink-secondary">
        Attributes
      </summary>
      <div className="mt-2">
        <Labelled label="One per line, as name: value, value or name = number">
          <textarea
            rows={3}
            className={`${INPUT} py-1.5`}
            value={value}
            onChange={(event) => {
              onChange(event.target.value);
            }}
          />
        </Labelled>
      </div>
    </details>
  );
}

/** A rule counts only for a sign-in with its own provider. */
function SignsInWith({ rule }: { rule: Assignment }) {
  return (
    <p className="text-ink-secondary">
      Signs in with {sentence(rule.provider)}
    </p>
  );
}

/**
 * Roles and attributes of one rule or open invitation change together, at the
 * revision that was on screen when the form opened: a change made by someone
 * else meanwhile is refused, not overwritten.
 */
export function ChangeRoles({
  rule: current,
  held,
  onRemove,
  onClose,
}: {
  rule: Assignment;
  held: readonly string[];
  /** Where nothing else offers it, the way to remove the rule. */
  onRemove?: () => void;
  onClose: () => void;
}) {
  const [rule] = useState(current);
  const [roles, setRoles] = useState<string[]>(rule.roles);
  const [attributes, setAttributes] = useState(attributesText(rule.attributes));
  // A change that was saved with a warning stays open until it is read.
  const [warned, setWarned] = useState<readonly string[]>();
  const change = useChange((result) => {
    if (result.warnings === undefined) onClose();
    else setWarned(result.warnings);
  }, rule);
  if (warned !== undefined)
    return (
      <Modal title="Saved" onClose={onClose}>
        <Warnings said={warned} />
      </Modal>
    );
  return (
    <Modal
      step={change.step}
      title={
        rule.email === null ? admits(rule) : `Change access of ${rule.email}`
      }
      submit="Save"
      pending={change.isPending}
      checking={change.isChecking}
      disabled={roles.length === 0}
      error={change.error}
      onClose={onClose}
      onSubmit={() => {
        change.mutateTyped(() => ({
          kind: "update",
          id: rule.id,
          revision: rule.revision,
          roles,
          attributes: edited(rule, attributes),
        }));
      }}
      {...(onRemove !== undefined && {
        aside: (
          <button
            type="button"
            className={`${BUTTON} destructive`}
            onClick={onRemove}
          >
            Remove rule
          </button>
        ),
      })}
    >
      <SignsInWith rule={rule} />
      <RolePicker chosen={roles} held={held} onChange={setRoles} />
      <Attributes value={attributes} onChange={setAttributes} />
    </Modal>
  );
}

/**
 * Removing asks first. For a live rule on one address it says whether other
 * rules still give that address access, and waits for that answer.
 */
export function RemoveAccess({
  rule: current,
  onClose,
}: {
  rule: Assignment;
  onClose: () => void;
}) {
  const [rule] = useState(current);
  const change = useChange(onClose);
  const { nameOf } = useRoles();
  const address = rule.state === "active" ? rule.email : null;
  // Asked afresh each time this opens: an answer from minutes ago may name a
  // rule that is gone, and this one decides what the admin does.
  const others = useQuery({
    queryKey: ["access", BEFORE_REMOVAL, address],
    queryFn: () => testAccess(address ?? ""),
    enabled: address !== null,
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const left = (others.isFetching ? undefined : others.data)?.rules.filter(
    (other) => other.assignment_id !== rule.id && other.outcome !== "no_match",
  );
  const invitation = rule.state === "pending";
  return (
    <Modal
      step={change.step}
      title={
        invitation
          ? `Withdraw the invitation for ${rule.email ?? ""}?`
          : rule.email === null
            ? `Remove the rule for ${admits(rule)}?`
            : `Remove the access of ${rule.email}?`
      }
      submit={
        invitation
          ? "Withdraw invitation"
          : rule.email === null
            ? "Remove rule"
            : "Remove access"
      }
      destructive
      pending={change.isPending}
      // Also while the browser is offline and the question waits.
      disabled={address !== null && left === undefined && !others.isError}
      error={change.error ?? others.error}
      onClose={onClose}
      onSubmit={() => {
        change.mutate({ kind: "revoke", id: rule.id, revision: rule.revision });
      }}
    >
      <SignsInWith rule={rule} />
      {invitation ? (
        <p>The link stops working at once.</p>
      ) : address === null ? (
        <p>
          Everyone it lets in loses {rule.roles.map(nameOf).join(", ")}, unless
          another rule gives it.
        </p>
      ) : left === undefined ? (
        !others.isError && (
          <p className="text-ink-secondary">
            Checking which other rules let them in.
          </p>
        )
      ) : left.length === 0 ? (
        <p>No other rule lets them in, so they lose access at once.</p>
      ) : (
        <>
          <p>
            These rules may still let them in, if what each one needs is met:
          </p>
          <Given rules={left} />
        </>
      )}
    </Modal>
  );
}

/** What a rule asks of a sign-in, in words. */
const NEEDS: Readonly<Record<string, (value: string) => string>> = {
  provider: (value) => `sign-in with ${sentence(value)}`,
  email_verified: () => "a verified email",
  domain_verified: () => "a verified domain",
  idp_group: (value) => `the group ${value}`,
};
const needOf = (requirement: string) => {
  const at = requirement.indexOf(":");
  const name = at < 0 ? requirement : requirement.slice(0, at);
  return NEEDS[name]?.(requirement.slice(at + 1)) ?? requirement;
};

type Tested = Awaited<ReturnType<typeof testAccess>>["rules"];
function Given({ rules }: { rules: Tested }) {
  const { nameOf } = useRoles();
  return (
    <ul className="flex flex-col gap-2">
      {rules.map((rule) => (
        <li key={rule.assignment_id ?? rule.rule}>
          <span className="block font-medium text-ink [overflow-wrap:anywhere]">
            {admits({
              email: rule.matcher.email ?? null,
              domain: rule.matcher.domain ?? null,
              idp_group: rule.matcher.idp_group ?? null,
            })}
          </span>
          <span className="block text-ink-secondary">
            {rule.roles.map(nameOf).join(", ")}
            {rule.outcome === "conditional" &&
              rule.requires.length > 0 &&
              `, needs ${rule.requires.map(needOf).join(" and ")}`}
          </span>
        </li>
      ))}
    </ul>
  );
}

// Each run writes an audit row and spends the api's 20 tests a minute, so a
// focus or reconnect never asks again; a change of access invalidates it.
const ASKED_ONCE = {
  staleTime: 5 * 60_000,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
} as const;

/**
 * An address of plain letters only. For any other the api may answer that no
 * provider can verify it, whatever rules fit, and that must be read first.
 */
const PLAIN = /^[\x20-\x7e]+$/u;

/** What every rule gives this address now, decided by the api. */
function AccessNow({ email }: { email: string }) {
  const tested = useQuery({
    queryKey: ["access", "test", email],
    queryFn: () => testAccess(email),
    ...ASKED_ONCE,
  });
  if (tested.isPending)
    return <p className="text-ink-secondary">Checking access.</p>;
  if (tested.isError) return <Refused error={tested.error} />;
  const given = tested.data.rules.filter((rule) => rule.outcome !== "no_match");
  return (
    <div className="flex flex-col gap-3">
      <p>
        {given.length > 0 && PLAIN.test(email)
          ? "Rules that fit this address, and what each one needs:"
          : tested.data.summary}
      </p>
      {given.length > 0 && <Given rules={given} />}
    </div>
  );
}

/**
 * Any address, a person or not, against the rules. The address stays in this
 * component, not the link, because it is personal data.
 */
export function TestAddress({
  email = "",
  onClose,
}: {
  email?: string;
  onClose: () => void;
}) {
  const [typed, setTyped] = useState(email);
  const [asked, setAsked] = useState(email);
  return (
    <Modal
      title={email === "" ? "Test an address" : "Check access"}
      {...(email === "" ? { submit: "Test" } : {})}
      onSubmit={() => {
        setAsked(typed.trim());
      }}
      onClose={onClose}
    >
      {email === "" ? (
        <Labelled label="Email address">
          <input
            required
            className={INPUT}
            type="email"
            data-first
            autoComplete="off"
            placeholder="name@example.com"
            value={typed}
            onChange={(event) => {
              setTyped(event.target.value);
            }}
          />
        </Labelled>
      ) : (
        <p className="font-medium text-ink [overflow-wrap:anywhere]">{email}</p>
      )}
      <div aria-live="polite" className="empty:sr-only">
        {asked !== "" && <AccessNow email={asked} />}
      </div>
    </Modal>
  );
}

/**
 * Suspending and unsuspending both ask first. A suspension needs a reason,
 * which the audit log keeps; it signs the person out at once. Unsuspending
 * lets them sign in again with whatever their rules give them now.
 */
export function Suspension({
  person: current,
  id,
  onClose,
}: {
  person: Person;
  id: string;
  onClose: () => void;
}) {
  // The question stays as asked while the list behind it is read again.
  const [person] = useState(current);
  const [reason, setReason] = useState("");
  const change = useChange(onClose, {
    email: person.email,
    domain: null,
    idp_group: null,
    roles: [],
  });
  const verb = person.suspended ? "Unsuspend" : "Suspend";
  return (
    <Modal
      step={change.step}
      title={`${verb} ${person.email}?`}
      submit={verb}
      destructive={!person.suspended}
      pending={change.isPending}
      checking={change.isChecking}
      disabled={!person.suspended && reason.trim() === ""}
      error={change.error}
      onClose={onClose}
      onSubmit={() => {
        change.mutate(
          person.suspended
            ? { kind: "unsuspend", person_id: id }
            : { kind: "suspend", person_id: id, reason: reason.trim() },
        );
      }}
    >
      <p>
        {person.suspended
          ? "They can sign in again at once, with the access their rules give. Their old sessions stay ended."
          : "They are signed out at once and cannot sign in until someone unsuspends them, whatever their rules give."}
      </p>
      {!person.suspended && (
        <Labelled label="Reason, kept in the audit log">
          <input
            required
            data-first
            className={INPUT}
            value={reason}
            onChange={(event) => {
              setReason(event.target.value);
            }}
          />
        </Labelled>
      )}
    </Modal>
  );
}

export function PersonTitle({
  person,
  onClose,
}: {
  person: { email: string; title: string | null };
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
    onSettled: () => {
      void client.invalidateQueries(peopleQuery);
      void client.invalidateQueries({ queryKey: ["metric-owners"] });
    },
  });
  return (
    <Modal
      title={`Title of ${person.email}`}
      submit="Save"
      pending={change.isPending}
      error={change.error}
      onClose={onClose}
      onSubmit={() => {
        change.mutate(undefined, { onSuccess: onClose });
      }}
    >
      <Labelled label="Title">
        <input
          data-first
          className={INPUT}
          placeholder="Head of finance"
          value={title}
          onChange={(event) => {
            setTitle(event.target.value);
          }}
        />
      </Labelled>
    </Modal>
  );
}
