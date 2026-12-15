import { useMutation } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { Hint } from "../shell/hint";
import { CopyValue } from "../shell/page";
import { SideSheet } from "../shell/side-sheet";
import { sentence } from "../shell/text";
import { viewAs } from "../shell/viewing";
import { expired, type Assignment } from "./access";
import { admits } from "./access-forms";
import { STATUS_WORDS, type Entry, type Status } from "./people-list";
import { useRoles } from "./roles";
import { BUTTON, Refused, stamp } from "./ui";

/** What the panel asks the page to open; each is a modal of its own. */
export type Act =
  | { kind: "title" | "test" | "suspension"; email: string }
  /** `from` is the invitation that ran out, to send again as it was. */
  | { kind: "give"; email: string; from?: Assignment }
  | { kind: "change" | "remove"; rule: Assignment };

const TONE: Partial<Record<Status, "worse" | "warning">> = {
  suspended: "worse",
  invitation_expired: "warning",
};
/** Only what needs attention is coloured. */
export function StatusText({ status }: { status: Status }) {
  const tone = TONE[status];
  return (
    <span
      className={
        tone === "worse"
          ? "font-medium text-worse"
          : tone === "warning"
            ? "font-medium text-warning"
            : status === "active"
              ? "text-ink"
              : "text-ink-secondary"
      }
    >
      {STATUS_WORDS[status]}
    </span>
  );
}

function Fact({ name, children }: { name: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-ink-secondary">{name}</dt>
      <dd className="min-w-0 text-ink [overflow-wrap:anywhere]">{children}</dd>
    </>
  );
}

/** When the person last tried to sign in, and what that attempt was given. */
function LastSignIn({ person }: { person: Entry["person"] }) {
  if (person === undefined || person.last_sign_in === null) return "Never";
  const unverified = person.decision === "deny" && person.verified !== true;
  return (
    <>
      {stamp(person.last_sign_in)}
      {person.decision === "deny" && (
        <span className={unverified ? "text-warning" : "text-ink-secondary"}>
          {unverified ? ", refused, unverified" : ", refused"}
        </span>
      )}
      {person.decision === null && (
        <span className="text-ink-secondary">, decision not recorded</span>
      )}
      {unverified && (
        <>
          {" "}
          <Hint about="the refused sign-in">
            The email address was not verified, so this may not have been this
            person.
          </Hint>
        </>
      )}
    </>
  );
}

/** One way this person gets roles, and what each role opens. */
function Source({
  title,
  roles,
  attributes,
  action,
  children,
}: {
  title: string;
  roles: readonly string[];
  attributes: Readonly<Record<string, readonly string[]>>;
  action?: ReactNode;
  children?: ReactNode;
}) {
  const { nameOf, isTeam, meaning } = useRoles();
  const teams = roles.filter(isTeam);
  // A team opens nothing by itself, unless a policy of the project says so.
  const access = roles.filter(
    (role) => !isTeam(role) || meaning(role) !== undefined,
  );
  return (
    <div className="flex flex-col gap-2">
      <div className="flex min-h-8 items-center justify-between gap-3">
        <h4 className="min-w-0 text-ink-secondary [overflow-wrap:anywhere]">
          {title}
        </h4>
        {action}
      </div>
      {access.length > 0 && (
        <ul className="flex flex-col gap-2">
          {access.map((role) => (
            <li key={role} title={role}>
              <span className="block font-medium text-ink">{nameOf(role)}</span>
              <span className="block text-meta text-ink-secondary">
                {meaning(role)}
              </span>
            </li>
          ))}
        </ul>
      )}
      {teams.length > 0 && <p>Team: {teams.map(nameOf).join(", ")}</p>}
      {Object.entries(attributes).map(([name, values]) => (
        <p key={name} className="text-meta text-ink-secondary">
          {sentence(name)}: {values.join(", ") || "none"}
        </p>
      ))}
      {children}
    </div>
  );
}

/**
 * Everything about one person in one place: who they are, every way they get
 * a role, and what can be done. It only shows; each change opens a modal.
 */
