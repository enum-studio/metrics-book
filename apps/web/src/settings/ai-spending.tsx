import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useId,
  useRef,
  useState,
  type Dispatch,
  type Ref,
  type SetStateAction,
  type SubmitEvent,
} from "react";
import { flushSync } from "react-dom";
import { ConfirmButton, Page, Refused } from "../admin/ui";
import { api, ApiError, read } from "../api/client";
import type { paths } from "../api/schema";
import { brandQuery } from "../shell/brand";
import { DataRow, DataTable } from "../shell/data-table";
import { EmptyState, ErrorState, Loading, RefusalState } from "../shell/states";
import { meQuery } from "../shell/theme";
import { aiSpendingQuery } from "./ai-spending-data";
import "./warehouse-resources.css";
import "./ai-spending.css";

type Route = paths["/api/v1/ask-in-search/limits"];
export type Spending =
  Route["get"]["responses"][200]["content"]["application/json"];
export type Change = Route["put"]["requestBody"]["content"]["application/json"];
type Line = Spending["project"]["day"];

/** The most a limit can be: 10,000 US dollars, in micro-dollars. */
const MOST = 10_000_000_000;

/** A typed amount in micro-dollars, or nothing where it is no amount. */
export function microUsd(typed: string): number | undefined {
  // A comma is a decimal sign only before one or two digits: "10,000" must not
  // be read as ten.
  const match = /^(\d{1,5})(?:\.(\d{1,6})|,(\d{1,2}))?$/u.exec(typed.trim());
  if (match === null) return undefined;
  const [, whole = "", point, comma] = match;
  const value =
    Number(whole) * 1_000_000 + Number((point ?? comma ?? "").padEnd(6, "0"));
  return value <= MOST ? value : undefined;
}

/** An amount as a person types it. */
export function typedAmount(amount: number): string {
  const fraction = String(amount % 1_000_000)
    .padStart(6, "0")
    .replace(/0+$/u, "");
  const whole = String(Math.floor(amount / 1_000_000));
  return fraction === "" ? whole : `${whole}.${fraction}`;
}

export function money(amount: number, locale: string): string {
  const dollars = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
  });
  return amount > 0 && amount < 10_000
    ? `under ${dollars.format(0.01)}`
    : dollars.format(amount / 1_000_000);
}

/** When a day or a month starts again, in the reader's own time. */
export function restarts(at: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "long",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(at));
}

/**
 * Where a limit of the project's stands: stopped, close to it, or neither, in
 * one sentence, and another where search has used its share of it.
 */
export function standing(line: Line, locale: string) {
  const { limit_micro_usd: limit, spent_micro_usd: spent } = line;
  const again = restarts(line.resets_at, locale);
  if (limit === 0)
    return {
      tone: "stop" as const,
      text: "Set to 0: questions are off and search matches words only.",
      search: undefined,
    };
  if (limit !== null && spent >= limit)
    return {
      tone: "stop" as const,
      text: `Used up. Questions are stopped and search matches words only until ${again}.`,
      search: undefined,
    };
  const share = line.search_limit_micro_usd;
  const search =
    share !== null && line.search_spent_micro_usd >= share
      ? `Search has used its share and matches words only until ${again}.`
      : undefined;
  return limit !== null && spent * 5 >= limit * 4
    ? {
        tone: "close" as const,
        text: `Close to the limit. It starts again ${again}.`,
        search,
      }
    : { tone: "ok" as const, text: `Starts again ${again}.`, search };
}

const TONES = {
  ok: "resource-help",
  close: "text-warning",
  stop: "text-worse",
} as const;

function SpendLine({
  label,
  line,
  locale,
}: {
  label: string;
  line: Line;
  locale: string;
}) {
  const { limit_micro_usd: limit, spent_micro_usd: spent } = line;
  const { tone, text, search } = standing(line, locale);
  return (
    <div className="resource-usage">
      <p>
        <span>{label}</span>
        <span className="resource-readout">
          {money(spent, locale)} of{" "}
          {limit === null ? "no limit" : money(limit, locale)}
        </span>
      </p>
      {limit !== null && limit > 0 && (
        <progress
          aria-label={label}
          className={
            tone === "stop"
              ? "resource-warning"
              : tone === "close"
                ? "ai-close"
                : undefined
          }
          max={limit}
          value={Math.min(spent, limit)}
        />
      )}
      <span className={`resource-threshold ${TONES[tone]}`}>{text}</span>
      {search !== undefined && (
        <span className="resource-threshold text-warning">{search}</span>
      )}
    </div>
  );
}

