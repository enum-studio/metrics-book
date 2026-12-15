import { expired, type Assignment } from "./access";
import type { Person } from "./data";

export type Status =
  | "active"
  | "invited"
  | "invitation_expired"
  | "suspended"
  | "not_signed_in"
  | "not_met"
  | "unread"
  | "no_access"
  | "refused";

export const STATUS_WORDS: Readonly<Record<Status, string>> = {
  active: "Active",
  invited: "Invited",
  invitation_expired: "Invitation expired",
  suspended: "Suspended",
  not_signed_in: "Not signed in yet",
  not_met: "Rule not met",
  unread: "Not read",
  no_access: "No access",
  refused: "Refused",
};

/** One person as the list shows them: the account, the rules on their own address, or both. */
export type Entry = {
  email: string;
  /** Missing for an address that was given access and has never tried to sign in. */
  person?: Person;
  /** The live rules and open invitations that name this address. */
  own: readonly Assignment[];
  /** What they hold now; an invitation's roles until it is accepted. */
  roles: readonly string[];
  /** Roles an open invitation adds to the ones they hold. */
  offered: readonly string[];
  status: Status;
};

/** As the database folds an address (access_fold): ASCII letters only. */
const fold = (email: string) =>
  email.replace(/[A-Z]/gu, (letter) => letter.toLowerCase());

function statusOf(
  person: Person | undefined,
  own: readonly Assignment[],
  now: number,
  complete: boolean,
): Status {
  if (person?.suspended === true) return "suspended";
  // The api decides it as a sign-in would, never from what a past one was given.
  if (person?.access_now === "allow") return "active";
  // Past the last person read, an address may well have an account.
  if (person === undefined && !complete) return "unread";
  const pending = own.filter((rule) => rule.state === "pending");
  if (pending.some((rule) => !expired(rule, now))) return "invited";
  // An account that came in another way than the rule names, or unverified.
  if (own.some((rule) => rule.state === "active"))
    return person?.id == null ? "not_signed_in" : "not_met";
  if (pending.length > 0) return "invitation_expired";
  return person === undefined || person.id === null ? "refused" : "no_access";
}

/** Everyone who signed in, tried to, or was given access by address, by address. */
export function entriesOf(
  people: readonly Person[],
  rules: readonly Assignment[],
  {
    now = Date.now(),
    complete = true,
  }: {
    now?: number;
    /** False when more people exist than were read. */
    complete?: boolean;
  } = {},
): Entry[] {
  const own = new Map<string, Assignment[]>();
  for (const rule of rules) {
    if (rule.email === null || rule.state === "revoked") continue;
    const key = fold(rule.email);
    own.set(key, [...(own.get(key) ?? []), rule]);
  }
  const known = new Set(people.map(({ email }) => fold(email)));
  const entry = (
    email: string,
    person: Person | undefined,
    given: readonly Assignment[],
  ): Entry => {
    const held = person?.roles ?? [];
    const open = given.filter(
      (rule) => rule.state === "pending" && !expired(rule, now),
    );
    return {
      email,
      ...(person !== undefined && { person }),
      own: given,
      roles:
        held.length > 0
          ? held
          : [...new Set(given.flatMap((rule) => rule.roles))],
      offered:
        held.length > 0
          ? [...new Set(open.flatMap((rule) => rule.roles))].filter(
              (role) => !held.includes(role),
            )
          : [],
      status: statusOf(person, given, now, complete),
    };
  };
  return [
    ...people.map((person) =>
      entry(person.email, person, own.get(fold(person.email)) ?? []),
    ),
    ...[...own]
      .filter(([email]) => !known.has(email))
      .map(([, given]) => entry(given[0]?.email ?? "", undefined, given)),
  ].sort((a, b) => a.email.localeCompare(b.email));
}

/** Refused and roleless people are kept apart from the ones who have access. */
export const hasAccess = ({ status }: Entry) =>
  status !== "refused" && status !== "no_access";