export function PersonPanel({
  entry,
  shared,
  isSelf,
  opener,
  onAct,
  onClose,
}: {
  entry: Entry;
  /** The live domain and group rules that let them in at their last sign-in. */
  shared: readonly Assignment[];
  isSelf: boolean;
  opener: HTMLElement | null;
  onAct: (act: Act) => void;
  onClose: () => void;
}) {
  const { email, person, own, status } = entry;
  const view = useMutation({ mutationFn: viewAs });
  const id = person?.id ?? null;
  // A domain or group rule made since the last sign-in is in no record yet.
  // An open invitation gives nothing yet, so it explains no role they hold.
  const explained = new Set(
    [...own, ...shared]
      .filter(({ state }) => state === "active")
      .flatMap(({ roles }) => roles),
  );
  const unexplained =
    person?.roles.filter((role) => !explained.has(role)) ?? [];
  const several = own.length > 1;
  return (
    <SideSheet
      label={email}
      heading="Person"
      focusKey={email}
      opener={opener}
      onClose={onClose}
    >
      <div className="flex flex-col gap-6">
        <header className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="font-display text-heading font-semibold tracking-tight text-ink [overflow-wrap:anywhere]">
              {email}
            </h2>
            {person?.title != null && (
              <p className="text-ink-secondary">{person.title}</p>
            )}
          </div>
          {person !== undefined && (
            <button
              type="button"
              className={BUTTON}
              onClick={() => {
                onAct({ kind: "title", email });
              }}
            >
              {person.title === null ? "Add title" : "Edit title"}
            </button>
          )}
        </header>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-2">
          <Fact name="Status">
            <StatusText status={status} />
          </Fact>
          <Fact name="Last sign-in">
            {status === "unread" ? (
              STATUS_WORDS.unread
            ) : (
              <LastSignIn person={person} />
            )}
          </Fact>
        </dl>
        <section className="flex flex-col gap-4" aria-label="Access">
          <h3 className="section-title">Access</h3>
          {own.map((rule) => (
            <Source
              key={rule.id}
              title={`${rule.state === "pending" ? "Invited" : "Given to this person"}${several ? `, ${sentence(rule.provider)}` : ""}`}
              roles={rule.roles}
              attributes={rule.attributes}
              action={
                expired(rule) ? (
                  <button
                    type="button"
                    className={BUTTON}
                    onClick={() => {
                      onAct({ kind: "give", email, from: rule });
                    }}
                  >
                    Invite again
                  </button>
                ) : (
                  <button
                    type="button"
                    className={BUTTON}
                    onClick={() => {
                      onAct({ kind: "change", rule });
                    }}
                  >
                    Change roles
                  </button>
                )
              }
            >
              {rule.state === "pending" &&
                (expired(rule) ? (
                  <p className="text-meta text-warning">
                    Expired {stamp(rule.expires_at)}
                  </p>
                ) : (
                  <>
                    <CopyValue
                      label="Sign-in link"
                      value={`${location.origin}/sign-in`}
                    />
                    <p className="text-meta text-ink-secondary">
                      Works with {sentence(rule.provider)} until{" "}
                      {stamp(rule.expires_at)}
                    </p>
                  </>
                ))}
            </Source>
          ))}
          {shared.map((rule) => (
            <Source
              key={rule.id}
              title={admits(rule)}
              roles={rule.roles}
              attributes={rule.attributes}
            />
          ))}
          {unexplained.length > 0 && (
            <Source
              title="Through another rule"
              roles={unexplained}
              attributes={{}}
            />
          )}
          {own.length === 0 && (
            <div className="flex items-center justify-between gap-3">
              <p className="text-ink-secondary">
                {entry.roles.length === 0
                  ? "No roles"
                  : "Nothing given to this person alone"}
              </p>
              <button
                type="button"
                className={BUTTON}
                onClick={() => {
                  onAct({ kind: "give", email });
                }}
              >
                Give roles
              </button>
            </div>
          )}
        </section>
        <div className="flex flex-col gap-2">
          <span className="flex flex-wrap gap-2">
            {/* The api refuses a suspended person as it does a missing one. */}
            {id !== null && !isSelf && person?.suspended !== true && (
              <button
                type="button"
                className={BUTTON}
                disabled={view.isPending}
                onClick={() => {
                  view.mutate(id);
                }}
              >
                View as
              </button>
            )}
            <button
              type="button"
              className={BUTTON}
              onClick={() => {
                onAct({ kind: "test", email });
              }}
            >
              Check access
            </button>
          </span>
          <Refused error={view.error} />
        </div>
        {((id !== null && !isSelf) || own.length > 0) && (
          <div className="flex flex-wrap gap-2 border-t border-border pt-4">
            {id !== null && !isSelf && (
              <button
                type="button"
                className={
                  person?.suspended === true ? BUTTON : `${BUTTON} destructive`
                }
                onClick={() => {
                  onAct({ kind: "suspension", email });
                }}
              >
                {person?.suspended === true ? "Unsuspend" : "Suspend"}
              </button>
            )}
            {own.map((rule) => (
              <button
                key={rule.id}
                type="button"
                className={`${BUTTON} destructive`}
                onClick={() => {
                  onAct({ kind: "remove", rule });
                }}
              >
                {rule.state === "pending"
                  ? "Withdraw invitation"
                  : "Remove access"}
                {several && `, ${sentence(rule.provider)}`}
              </button>
            ))}
          </div>
        )}
      </div>
    </SideSheet>
  );
}