type Typed = { text: string; none: boolean };
const typedOf = (limit: number | null): Typed => ({
  text: limit === null ? "" : typedAmount(limit),
  none: limit === null,
});
/** The limit typed: null for none, nothing where it is no amount. */
const limitOf = ({ text, none }: Typed) => (none ? null : microUsd(text));
const refusedAmount = (label: string) =>
  `${label}: type an amount from 0 to 10,000 US dollars, or choose No limit.`;

type Save = (change: Change) => Promise<void>;

/** One form's saving, and what came of its last press. */
function useSave(onSave: Save) {
  const idle = { saving: false, saved: false, error: null as Error | null };
  const [state, setState] = useState(idle);
  return {
    ...state,
    clear: () => {
      setState(idle);
    },
    run: (change: Change, done?: () => void) => {
      setState({ ...idle, saving: true });
      void onSave(change).then(
        () => {
          setState({ ...idle, saved: true });
          done?.();
        },
        (error: unknown) => {
          setState({
            ...idle,
            error: error instanceof Error ? error : new Error(String(error)),
          });
        },
      );
    },
  };
}

/** Beside a form's button: that it saved, or why it did not. */
function Outcome({ saved, error }: { saved: boolean; error: Error | null }) {
  return (
    <>
      <span role="status" className="resource-help">
        {saved ? "Saved." : ""}
      </span>
      <Refused
        error={error}
        // The api's own advice for an unknown person names a command.
        suggestion={
          error instanceof ApiError &&
          error.kind === "ask_in_search.person_unknown"
            ? "Use the email of a person who has signed in. Access lists them."
            : undefined
        }
      />
    </>
  );
}

function AmountField({
  label,
  value,
  onChange,
  inputRef,
}: {
  label: string;
  value: Typed;
  onChange: (value: Typed) => void;
  inputRef?: Ref<HTMLInputElement>;
}) {
  const id = useId();
  return (
    <div className="resource-field resource-field-editable">
      <label className="resource-field-label" htmlFor={id}>
        {label}
      </label>
      <div className="resource-input ai-amount">
        <input
          id={id}
          ref={inputRef}
          className="field"
          type="text"
          inputMode="decimal"
          aria-describedby={`${id}-unit`}
          disabled={value.none}
          value={value.text}
          onChange={(event) => {
            onChange({ ...value, text: event.target.value });
          }}
        />
        <span id={`${id}-unit`}>USD</span>
        <label>
          <input
            type="checkbox"
            aria-label={`No limit: ${label}`}
            checked={value.none}
            onChange={(event) => {
              onChange({ ...value, none: event.target.checked });
            }}
          />
          No limit
        </label>
      </div>
    </div>
  );
}

type Key =
  | "project_day_micro_usd"
  | "project_month_micro_usd"
  | "person_month_micro_usd";

/** The limits a form holds, saved together; only what changed is sent. */
function LimitsForm({
  fields,
  onSave,
}: {
  fields: { key: Key; label: string; limit: number | null }[];
  onSave: Save;
}) {
  const [typed, setTyped] = useState<Partial<Record<Key, Typed>>>({});
  const [refused, setRefused] = useState<string>();
  const save = useSave(onSave);
  const changed = fields.filter(({ key, limit }) => {
    const value = typed[key];
    return value !== undefined && limitOf(value) !== limit;
  });

  function submit(event: SubmitEvent) {
    event.preventDefault();
    const change: Change = {};
    for (const { key, label, limit } of changed) {
      const value = limitOf(typed[key] ?? typedOf(limit));
      if (value === undefined) {
        setRefused(refusedAmount(label));
        return;
      }
      change[key] = value;
    }
    setRefused(undefined);
    // What is shown from here on is what was saved.
    save.run(change, () => {
      setTyped({});
    });
  }

  return (
    <form onSubmit={submit} noValidate>
      <fieldset disabled={save.saving} className="resource-fields">
        <legend className="sr-only">
          {fields.map((field) => field.label).join(", ")}
        </legend>
        {fields.map(({ key, label, limit }) => (
          <AmountField
            key={key}
            label={label}
            value={typed[key] ?? typedOf(limit)}
            onChange={(value) => {
              setRefused(undefined);
              save.clear();
              setTyped((previous) => ({ ...previous, [key]: value }));
            }}
          />
        ))}
        {refused !== undefined && (
          <p className="text-worse" role="alert">
            {refused}
          </p>
        )}
        <div className="resource-actions ai-actions">
          <button
            type="submit"
            className="mb-button primary"
            disabled={save.saving || changed.length === 0}
          >
            {save.saving
              ? "Working…"
              : fields.length === 1
                ? "Save limit"
                : "Save limits"}
          </button>
          <Outcome saved={save.saved} error={save.error} />
        </div>
      </fieldset>
    </form>
  );
}

