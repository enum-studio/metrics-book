import { useQuery, type QueryClient } from "@tanstack/react-query";
import { ApiError } from "../api/client";
import { meQuery } from "../shell/theme";
import {
  pausesQuery,
  previewAccess,
  type AccessChange,
  type AccessPreview,
} from "./access";
import type { Step } from "./modal";
import { Can } from "./pauses";
import { named, useRoles } from "./roles";

/** Whom a change is about, and the roles their rule held before it. */
export type Subject = {
  email: string | null;
  domain: string | null;
  idp_group: string | null;
  roles: readonly string[];
};

/** A change that waits: to be asked about first, or refused to its maker. */
export type Stop = {
  asked: AccessChange;
  subject: Subject;
  preview: AccessPreview | null;
  /** Set where its maker may not make it: who can. */
  could: Pick<
    NonNullable<AccessPreview["refused"]>,
    "administrators" | "unnamed"
  > | null;
};

type Opened = AccessPreview["people"][number]["opens"][number];
type Told = AccessPreview["told"][number];

/** What this preview says must be shown before the change is made, if anything. */
export function stopFor(
  asked: AccessChange,
  subject: Subject,
  preview: AccessPreview,
): Stop | null {
  const stop = { asked, subject, preview };
  if (preview.refused !== null) return { ...stop, could: preview.refused };
  const asks =
    preview.suspended !== null ||
    preview.told.length > 0 ||
    [
      ...preview.people.flatMap(({ opens }) => opens),
      ...(preview.later ?? []),
    ].some(({ sensitive }) => sensitive);
  return asks ? { ...stop, could: null } : null;
}

/** For a change the api refused to its maker when it was made. */
export async function refusedStop(
  asked: AccessChange,
  subject: Subject,
  error: ApiError,
): Promise<Stop> {
  // It says what the change opens; the refusal alone names who can make it.
  const preview = await previewAccess(asked).catch(() => null);
  const value = error.detail?.value;
  return {
    asked,
    subject,
    preview,
    could: preview?.refused ?? {
      administrators: typeof value === "string" ? [value] : [],
      unnamed: 0,
    },
  };
}

/** False only where the project is known to have no sensitive permission. */
export async function mayBeSensitive(client: QueryClient) {
  try {
    const { apps } = await client.query(pausesQuery);
    return apps.some(({ permissions }) =>
      permissions.some(({ sensitive }) => sensitive),
    );
  } catch {
    return true;
  }
}

/** Why nothing was changed, where the preview could not answer. */
export function unchecked(error: unknown) {
  // A refusal of the preview is the one the change would give.
  if (error instanceof ApiError && error.status >= 400 && error.status < 500)
    return error;
  const why =
    error instanceof ApiError && error.status !== 503
      ? `${error.message} Nothing was changed.`
      : error instanceof ApiError
        ? "The access policies can't be asked now, so nothing was changed."
        : "What this gives can't be checked now, so nothing was changed.";
  return new Error(`${why} Try again.`, { cause: error });
}

const RANK = ({ sensitive, writes }: Opened) =>
  (sensitive ? 0 : 2) + (writes ? 0 : 1);

/** Each permission once, however many get it: sensitive first, then those that write. */
const each = (opens: readonly Opened[]) =>
  [
    ...new Map(
      opens.map((open) => [`${open.app}.${open.permission}`, open]),
    ).values(),
  ].sort((one, other) => RANK(one) - RANK(other));

const conjunction = new Intl.ListFormat("en-GB");
const disjunction = new Intl.ListFormat("en-GB", { type: "disjunction" });

/** A label inside a sentence: "See pay" is "see pay", "VAT returns" stays. */
const inSentence = (label: string) =>
  /^\p{Lu}[\p{Ll}\s]/u.test(label)
    ? label.charAt(0).toLowerCase() + label.slice(1)
    : label;

const sensitiveWords = (opens: readonly Opened[]) =>
  conjunction.format(
    each(opens)
      .filter(({ sensitive }) => sensitive)
      .map(({ label }) => inSentence(label)),
  );

/** Who a change is for, as its question names them. */
function whom({ email, domain, idp_group }: Subject, preview: Stop["preview"]) {
  if (email !== null) {
    const found = preview?.people.find(
      (person) => person.email.toLowerCase() === email.toLowerCase(),
    );
    return found?.name ?? email;
  }
  return domain !== null
    ? `everyone at ${domain}`
    : `the group ${idp_group ?? ""}`;
}

/** Who hears of it, or that nobody can. */
function toldSentence(told: Told, subject: Subject, preview: AccessPreview) {
  const inApp = (opens: readonly Opened[]) =>
    opens.filter(({ app, sensitive }) => app === told.app && sensitive);
  const words = sensitiveWords(
    inApp([
      ...preview.people.flatMap(({ opens }) => opens),
      ...(preview.later ?? []),
    ]),
  );
  const can =
    words === "" ? "can do something sensitive there" : `can ${words}`;
  const owner = `${told.owner.name ?? told.owner.email}, who owns ${told.app_label}`;
  const nobody = `${owner}, has no account here. It is recorded.`;
  if (!told.now) {
    const who =
      subject.email === null ? "somebody it lets in" : whom(subject, preview);
    return told.has_account
      ? `When ${who} signs in, ${owner}, is told that they ${can}.`
      : `When ${who} signs in, nobody can be told that they ${can}: ${nobody}`;
  }
  const gaining = preview.people
    .filter(({ id, opens }) => id !== null && inApp(opens).length > 0)
    .map(({ name, email }) => name ?? email);
  const who =
    gaining.length > 0
      ? named(gaining)
      : subject.email === null
        ? "somebody"
        : whom(subject, preview);
  return told.has_account
    ? `${owner}, is told that ${who} ${can}.`
    : `Nobody can be told that ${who} ${can}: ${nobody}`;
}

