import { Fragment, type ReactNode } from "react";
import type { components } from "../api/schema";
import { Hint } from "../shell/hint";
import { CopyValue } from "../shell/page";
import { SideSheet } from "../shell/side-sheet";
import { secretTitle } from "./secret-names";

// One secret's details beside the list (secrets.tsx): what it is for, what
// uses it, when to replace it and how to get it. Never a value.

export type Secret = components["schemas"]["Secret"];
export type Held = Secret["containers"][number];
/** The last four characters of one secret by container; undefined where this person may not see them. */
export type HintsOf =
  components["schemas"]["SecretHints"]["hints"][string] | undefined;

const DAY_MS = 86_400_000;

const DATE = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});
export const dateOf = (iso: string) => DATE.format(Date.parse(iso));

export const plural = (n: number, one: string, many: string) =>
  `${String(n)} ${n === 1 ? one : many}`;

/**
 * Only an https: address becomes a link, and only when the host the browser
 * opens is the one the text shows: no user name before an @, no look-alike
 * letters. The rest of the text stays text.
 */
function Linked({ text }: { text: string }) {
  return text
    .split(/(https:\/\/[^\s<>"')]*[^\s<>"').,;:!?])/u)
    .map((part, index) => {
      // Odd parts are what the pattern caught; the URL parser has the last word.
      if (index % 2 === 0) return part;
      try {
        const url = new URL(part);
        if (
          url.username !== "" ||
          url.password !== "" ||
          !part.toLowerCase().startsWith(`https://${url.host}`)
        )
          return part;
        return (
          <a
            key={String(index)}
            className="link"
            href={url.href}
            target="_blank"
            rel="noreferrer"
          >
            {part}
          </a>
        );
      } catch {
        return part;
      }
    });
}

const Code = ({ children }: { children: ReactNode }) => (
  <code className="font-mono text-meta [overflow-wrap:anywhere]">
    {children}
  </code>
);

/** Text from secrets.yml with its `code` as code: nothing in it is ever HTML. */
function Words({ text, links = false }: { text: string; links?: boolean }) {
  return text
    .split(/`([^`]+)`/u)
    .map((part, index) =>
      index % 2 === 1 ? (
        <Code key={String(index)}>{part}</Code>
      ) : (
        <Fragment key={String(index)}>
          {links ? <Linked text={part} /> : part}
        </Fragment>
      ),
    );
}

/**
 * How to get a secret as steps: each command, a `code` of more than one word,
 * on a line of its own to copy, and the words around it without the
 * punctuation that tied it into their sentence.
 */
export function stepsOf(text: string) {
  const parts = text.split(/(`[^`\s]+\s[^`]*`)/u);
  return parts.flatMap((part, index) => {
    if (index % 2 === 1)
      return [{ command: part.slice(1, -1).trim(), words: "" }];
    let words = part.trim();
    if (index > 0) {
      const cut = words.replace(/^[,;:.]\s*/u, "");
      // What was the middle of a sentence now begins one.
      if (cut !== words) words = cut.charAt(0).toUpperCase() + cut.slice(1);
    }
    if (index < parts.length - 1) words = words.replace(/\s*[,;:]$/u, "");
    return words === "" ? [] : [{ command: "", words }];
  });
}

export function Chip({
  status,
  children,
}: {
  status?: "better" | "worse";
  children: ReactNode;
}) {
  return (
    <span className="mb-status whitespace-nowrap" data-status={status}>
      {children}
    </span>
  );
}

const STATES = {
  set: <Chip status="better">Set</Chip>,
  missing: <Chip status="worse">Missing</Chip>,
  not_set: <Chip>Not set, optional</Chip>,
  not_reported: <Chip>Not reported</Chip>,
  held_on_server: <Chip>Held on the server</Chip>,
} as const;
export const StateChip = ({ state }: { state: Secret["state"] }) =>
  STATES[state];
/** A container says only that a value is missing; an optional one may be. */
export const stateIn = (secret: Secret, held: Held) =>
  held.state === "missing" && !secret.required ? "not_set" : held.state;

/** "9 days overdue" or the date, in the warning colour once the api calls it due. */
export function ReplaceBy({
  held,
  now,
}: {
  held: Pick<Held, "rotate_by" | "due">;
  now: number;
}) {
  if (held.rotate_by === null) return null;
  const by = Date.parse(held.rotate_by);
  // The api says what is due; this browser's clock only counts the days.
  const late = held.due && by < now;
  return (
    <span className={held.due ? "text-warning" : undefined}>
      {late
        ? `${plural(Math.max(1, Math.floor((now - by) / DAY_MS)), "day", "days")} overdue`
        : dateOf(held.rotate_by)}
    </span>
  );
}

/** What uses it: the project's own names in words, a container's as it is called. */
export const usersOf = (secret: Secret) =>
  secret.used_by.map((each) =>
    // "dbt models" is in words already.
    secret.origin === "project" && !each.includes(" ")
      ? secretTitle(each)
      : each,
  );

/** One value for every container that agrees, else one line for each, named. */
function PerContainer({
  parts,
}: {
  parts: readonly { container: string; key: string; node: ReactNode }[];
}) {
  const [first] = parts;
  if (first === undefined) return null;
  if (parts.every((part) => part.key === first.key)) return first.node;
  return (
    <div className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
      {parts.map(({ container, node }) => (
        <Fragment key={container}>
          <span className="text-ink-muted">{container}</span>
          <span>{node}</span>
        </Fragment>
      ))}
    </div>
  );
}

/** A value with the (?) that explains it, on one line. */
const Explained = ({
  about,
  why,
  children,
}: {
  about: string;
  why: string;
  children: ReactNode;
}) =>
  why === "" ? (
    children
  ) : (
    <span className="inline-flex items-center gap-1">
      {children}
      <Hint about={about}>{why}</Hint>
    </span>
  );

function Fact({ name, children }: { name: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-ink-secondary">{name}</dt>
      <dd className="min-w-0 text-ink [overflow-wrap:anywhere]">{children}</dd>
    </>
  );
}

/** Since when a container holds this value, and why the day may be wrong. */
function Since({ held }: { held: Held }) {
  if (held.since === null) return null;
  const doubt = [
    ...(held.since_exact
      ? []
      : ["The first report already had this value, so it may be older."]),
    ...(held.maybe_since === null
      ? []
      : [`It may have been replaced on ${dateOf(held.maybe_since)}.`]),
  ].join(" ");
  return (
    <Explained about="this date" why={doubt}>
      {`${held.since_exact ? "" : "First seen "}${dateOf(held.since)}`}
    </Explained>
  );
}

export function SecretPanel({
  secret,
  hints,
  reporting,
  opener,
  now,
  onClose,
}: {
  secret: Secret;
  hints: HintsOf;
  /** The containers that report at all. */
  reporting: ReadonlySet<string>;
  opener: HTMLElement | null;
  now: number;
  onClose: () => void;
}) {
  const title = secretTitle(secret.name);
  const { containers } = secret;
  const dated = containers.filter(({ since }) => since !== null);
  // Only a container with a value can have its last four characters.
  const shown = (hints ?? []).filter(({ container }) =>
    containers.some(
      (held) => held.container === container && held.state === "set",
    ),
  );
  const users = usersOf(secret);
  const steps = stepsOf(secret.how_to_get);
  return (
    <SideSheet
      label={title}
      heading="Secret"
      focusKey={secret.name}
      opener={opener}
      onClose={onClose}
    >
      <div className="flex flex-col gap-6">
        <header className="flex flex-col gap-3">
          <h2 className="font-display text-heading font-semibold tracking-tight text-ink [overflow-wrap:anywhere]">
            {title}
          </h2>
          <CopyValue label="name" value={secret.name} showLabel={false} />
          {secret.description !== "" && (
            <p className="text-ink">
              <Words text={secret.description} />
            </p>
          )}
        </header>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-3">
          <Fact name="Status">
            {containers.length === 0 || secret.state === "held_on_server" ? (
              <StateChip state={secret.state} />
            ) : (
              <PerContainer
                parts={containers.map((held) => ({
                  container: held.container,
                  key: held.state,
                  node: (
                    <Explained
                      about="Not reported"
                      why={
                        held.state === "not_reported" &&
                        !reporting.has(held.container)
                          ? "This container does not report. Ask whoever runs the server."
                          : ""
                      }
                    >
                      <StateChip state={stateIn(secret, held)} />
                    </Explained>
                  ),
                }))}
              />
            )}
          </Fact>
          <Fact name="Used by">
            {users.length === 0 ? "Nothing uses this" : users.join(", ")}
          </Fact>
          {dated.length > 0 && (
            <>
              <Fact name="Set on">
                <PerContainer
                  parts={dated.map((held) => ({
                    container: held.container,
                    key: JSON.stringify([
                      held.since,
                      held.since_exact,
                      held.maybe_since,
                    ]),
                    node: <Since held={held} />,
                  }))}
                />
              </Fact>
              <Fact name="Replace by">
                <PerContainer
                  parts={dated.map((held) => ({
                    container: held.container,
                    key: JSON.stringify([held.rotate_by, held.due]),
                    node: <ReplaceBy held={held} now={now} />,
                  }))}
                />
              </Fact>
            </>
          )}
          <Fact name="Replace every">
            {plural(secret.rotate_days, "day", "days")}
          </Fact>
          {shown.length > 0 && (
            <Fact name="Last four">
              <PerContainer
                parts={shown.map(({ container, hint }) => ({
                  container,
                  key: hint,
                  node: <Code>…{hint}</Code>,
                }))}
              />
            </Fact>
          )}
        </dl>
        {steps.length > 0 && (
          <section className="flex flex-col gap-3" aria-label="How to get it">
            <h3 className="section-title">How to get it</h3>
            {steps.map(({ command, words }, index) =>
              command === "" ? (
                <p key={String(index)} className="text-ink">
                  <Words text={words} links />
                </p>
              ) : (
                <CopyValue
                  key={String(index)}
                  label="command"
                  value={command}
                  showLabel={false}
                />
              ),
            )}
          </section>
        )}
      </div>
    </SideSheet>
  );
}