type Own = { email: string; value: Typed };
const NOBODY: Own = { email: "", value: { text: "", none: false } };

function PersonForm({
  own,
  setOwn,
  amountRef,
  onSave,
}: {
  own: Own;
  setOwn: Dispatch<SetStateAction<Own>>;
  amountRef: Ref<HTMLInputElement>;
  onSave: Save;
}) {
  const id = useId();
  const [refused, setRefused] = useState<string>();
  const save = useSave(onSave);
  const { email, value } = own;

  function submit(event: SubmitEvent) {
    event.preventDefault();
    const amount = limitOf(value);
    if (amount === undefined) {
      setRefused(refusedAmount("Their monthly limit"));
      return;
    }
    setRefused(undefined);
    save.run(
      { people: [{ email: email.trim(), month_micro_usd: amount }] },
      () => {
        // Not where another person was picked while this one saved.
        setOwn((now) => (now.email === email ? NOBODY : now));
      },
    );
  }

  return (
    <form onSubmit={submit} noValidate>
      <fieldset disabled={save.saving} className="resource-fields">
        <legend className="sr-only">One person&apos;s own limit</legend>
        <div className="resource-field resource-field-editable">
          <label className="resource-field-label" htmlFor={id}>
            Their email
          </label>
          <input
            id={id}
            className="field ai-email"
            type="email"
            autoComplete="off"
            value={email}
            onChange={(event) => {
              save.clear();
              setOwn({ email: event.target.value, value });
            }}
          />
        </div>
        <AmountField
          label="Their monthly limit"
          value={value}
          inputRef={amountRef}
          onChange={(next) => {
            setRefused(undefined);
            save.clear();
            setOwn({ email, value: next });
          }}
        />
        {refused !== undefined && (
          <p className="text-worse" role="alert">
            {refused}
          </p>
        )}
        <div className="resource-actions ai-actions">
          <button
            type="submit"
            className="mb-button"
            disabled={save.saving || email.trim() === ""}
          >
            Set their limit
          </button>
          <Outcome saved={save.saved} error={save.error} />
        </div>
      </fieldset>
    </form>
  );
}

const HEAD = [
  "Person",
  "Spent this month",
  "Monthly limit",
  "Questions",
  "Marked right",
  "",
] as const;

