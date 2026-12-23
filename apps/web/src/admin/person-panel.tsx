import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { Hint } from "../shell/hint";
import { CopyValue } from "../shell/page";
import { SideSheet } from "../shell/side-sheet";
import { ErrorState, Loading } from "../shell/states";
import { sentence } from "../shell/text";
import {
  accessRolesQuery,
  expired,
  personAccessQuery,
  personActionsQuery,
  shownText,
  type AccessRoles,
  type Assignment,
  type PersonAccess,
} from "./access";
import { admits } from "./access-forms";
import { ImpersonateButton, useImpersonate } from "./impersonate";
import { STATUS_WORDS, type Entry, type Status } from "./people-list";
import { rightsOf } from "./rights";
import { useRoles } from "./roles";
import { BUTTON, PRIMARY, Refused, stamp } from "./ui";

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
            : "text-ink-secondary"
      }
    >
      {STATUS_WORDS[status]}
    </span>
  );
}

/** A project has many pages. Past this many names, the first few and a count. */
const NAMES_SHOWN = 8;
function Names({ names }: { names: readonly string[] }) {
  const [all, setAll] = useState(false);
  if (all || names.length <= NAMES_SHOWN + 1) return names.join(", ");
  return (
    <>
      {names.slice(0, NAMES_SHOWN).join(", ")}{" "}
      <button
        type="button"
        className="link"
        onClick={() => {
          setAll(true);
        }}
      >
        and {names.length - NAMES_SHOWN} more
      </button>
    </>
  );
}

/**
 * Each right on a line: what it is about, what it holds and what gives it.
 * Lines of one kind share their label, so the names down the side stay few.
 * It reads no query: one that had failed would start over as this mounts, and
 * the panel would go back to loading, over and over.
 */
function Rights({
  access,
  project,
  nameOf,
}: {
  access: PersonAccess;
  project: AccessRoles | undefined;
  nameOf: (role: string) => string;
}) {
  const rights = rightsOf(access, project, nameOf);
  return (
    <>
      <ul className="border-t border-border" aria-label="Rights">
        {rights.map(({ label, value, names, note, through, where }, index) => {
          const repeated = rights[index - 1]?.label === label;
          return (
            <li
              key={`${label} ${value}`}
              className={`grid gap-x-4 gap-y-0.5 py-2.5 sm:grid-cols-[8.5rem_minmax(0,1fr)_minmax(0,10rem)] ${repeated ? "" : "border-t border-border first:border-t-0"}`}
            >
              <span
                className={`text-ink-secondary ${repeated ? "sr-only" : ""}`}
              >
                {label}
              </span>
              <span
                className={`min-w-0 [overflow-wrap:anywhere] sm:col-start-2 ${label === "Hidden from them" || value === "No data" ? "text-ink-secondary" : "text-ink"}`}
              >
                {names === undefined ? value : <Names names={names} />}
                {note !== undefined && `, ${note}`}
                {where !== undefined && (
                  <>
                    {" "}
                    <span className="-my-2 inline-flex align-middle">
                      <Hint about={value}>{where}</Hint>
                    </span>
                  </>
                )}
              </span>
              {through !== "" && (
                <span className="min-w-0 text-meta text-ink-secondary [overflow-wrap:anywhere] sm:col-start-3 sm:text-right">
                  {through}
                </span>
              )}
            </li>
          );
        })}
      </ul>
      {access.truncated && (
        <p className="text-meta text-ink-secondary">
          They hold more roles than are named here.
        </p>
      )}
    </>
  );
}

/** What someone with an account can do, as the policies decide it now. */
function CanDo({
  id,
  suspended,
  rules,
}: {
  id: string;
  suspended: boolean;
  /** Every rule that gives them roles, their own and the sign-in rules. */
  rules: readonly Assignment[];
}) {
  const access = useQuery(personAccessQuery(id));
  // Says which pages every viewer opens, so without it the list is too long.
  // It is worth a wait, but not its retries: a longer list is still the truth.
  const project = useQuery(accessRolesQuery);
  const { nameOf } = useRoles();
  if (suspended)
    return (
      <>
        <p>
          Nothing while suspended.
          {rules.length > 0
            ? " Unsuspend them and they get back at least:"
            : " Unsuspend them and any rule that fits them applies again."}
        </p>
        {rules.length > 0 && (
          <ul
            className="flex flex-col gap-1 text-ink-secondary"
            aria-label="Given back"
          >
            {rules.map((rule) => (
              <li key={rule.id}>
                {rule.roles.map(nameOf).join(", ")}
                {rule.email === null && `, ${admits(rule)}`}
              </li>
            ))}
          </ul>
        )}
      </>
    );
  if (access.isPending || (project.isPending && project.failureCount === 0))
    return <Loading what="what they can do" />;
  if (access.isError) return <Refused error={access.error} />;
  if (access.data.roles.length === 0)
    return <p className="text-ink-secondary">No roles, so no data.</p>;
  return <Rights access={access.data} project={project.data} nameOf={nameOf} />;
}

const together = new Intl.ListFormat("en-GB");

/**
 * What this person may do with each action, in the api's sentences. A read
 * that failed or is not in yet says so: an empty list would read as no rights.
 */