/**
 * Before somebody gains a sensitive permission: what the change opens and who
 * is told. Where its maker would gain one, who has to make it instead. It is the
 * second step of the form that asked.
 */
export function useQuestion(
  stop: Stop | null,
  onConfirm: () => void,
  onBack: () => void,
): Step | null {
  const { nameOf } = useRoles();
  const { data: me } = useQuery(meQuery);
  if (stop === null) return null;
  const { asked, subject, preview, could } = stop;
  const added =
    "roles" in asked
      ? asked.roles.filter((role) => !subject.roles.includes(role)).map(nameOf)
      : [];
  const people = preview?.people ?? [];
  const later = preview?.later ?? [];
  const everyone = [...people.flatMap(({ opens }) => opens), ...later];

  if (could !== null) {
    const { administrators, unnamed } = could;
    const rest = unnamed > 0 ? `${String(unnamed)} more without a name` : null;
    const mine = people.find(({ id }) => id !== null && id === me?.id)?.opens;
    const words = sensitiveWords(
      mine !== undefined && mine.length > 0 ? mine : everyone,
    );
    const given =
      words === ""
        ? "This gives you a sensitive permission"
        : added.length === 0
          ? `This lets you ${words}`
          : `${named(added)} ${added.length === 1 ? "lets" : "let"} you ${words}`;
    return {
      title: "You can't give yourself this",
      onBack,
      body: (
        <>
          <p className="[overflow-wrap:anywhere]">
            {given}, and another administrator could give it to you.
          </p>
          {administrators.length > 3 ? (
            <div className="flex flex-col gap-2">
              <p>Ask one of these administrators:</p>
              <ul
                aria-label="Administrators who can"
                className="grid gap-x-4 gap-y-1 font-semibold text-ink [overflow-wrap:anywhere] sm:grid-cols-2"
              >
                {administrators.map((name, at) => (
                  // Two people may share a name.
                  <li key={`${String(at)} ${name}`}>{name}</li>
                ))}
              </ul>
              {rest !== null && <p>and {rest}</p>}
            </div>
          ) : (
            <p className="[overflow-wrap:anywhere]">
              Ask{" "}
              {administrators.length === 0
                ? "another administrator"
                : (rest === null ? disjunction : conjunction)
                    .formatToParts([
                      ...administrators,
                      ...(rest === null ? [] : [rest]),
                    ])
                    .map(({ type, value }, at) =>
                      type === "element" && value !== rest ? (
                        <strong key={at} className="text-ink">
                          {value}
                        </strong>
                      ) : (
                        value
                      ),
                    )}
              .
            </p>
          )}
        </>
      ),
    };
  }

  if (preview === null) return null;
  const who = whom(subject, preview);
  const roles = added.length === 1 ? "the role" : "the roles";
  const [title, button]: [string, string] =
    asked.kind === "unsuspend"
      ? [`Unsuspend ${who}?`, "Unsuspend"]
      : added.length === 0
        ? [`Change the access of ${who}?`, "Save the change"]
        : [`Give ${who} ${roles} ${named(added)}?`, `Give ${roles}`];
  const opens = each(everyone);
  return {
    title,
    submit: button,
    onSubmit: onConfirm,
    onBack,
    body: (
      <>
        {opens.length > 0 && (
          <ul
            aria-label="What it opens"
            className="divide-y divide-border border-b border-border [overflow-wrap:anywhere]"
          >
            {opens.map((open) => (
              <li
                key={`${open.app}.${open.permission}`}
                className="py-3 first:pt-0"
              >
                <span className="block font-semibold">
                  <Can permission={open} />
                </span>
                <span className="block text-meta text-ink-secondary">
                  In {open.app_label}
                </span>
              </li>
            ))}
          </ul>
        )}
        {later.length > 0 && (
          <p>
            {people.length === 0
              ? "Nobody gets it now. Whoever signs in later and matches the rule gets it."
              : "Whoever signs in later and matches the rule gets it too."}
          </p>
        )}
        {preview.told.map((told) => (
          <p key={told.app} className="[overflow-wrap:anywhere]">
            {toldSentence(told, subject, preview)}
          </p>
        ))}
        {preview.suspended !== null && (
          <p className="[overflow-wrap:anywhere]">
            {preview.suspended.message}
          </p>
        )}
        {!preview.complete && (
          <p className="text-ink-secondary">
            Not everybody is listed: it changes more people than could be
            checked at once.
          </p>
        )}
      </>
    ),
  };
}