export function AiSpendingView({
  spending,
  locale,
  onSave,
}: {
  spending: Spending;
  locale: string;
  onSave: Save;
}) {
  const { project, people, person_month: everyone } = spending;
  const [own, setOwn] = useState(NOBODY);
  const amount = useRef<HTMLInputElement>(null);
  /** Counts the rows picked: the form starts over for each, with no old "Saved". */
  const [picked, setPicked] = useState(0);
  const removal = useSave(onSave);
  return (
    <div className="resource-settings ai-spending">
      <section className="resource-section" aria-labelledby="ai-project">
        <header>
          <h2 className="section-title" id="ai-project">
            The project
          </h2>
          <p className="resource-help">Questions and search together.</p>
        </header>
        <div className="resource-usage-list">
          <SpendLine label="Today" line={project.day} locale={locale} />
          <SpendLine label="This month" line={project.month} locale={locale} />
        </div>
        <LimitsForm
          onSave={onSave}
          fields={[
            {
              key: "project_day_micro_usd",
              label: "Daily limit",
              limit: project.day.limit_micro_usd,
            },
            {
              key: "project_month_micro_usd",
              label: "Monthly limit",
              limit: project.month.limit_micro_usd,
            },
          ]}
        />
      </section>
      <section className="resource-section" aria-labelledby="ai-people">
        <header>
          <h2 className="section-title" id="ai-people">
            People
          </h2>
          <p className="resource-help">
            What each person may spend on questions in a month. A limit of 0
            turns questions off.
          </p>
        </header>
        <LimitsForm
          onSave={onSave}
          fields={[
            {
              key: "person_month_micro_usd",
              label: "Each person, a month",
              limit: everyone.limit_micro_usd,
            },
          ]}
        />
      </section>
      {/* Outside the panel, so that it has a table's width on a desktop. */}
      {/* One box, so that a quiet outcome takes no room of its own. */}
      <div>
        {people.length === 0 ? (
          <p className="resource-note">
            Nobody has asked this month, and nobody has a limit of their own.
          </p>
        ) : (
          <DataTable label="Spend by person" head={HEAD}>
            {people.map((person) => {
              const limit = person.limit_micro_usd;
              const usedUp =
                limit !== null && limit > 0 && person.spent_micro_usd >= limit;
              return (
                <DataRow
                  key={person.email}
                  cells={[
                    person.email,
                    <span key="spent">
                      {money(person.spent_micro_usd, locale)}
                      {usedUp && (
                        <span className="whitespace-nowrap text-worse">
                          {" "}
                          · used up
                        </span>
                      )}
                    </span>,
                    <span key="limit">
                      {limit === null ? "No limit" : money(limit, locale)}
                      {person.own_limit && (
                        <span className="resource-help whitespace-nowrap">
                          {" "}
                          · their own
                        </span>
                      )}
                    </span>,
                    person.questions.toLocaleString(locale),
                    person.marked_right.toLocaleString(locale),
                  ]}
                  actions={
                    <span className="resource-actions">
                      <button
                        type="button"
                        className="mb-button"
                        aria-label={`Change the limit of ${person.email}`}
                        onClick={() => {
                          // Rendered at once, so that the field can take focus.
                          flushSync(() => {
                            setPicked((count) => count + 1);
                            setOwn({
                              email: person.email,
                              value: typedOf(limit),
                            });
                          });
                          amount.current?.focus();
                        }}
                      >
                        Change limit
                      </button>
                      {person.own_limit && (
                        <ConfirmButton
                          label="Remove own limit"
                          name={`Remove the own limit of ${person.email}`}
                          question={`Put ${person.email} back on the limit for each person?`}
                          confirm="Remove"
                          disabled={removal.saving}
                          onConfirm={() => {
                            removal.run({
                              people: [{ email: person.email, default: true }],
                            });
                          }}
                        />
                      )}
                    </span>
                  }
                />
              );
            })}
          </DataTable>
        )}
        <Outcome saved={removal.saved} error={removal.error} />
      </div>
      <section className="resource-section" aria-labelledby="ai-own">
        <header>
          <h2 className="section-title" id="ai-own">
            One person&apos;s own limit
          </h2>
          <p className="resource-help">
            It replaces the limit for each person, for that person alone.
          </p>
        </header>
        <PersonForm
          key={picked}
          own={own}
          setOwn={setOwn}
          amountRef={amount}
          onSave={onSave}
        />
      </section>
    </div>
  );
}

export default function AiSpending() {
  const queryClient = useQueryClient();
  const me = useQuery(meQuery);
  // The routes exist only where the project turns Ask AI on.
  const on = me.data?.ask_in_search === true;
  const spending = useQuery({ ...aiSpendingQuery, enabled: on });
  const locale = useQuery(brandQuery).data?.locale ?? "en-GB";
  const save = async (change: Change) => {
    const saved = await read(
      api.PUT("/api/v1/ask-in-search/limits", { body: change }),
    );
    queryClient.setQueryData(aiSpendingQuery.queryKey, saved);
  };

  return (
    <Page
      title="AI spending"
      note="What Ask AI and search may spend on AI, in US dollars, and what has been spent."
    >
      {me.data !== undefined && !on ? (
        <EmptyState title="Ask AI is off">
          Ask AI is not turned on for this project, so it spends nothing.
        </EmptyState>
      ) : spending.isPending ? (
        <Loading what="AI spending" />
      ) : spending.error ? (
        spending.error instanceof ApiError && spending.error.status === 403 ? (
          <RefusalState error={spending.error} />
        ) : (
          <ErrorState error={spending.error} />
        )
      ) : (
        <AiSpendingView
          spending={spending.data}
          locale={locale}
          onSave={save}
        />
      )}
    </Page>
  );
}