function Actions({ id }: { id: string }) {
  const rights = useQuery(personActionsQuery(id));
  const { nameOf } = useRoles();
  if (rights.data?.actions.length === 0) return null;
  return (
    <section className="flex flex-col gap-2" aria-label="Actions">
      <h3 className="section-title">Actions</h3>
      {rights.isPending ? (
        <Loading what="what they may do" />
      ) : rights.isError ? (
        <ErrorState
          error={rights.error}
          retry={() => {
            void rights.refetch();
          }}
        />
      ) : (
        <ul className="divide-y divide-border border-t border-border">
          {rights.data.actions.map((each) => (
            <li
              key={each.action}
              className="py-3 [overflow-wrap:anywhere]"
              data-allowed={each.allowed}
            >
              <h4
                className={
                  each.allowed
                    ? "font-semibold text-ink"
                    : "font-medium text-ink-muted"
                }
              >
                {each.label}
              </h4>
              <p className="text-ink-secondary">{each.text}</p>
              {each.through.length > 0 && (
                <p className="text-meta text-ink-muted">
                  Through {together.format(each.through.map(nameOf))}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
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
  attributes: Assignment["attributes"];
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
      {Object.entries(attributes).map(([name, value]) => (
        <p key={name} className="text-meta text-ink-secondary">
          {sentence(name)}:{" "}
          {typeof value === "number"
            ? value
            : value.map(shownText).join(", ") || "none"}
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
  hasActions,
  opener,
  onAct,
  onClose,
}: {
  entry: Entry;
  /** The live domain and group rules that let them in at their last sign-in. */
  shared: readonly Assignment[];
  isSelf: boolean;
  /** False where the project is known to have no actions, so none are read. */
  hasActions: boolean;
  opener: HTMLElement | null;
  onAct: (act: Act) => void;
  onClose: () => void;
}) {
  const { email, person, own, status } = entry;
  const start = useImpersonate();
  const { nameOf, isTeam, find } = useRoles();
  const id = person?.id ?? null;
  // A domain or group rule made since the last sign-in is in no record yet.
  // An open invitation gives nothing yet, so it explains no role they hold.
  const active = [...own, ...shared].filter(({ state }) => state === "active");
  const explained = new Set(active.flatMap(({ roles }) => roles));
  const unexplained =
    person?.roles.some((role) => !explained.has(role)) === true;
  const several = own.length > 1;
  // The api tests every rule against the address, so it can say what is still
  // missing. For someone whose roles are all explained, it adds nothing.
  // A suspended person's sign-in rules are only those of their last sign-in.
  const unclear = status !== "active" || unexplained;
  const teams = entry.roles.filter(isTeam).map(nameOf);
  // What a rule of their own will give, where the policies cannot say yet what
  // they can do: no account, or an invitation on top of what they have.
  const waiting = id === null ? own : own.filter((r) => r.state === "pending");
  const changeOf = (rule: Assignment, primary: boolean) => (
    <button
      type="button"
      className={primary ? PRIMARY : BUTTON}
      onClick={() => {
        onAct(
          expired(rule)
            ? { kind: "give", email, from: rule }
            : { kind: "change", rule },
        );
      }}
    >
      {expired(rule) ? "Invite again" : "Change access"}
    </button>
  );
  const [only] = own;
  return (
    <SideSheet
      label={email}
      heading="Person"
      focusKey={email}
      opener={opener}
      onClose={onClose}
      width="sm:max-w-xl"
    >
      <div className="flex flex-col gap-6">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 basis-56">
            <h2 className="font-display text-heading font-semibold tracking-tight text-ink [overflow-wrap:anywhere]">
              {email}
            </h2>
            <p className="text-ink-secondary">
              {[
                person?.title ?? [],
                teams.length > 0 ? `${teams.join(", ")} team` : [],
              ]
                .flat()
                .map((part) => `${part} · `)}
              {status === "active" ? (
                <>
                  Last sign-in <LastSignIn person={person} />
                </>
              ) : (
                <>
                  <StatusText status={status} />
                  {person?.last_sign_in != null && (
                    <>
                      {" "}
                      · Last sign-in <LastSignIn person={person} />
                    </>
                  )}
                </>
              )}
            </p>
          </div>
          {only === undefined ? (
            <button
              type="button"
              className={PRIMARY}
              onClick={() => {
                onAct({ kind: "give", email });
              }}
            >
              Give access
            </button>
          ) : (
            !several && changeOf(only, true)
          )}
        </header>
        {id !== null && (
          <section className="flex flex-col gap-3" aria-label="Access">
            <div className="flex items-center gap-2">
              <h3 className="section-title">What this person can do</h3>
              <Hint about="what this person can do">
                The answer the access policies give now, and beside each line
                the role or rule that gives it. A limit nobody gave them is not
                listed, and an action that needs one refuses them.
                {find("viewer") !== undefined &&
                  " For a viewer, what every viewer can open, run or write is left out."}
              </Hint>
            </div>
            <CanDo id={id} suspended={status === "suspended"} rules={active} />
          </section>
        )}
        {id !== null && hasActions && <Actions key={id} id={id} />}
        {(waiting.length > 0 || several) && (
          <section className="flex flex-col gap-4" aria-label="Given access">
            {(several ? own : waiting).map((rule) => (
              <Source
                key={rule.id}
                title={`${rule.state !== "pending" ? "Given to this person" : expired(rule) ? "Invitation" : "When they sign in"}${several ? `, ${sentence(rule.provider)}` : ""}`}
                roles={rule.roles}
                attributes={rule.attributes}
                action={several ? changeOf(rule, false) : undefined}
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
          </section>
        )}
        <div className="flex flex-col gap-2">
          <span className="flex flex-wrap gap-2">
            <ImpersonateButton entry={entry} start={start} />
            {unclear && (
              <button
                type="button"
                className={BUTTON}
                onClick={() => {
                  onAct({ kind: "test", email });
                }}
              >
                Check access
              </button>
            )}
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
          </span>
          <Refused error={start.error} />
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
