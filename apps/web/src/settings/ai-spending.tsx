import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState, type SubmitEvent } from "react";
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

/** One sentence on where a limit of the project's stands. */
export function standing(line: Line, locale: string) {
  const { limit_micro_usd: limit, spent_micro_usd: spent } = line;
  const again = restarts(line.resets_at, locale);
  if (limit === 0)
    return {
      warn: true,
      text: "Set to 0: questions are off and search matches words only.",
    };
  if (limit !== null && spent >= limit)
    return {
      warn: true,
      text: `Used up. Questions are stopped and search matches words only until ${again}.`,
    };
  if (limit !== null && spent * 5 >= limit * 4)
    return {
      warn: true,
      text: `Close to the limit. It starts again ${again}.`,
    };
  return { warn: false, text: `Starts again ${again}.` };
}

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
  const { warn, text } = standing(line, locale);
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
          className={warn ? "resource-warning" : undefined}
          max={limit}
          value={Math.min(spent, limit)}
        />
      )}
      <span
        className={`resource-threshold ${warn ? "text-worse" : "resource-help"}`}
      >
        {text}
      </span>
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

function AmountField({
  label,
  value,
  onChange,
}: {
  label: string;
  value: Typed;
  onChange: (value: Typed) => void;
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
  saving,
  onSave,
}: {
  fields: { key: Key; label: string; limit: number | null }[];
  saving: boolean;
  onSave: (change: Change) => void;
}) {
  const [typed, setTyped] = useState<Partial<Record<Key, Typed>>>({});
  const [error, setError] = useState<string>();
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
        setError(refusedAmount(label));
        return;
      }
      change[key] = value;
    }
    setError(undefined);
    onSave(change);
  }

  return (
    <form onSubmit={submit} noValidate>
      <fieldset disabled={saving} className="resource-fields">
        <legend className="sr-only">
          {fields.map((field) => field.label).join(", ")}
        </legend>
        {fields.map(({ key, label, limit }) => (
          <AmountField
            key={key}
            label={label}
            value={typed[key] ?? typedOf(limit)}
            onChange={(value) => {
              setError(undefined);
              setTyped((previous) => ({ ...previous, [key]: value }));
            }}
          />
        ))}
        {error !== undefined && (
          <p className="text-worse" role="alert">
            {error}
          </p>
        )}
        <div className="resource-actions">
          <button
            type="submit"
            className="mb-button primary"
            disabled={saving || changed.length === 0}
          >
            {saving ? "Working…" : "Save limits"}
          </button>
        </div>
      </fieldset>
    </form>
  );
}

function PersonForm({
  saving,
  onSave,
}: {
  saving: boolean;
  onSave: (change: Change) => void;
}) {
  const id = useId();
  const [email, setEmail] = useState("");
  const [value, setValue] = useState<Typed>({ text: "", none: false });
  const [error, setError] = useState<string>();

  function submit(event: SubmitEvent) {
    event.preventDefault();
    const amount = limitOf(value);
    if (amount === undefined) {
      setError(refusedAmount("Their monthly limit"));
      return;
    }
    setError(undefined);
    onSave({
      people: [{ email: email.trim(), month_micro_usd: amount }],
    });
  }

  return (
    <form onSubmit={submit} noValidate>
      <fieldset disabled={saving} className="ai-person-form">
        <legend className="section-title">One person&apos;s own limit</legend>
        <p className="resource-help">
          It replaces the limit for each person, for that person alone.
        </p>
        <div className="resource-field resource-field-editable">
          <label className="resource-field-label" htmlFor={id}>
            Their email
          </label>
          <input
            id={id}
            className="field"
            type="email"
            autoComplete="off"
            value={email}
            onChange={(event) => {
              setEmail(event.target.value);
            }}
          />
        </div>
        <AmountField
          label="Their monthly limit"
          value={value}
          onChange={(next) => {
            setError(undefined);
            setValue(next);
          }}
        />
        {error !== undefined && (
          <p className="text-worse" role="alert">
            {error}
          </p>
        )}
        <div className="resource-actions">
          <button
            type="submit"
            className="mb-button"
            disabled={saving || email.trim() === ""}
          >
            Set their limit
          </button>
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
  saving = false,
  onSave,
}: {
  spending: Spending;
  locale: string;
  saving?: boolean;
  onSave: (change: Change) => void;
}) {
  const { project, people, person_month: everyone } = spending;
  return (
    <div className="resource-settings ai-spending">
      <section className="resource-section" aria-labelledby="ai-project">
        <header>
          <h2 className="section-title" id="ai-project">
            The project
          </h2>
          <p className="resource-help">
            Questions and search together. A day and a month start at midnight
            UTC.
          </p>
        </header>
        <div className="resource-usage-list">
          <SpendLine label="Today" line={project.day} locale={locale} />
          <SpendLine label="This month" line={project.month} locale={locale} />
        </div>
        <LimitsForm
          key={`${String(project.day.limit_micro_usd)} ${String(project.month.limit_micro_usd)}`}
          saving={saving}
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
          key={String(everyone.limit_micro_usd)}
          saving={saving}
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
      {people.length === 0 ? (
        <p className="resource-note">Nobody has asked this month.</p>
      ) : (
        <DataTable label="Spend by person" head={HEAD}>
          {people.map((person) => (
            <DataRow
              key={person.email}
              cells={[
                person.email,
                money(person.spent_micro_usd, locale),
                <span key="limit">
                  {person.limit_micro_usd === null
                    ? "No limit"
                    : money(person.limit_micro_usd, locale)}
                  {person.own_limit && (
                    <span className="resource-help"> · their own</span>
                  )}
                </span>,
                person.questions.toLocaleString(locale),
                person.marked_right.toLocaleString(locale),
              ]}
              actions={
                person.own_limit ? (
                  <ConfirmButton
                    label="Remove own limit"
                    name={`Remove the own limit of ${person.email}`}
                    question={`Put ${person.email} back on the limit for each person?`}
                    confirm="Remove"
                    disabled={saving}
                    onConfirm={() => {
                      onSave({
                        people: [{ email: person.email, default: true }],
                      });
                    }}
                  />
                ) : (
                  // An empty cell, so the row's line reaches the table's edge.
                  <></>
                )
              }
            />
          ))}
        </DataTable>
      )}
      <section className="resource-section">
        <PersonForm saving={saving} onSave={onSave} />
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
  const update = useMutation({
    mutationFn: (change: Change) =>
      read(api.PUT("/api/v1/ask-in-search/limits", { body: change })),
    onSuccess: (data) => {
      queryClient.setQueryData(aiSpendingQuery.queryKey, data);
    },
  });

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
        <>
          <AiSpendingView
            spending={spending.data}
            locale={locale}
            saving={update.isPending}
            onSave={(change) => {
              update.mutate(change);
            }}
          />
          <Refused error={update.error} />
        </>
      )}
    </Page>
  );
}
