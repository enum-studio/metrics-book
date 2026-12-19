import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Bell, Check, Hash, Mail, Users } from "lucide-react";
import { useEffect, useId, useState, type ReactNode } from "react";
import { ConfirmButton, stamp } from "../admin/ui";
import { Select } from "../shell/page";
import { SideSheet } from "../shell/side-sheet";
import { EmptyState, Loading } from "../shell/states";
import { sentence } from "../shell/text";
import { changeSentence } from "./alert-change";
import { useThresholdFormat } from "./alert-rule-summary";
import { AlertFilters, useFilterWords } from "./alert-filters";
import { AlertMetricInput } from "./alert-metric-input";
import {
  alertPreviewQuery,
  DRAFT_PERIODS,
  savedPreviewInput,
  type AlertCondition,
  type AlertFilter,
  type AlertPreviewInput,
} from "./alert-preview-data";
import { PreviewPane } from "./alert-preview-pane";
import type { RuleShape } from "./alert-row";
import { alertRuleStarter, type AlertRuleStarter } from "./alert-rule-starters";
import {
  farBound,
  GRAIN_ADVERB,
  isPercent,
  useMetricFacts,
  type Grain,
} from "./alert-words";
import { notificationSettingsQuery } from "./notification-data";
import {
  createPersonalAlert,
  personalAlertsQuery,
  removePersonalAlert,
  setPersonalAlertLimit,
  type PersonalAlert,
  type PersonalAlertInput,
} from "./personal-alert-data";
import { AlertFailure } from "./team-alerts";
import {
  createTeamAlert,
  deleteTeamAlert,
  teamHistoryQuery,
  updateTeamAlert,
  type AlertTeam,
  type TeamInput,
  type VisibleTeamAlert,
} from "./team-alert-data";

type Kind = "above" | "below" | "down" | "up" | "either" | "outside";
type Severity = PersonalAlertInput["severity"];
type Channel = "inbox" | "email" | "slack";
type Condition = AlertCondition | { outside: "expected" };

const KINDS: { kind: Kind; label: string }[] = [
  { kind: "above", label: "goes over" },
  { kind: "below", label: "goes under" },
  { kind: "down", label: "drops by" },
  { kind: "up", label: "rises by" },
  { kind: "either", label: "changes by" },
];
const SIGNS = { down: "-", up: "+", either: "±" } as const;
const DECIMAL = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u;
/** How many messages a limit allows, the count the database keeps. */
const MESSAGES = /^(?:[1-9]\d?|100)$/u;
const PERCENT = /^\d+(?:\.\d+)?$/u;
const METRIC = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/u;
const CHANNELS: { channel: Channel; label: string; icon: typeof Bell }[] = [
  { channel: "inbox", label: "In app", icon: Bell },
  { channel: "email", label: "Email", icon: Mail },
  { channel: "slack", label: "Slack", icon: Hash },
];

/** What the sheet edits: a new alert, the reader's own or a team's. */
export type EditorSubject =
  | { kind: "new"; metric?: string; starter?: AlertRuleStarter }
  | { kind: "personal"; alert: PersonalAlert }
  | { kind: "team"; alert: VisibleTeamAlert; team: AlertTeam };

function kindOf(when: Condition): Kind {
  if ("change" in when)
    return when.change.startsWith("-")
      ? "down"
      : when.change.startsWith("+")
        ? "up"
        : "either";
  if ("above" in when) return "above";
  if ("below" in when) return "below";
  return "outside";
}

/** The number a person typed for a rule's limit, in the units the screen shows. */
function typed(when: Condition, percent: boolean) {
  const shown = (value: number) =>
    String(percent ? Number((value * 100).toPrecision(12)) : value);
  if ("change" in when) return when.change.replace(/^[+\-±]|%$/gu, "");
  if ("above" in when) return shown(when.above);
  if ("below" in when) return shown(when.below);
  return "";
}

/** The condition the form says, or null while it says none the API takes. */
function conditionOf(
  kind: Kind,
  threshold: string,
  far: string,
  against: "prior_period" | "prior_year",
  percent: boolean,
): Condition | null {
  if (kind === "outside") return { outside: "expected" };
  const text = threshold.trim();
  if (kind === "down" || kind === "up" || kind === "either") {
    if (!PERCENT.test(text) || !Number.isFinite(Number(text))) return null;
    return { change: `${SIGNS[kind]}${text}%`, against };
  }
  if (!DECIMAL.test(text)) return null;
  const unit = (value: string) =>
    percent ? Number((Number(value) / 100).toPrecision(12)) : Number(value);
  const near = unit(text);
  const bound = far.trim();
  if (bound && !DECIMAL.test(bound)) return null;
  if (kind === "above") {
    if (!bound) return { above: near };
    return unit(bound) > near ? { above: near, at_most: unit(bound) } : null;
  }
  if (!bound) return { below: near };
  return unit(bound) < near ? { below: near, at_least: unit(bound) } : null;
}

/** What the form reads back of a saved condition nobody touched. */
function unchanged(when: Condition, percent: boolean) {
  const far = farBound(when);
  return conditionOf(
    kindOf(when),
    typed(when, percent && !("change" in when)),
    far === undefined
      ? ""
      : String(percent ? Number((far * 100).toPrecision(12)) : far),
    "change" in when ? when.against : "prior_period",
    percent,
  );
}

/** A value that settles a moment after the last change, so typing reads once. */
function useSettled<T>(value: T, delay = 450): T {
  const [settled, setSettled] = useState(value);
  const key = JSON.stringify(value);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setSettled(value);
    }, delay);
    return () => {
      window.clearTimeout(timer);
    };
    // The key stands for the value: a new object with the same contents waits on.
  }, [key, delay]);
  return settled;
}

function TeamHistory({ alert }: { alert: VisibleTeamAlert }) {
  const history = useQuery(teamHistoryQuery(alert));
  const format = useThresholdFormat(alert.metric);
  if (history.isPending) return <Loading what="alert history" />;
  if (history.isError) return <AlertFailure error={history.error} />;
  if (!history.data.history.length)
    return (
      <EmptyState title="No history yet">Changes will appear here.</EmptyState>
    );
  return (
    <ol className="grid gap-2">
      {history.data.history.map((entry, index) => (
        <li key={`${entry.at}:${String(index)}`}>
          {changeSentence(entry, Date.now(), format)}{" "}
          <time className="text-ink-secondary" dateTime={entry.at}>
            {stamp(entry.at)}
          </time>
        </li>
      ))}
    </ol>
  );
}

/** A choice of who gets the alert, drawn as a card. */
function Recipient({
  name,
  value,
  checked,
  disabled,
  onChange,
  mark,
  title,
  note,
}: {
  name: string;
  value: string;
  checked: boolean;
  disabled: boolean;
  onChange: () => void;
  mark: ReactNode;
  title: string;
  note: string;
}) {
  return (
    <label
      className={`relative grid min-h-24 cursor-pointer content-start gap-1 rounded-card border p-3 has-focus-visible:outline-2 has-focus-visible:outline-accent ${checked ? "border-accent bg-accent-soft" : "border-border bg-surface hover:bg-state-hover"} ${disabled && !checked ? "opacity-60" : ""}`}
    >
      <input
        type="radio"
        className="sr-only"
        name={name}
        value={value}
        checked={checked}
        disabled={disabled}
        onChange={onChange}
      />
      <span className="flex items-center justify-between">
        <span className="grid size-7 place-items-center rounded-full bg-accent-soft text-meta font-semibold text-accent">
          {mark}
        </span>
        {checked && (
          <Check size={16} className="text-accent" aria-hidden="true" />
        )}
      </span>
      <span className="font-semibold">{title}</span>
      <span className="text-meta text-ink-secondary">{note}</span>
    </label>
  );
}

/**
 * The alert sheet: the rule on the left, and on the right what it would
 * have done over its last periods, read live as the person looking. Below
 * 1024 px the preview follows the form.
 */
export function AlertEditor({
  subject,
  teams,
  me,
  delivery,
  opener,
  onClose,
  onDone,
}: {
  subject: EditorSubject;
  teams: readonly AlertTeam[];
  me: { name: string; initials: string };
  delivery: { available: readonly string[]; defaults: readonly string[] };
  opener: HTMLElement | null;
  onClose: () => void;
  /** Called with what happened, once a change is saved. */
  onDone: (notice: string) => void;
}) {
  const client = useQueryClient();
  const group = useId();
  const words = useFilterWords();
  const existing =
    subject.kind === "personal" || subject.kind === "team"
      ? subject.alert
      : undefined;
  const starter =
    subject.kind === "new" ? alertRuleStarter(subject.starter) : undefined;
  const editable = teams.filter((team) => team.can_edit && team.declared);
  const [label, setLabel] = useState(existing?.label ?? "");
  const [metric, setMetric] = useState(
    existing?.metric ?? (subject.kind === "new" ? (subject.metric ?? "") : ""),
  );
  const facts = useMetricFacts(metric.trim());
  const percent = isPercent(facts?.format ?? null);
  const [filters, setFilters] = useState<AlertFilter[]>(
    existing?.filters ?? [],
  );
  const [by, setBy] = useState<string | null>(existing?.by ?? null);
  const initialKind: Kind = existing
    ? kindOf(existing.when)
    : starter?.draft.condition === "decrease"
      ? "down"
      : starter?.draft.condition === "above"
        ? "above"
        : starter?.draft.condition === "outside"
          ? "outside"
          : "above";
  const [kind, setKind] = useState<Kind>(initialKind);
  // A saved limit is shown in the metric's units once its format is known.
  const [threshold, setThreshold] = useState<string | null>(
    existing ? null : (starter?.draft.threshold ?? ""),
  );
  const [far, setFar] = useState<string | null>(existing ? null : "");
  const [against, setAgainst] = useState<"prior_period" | "prior_year">(
    existing && "change" in existing.when
      ? existing.when.against
      : "prior_period",
  );
  const [grain, setGrain] = useState<Grain>(
    existing?.grain ?? (starter?.draft.grain as Grain | undefined) ?? "month",
  );
  const severity: Severity = existing?.severity ?? "warning";
  const [owner, setOwner] = useState(
    subject.kind === "team"
      ? subject.team.role
      : starter?.id === "outside_expected_range"
        ? (editable[0]?.role ?? "")
        : "",
  );
  const [channels, setChannels] = useState<Channel[] | null>(
    subject.kind === "personal" ? (subject.alert.channels ?? null) : null,
  );
  const limit = existing?.max_messages ?? null;
  const [limited, setLimited] = useState(limit !== null);
  const [messages, setMessages] = useState(String(limit?.count ?? 3));
  const [per, setPer] = useState<Grain>(limit?.per ?? "week");
  const messagesValid = !limited || MESSAGES.test(messages.trim());
  const maxMessages = limited ? { count: Number(messages.trim()), per } : null;
  const [enabled, setEnabled] = useState(
    subject.kind === "team" ? subject.alert.enabled : true,
  );
  const shownThreshold =
    threshold ??
    (existing && facts
      ? typed(existing.when, percent && !("change" in existing.when))
      : "");
  const existingFar = existing ? farBound(existing.when) : undefined;
  const shownFar =
    far ??
    (existingFar === undefined || !facts
      ? ""
      : String(
          percent ? Number((existingFar * 100).toPrecision(12)) : existingFar,
        ));
  const [ranged, setRanged] = useState(existingFar !== undefined);
  const team = owner ? teams.find((each) => each.role === owner) : undefined;
  const effectiveKind = kind === "outside" && !team ? "above" : kind;
  const when = conditionOf(
    effectiveKind,
    shownThreshold,
    ranged ? shownFar : "",
    against,
    percent,
  );
  const metricName = metric.trim();
  const fieldsKnown = facts !== undefined;
  const rule: RuleShape | null =
    when && METRIC.test(metricName)
      ? { metric: metricName, when, grain }
      : null;
  const draft: AlertPreviewInput | null =
    rule && fieldsKnown && facts.dated && when && !("outside" in when)
      ? {
          draft: {
            metric: metricName,
            when,
            grain,
            severity,
            ...(label.trim() && { label: label.trim() }),
            ...(filters.length > 0 && { filters }),
            ...(by && { by }),
          },
          periods: DRAFT_PERIODS,
        }
      : null;
  const settled = useSettled(draft);
  const waiting = !METRIC.test(metricName)
    ? "Choose a metric to see what this alert would have done."
    : !fieldsKnown
      ? "Reading the metric."
      : !facts.dated
        ? "This metric has no calendar date, so it cannot be checked over time."
        : when && "outside" in when
          ? "The preview cannot draw a metric's expected range yet."
          : "Enter a limit to see what this alert would have done.";
  const teamPreviewKey = () =>
    subject.kind === "team"
      ? alertPreviewQuery(
          savedPreviewInput({ kind: "team", id: subject.alert.id }),
        ).queryKey
      : null;
  const refresh = () =>
    Promise.all([
      client.invalidateQueries({ queryKey: personalAlertsQuery.queryKey }),
      client.invalidateQueries({
        queryKey: notificationSettingsQuery.queryKey,
      }),
      // Only an edited team alert keeps its id; every other save makes a new
      // rule whose preview is read fresh, so the list's others stay as read.
      ...(subject.kind === "team"
        ? [client.invalidateQueries({ queryKey: teamPreviewKey() ?? [] })]
        : []),
    ]);
  const personalInput = (): PersonalAlertInput | null =>
    when && !("outside" in when)
      ? {
          label: label.trim(),
          metric: metricName,
          when,
          grain,
          severity,
          filters,
          by,
          ...(maxMessages && { max_messages: maxMessages }),
          ...(channels !== null && { channels }),
        }
      : null;
  /** Whether the form says anything but another limit on messages. */
  const onlyLimit = (alert: PersonalAlert) =>
    JSON.stringify([
      label.trim(),
      metricName,
      when,
      grain,
      filters,
      by,
      channels && [...channels].sort(),
    ]) ===
    JSON.stringify([
      alert.label,
      alert.metric,
      unchanged(alert.when, percent),
      alert.grain,
      alert.filters,
      alert.by,
      alert.channels && [...alert.channels].sort(),
    ]);
  const save = useMutation({
    mutationFn: async (): Promise<string> => {
      if (when === null) throw new Error("The alert is not complete.");
      if (subject.kind === "team") {
        await updateTeamAlert(subject.alert, {
          revision: subject.alert.revision,
          label: label.trim(),
          when,
          grain,
          severity,
          filters,
          by,
          max_messages: maxMessages,
          enabled,
        });
        return `Saved ${label.trim()} for ${sentence(subject.team.role)}.`;
      }
      if (team) {
        const body: TeamInput = {
          label: label.trim(),
          metric: metricName,
          when,
          grain,
          severity,
          ...(filters.length > 0 && { filters }),
          ...(by && { by }),
          ...(maxMessages && { max_messages: maxMessages }),
        };
        const { alert } = await createTeamAlert(team.role, body);
        return `Created ${alert.label ?? label.trim()}. All ${String(alert.recipient_count)} people in ${sentence(alert.team)} get it.`;
      }
      if (subject.kind === "personal" && onlyLimit(subject.alert)) {
        await setPersonalAlertLimit(subject.alert.id, maxMessages);
        return `Saved ${subject.alert.label}.`;
      }
      const input = personalInput();
      if (input === null) throw new Error("The alert is not complete.");
      // Any other change of a personal alert replaces it with a new one.
      await createPersonalAlert(input);
      if (subject.kind === "personal") {
        // The new alert exists now: a failed removal must not leave the sheet
        // open, or each retry would make one more copy.
        try {
          await removePersonalAlert(subject.alert.id);
        } catch {
          return `Saved ${input.label} as a new alert, but the old one could not be removed. Remove it from Made by you.`;
        }
        return `Saved ${input.label}.`;
      }
      return `${input.label} is on. Only you get it.`;
    },
    onSuccess: async (notice) => {
      await refresh();
      onDone(notice);
    },
  });
  const remove = useMutation({
    mutationFn: async () => {
      if (subject.kind === "team") {
        await deleteTeamAlert(subject.alert);
        return `Deleted ${subject.alert.label} for everyone in ${sentence(subject.team.role)}.`;
      }
      if (subject.kind === "personal") {
        await removePersonalAlert(subject.alert.id);
        return `Removed ${subject.alert.label}.`;
      }
      return "";
    },
    onSuccess: async (notice) => {
      // A deleted alert's preview is dropped, not read again: it is gone.
      const gone = teamPreviewKey();
      if (gone) client.removeQueries({ queryKey: gone });
      await refresh();
      onDone(notice);
    },
  });
  const valid =
    label.trim().length > 0 &&
    METRIC.test(metricName) &&
    fieldsKnown &&
    when !== null &&
    messagesValid &&
    (team !== undefined || !("outside" in when));
  const busy = save.isPending || remove.isPending;
  const fields = facts?.fields ?? [];
  const splits = fields.slice(0, 2);
  const moreSplits = fields.slice(2);
  const filtersText = filters.map(words).join(", ").toLowerCase();
  const title =
    subject.kind === "new" ? "New alert" : `Edit ${existing?.label ?? "alert"}`;
  const unit =
    effectiveKind === "down" ||
    effectiveKind === "up" ||
    effectiveKind === "either" ||
    percent
      ? "%"
      : "";
  return (
    <SideSheet
      label={title}
      heading={<span className="font-semibold text-ink">{title}</span>}
      opener={opener}
      onClose={onClose}
      width="sm:max-w-[min(64rem,100%)]"
      footer={
        <>
          <p className="mr-auto hidden self-center text-meta text-ink-secondary sm:block">
            Checked each time the data updates
          </p>
          {/* Below sm the note is hidden, so this keeps the buttons right. */}
          <span className="mr-auto sm:hidden" aria-hidden="true" />
          {existing && (
            <ConfirmButton
              label="Delete"
              question={
                subject.kind === "team"
                  ? `Delete ${existing.label} for everyone in ${sentence(subject.team.role)}?`
                  : `Delete ${existing.label}? Future checks stop sending it.`
              }
              confirm="Delete alert"
              disabled={busy}
              onConfirm={() => {
                remove.mutate();
              }}
            />
          )}
          <button
            type="button"
            className="mb-button"
            disabled={busy}
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="submit"
            form={`${group}-form`}
            className="mb-button primary"
            disabled={!valid || busy}
          >
            {save.isPending
              ? "Saving…"
              : subject.kind === "new"
                ? "Create alert"
                : "Save changes"}
          </button>
        </>
      }
    >
      <div className="-mx-5 -my-4 grid min-h-full lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
        <form
          id={`${group}-form`}
          className="grid content-start gap-5 px-5 py-5"
          onSubmit={(event) => {
            event.preventDefault();
            if (valid && !busy) save.mutate();
          }}
        >
          <label className="grid gap-1.5">
            <span className="sr-only">Name</span>
            <input
              data-first
              className="field text-lg"
              name="label"
              autoComplete="off"
              placeholder="Name this alert"
              maxLength={120}
              value={label}
              onChange={(event) => {
                setLabel(event.target.value);
              }}
            />
          </label>
          <div className="grid gap-2">
            <fieldset
              disabled={busy || subject.kind !== "new"}
              className="min-w-0"
            >
              <AlertMetricInput
                label="Watch"
                demo={false}
                value={metric}
                onChange={(value) => {
                  setMetric(value);
                  setFilters([]);
                  setBy(null);
                }}
              />
            </fieldset>
            <AlertFilters
              facts={facts}
              filters={filters}
              onChange={setFilters}
              disabled={busy}
            />
          </div>
          {fields.length > 0 && (
            <div
              className="mb-segmented max-w-full flex-wrap self-start"
              role="group"
              aria-label="Check the total or each value"
            >
              {[null, ...splits].map((field) => (
                <button
                  key={field ?? "total"}
                  type="button"
                  aria-pressed={by === field}
                  disabled={busy}
                  onClick={() => {
                    setBy(field);
                  }}
                >
                  {field === null
                    ? "Total"
                    : `Each ${facts?.fieldName(field) ?? field}`}
                </button>
              ))}
              {moreSplits.length > 0 && (
                <Select
                  aria-label="Each value of another field"
                  value={by !== null && moreSplits.includes(by) ? by : ""}
                  disabled={busy}
                  onChange={(event) => {
                    setBy(event.target.value || null);
                  }}
                >
                  <option value="">More</option>
                  {moreSplits.map((field) => (
                    <option key={field} value={field}>
                      Each {facts?.fieldName(field) ?? field}
                    </option>
                  ))}
                </Select>
              )}
            </div>
          )}
          <fieldset className="grid gap-2" disabled={busy}>
            <legend className="mb-2 font-semibold">Alert when it</legend>
            {/* On a phone the condition takes its own line, so it reads whole. */}
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,0.8fr)_minmax(0,1fr)] [&>:first-child]:col-span-2 sm:[&>:first-child]:col-span-1">
              <Select
                aria-label="Condition"
                value={effectiveKind}
                onChange={(event) => {
                  setKind(event.target.value as Kind);
                  setRanged(false);
                  setFar("");
                }}
              >
                {KINDS.map((each) => (
                  <option key={each.kind} value={each.kind}>
                    {each.label}
                  </option>
                ))}
                {team && (
                  <option value="outside">leaves its expected range</option>
                )}
              </Select>
              {effectiveKind === "outside" ? (
                <span />
              ) : (
                <span className="relative">
                  <input
                    className="field w-full pr-7 text-right tabular-nums"
                    aria-label="Limit"
                    inputMode="decimal"
                    value={shownThreshold}
                    onChange={(event) => {
                      setThreshold(event.target.value);
                    }}
                  />
                  {unit && (
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-y-0 right-2.5 grid place-items-center text-ink-muted"
                    >
                      {unit}
                    </span>
                  )}
                </span>
              )}
              <Select
                aria-label="How often"
                value={grain}
                onChange={(event) => {
                  setGrain(event.target.value as Grain);
                }}
              >
                {(["day", "week", "month"] as const).map((each) => (
                  <option key={each} value={each}>
                    {GRAIN_ADVERB[each]}
                  </option>
                ))}
              </Select>
            </div>
            {(effectiveKind === "down" ||
              effectiveKind === "up" ||
              effectiveKind === "either") && (
              <Select
                aria-label="Compared with"
                value={against}
                onChange={(event) => {
                  setAgainst(event.target.value as typeof against);
                }}
              >
                <option value="prior_period">on the {grain} before</option>
                <option value="prior_year">
                  on the same {grain} last year
                </option>
              </Select>
            )}
            {(effectiveKind === "above" || effectiveKind === "below") &&
              (ranged ? (
                <label className="flex items-center gap-2">
                  <span className="shrink-0 text-ink-secondary">
                    {effectiveKind === "above"
                      ? "and stays at most"
                      : "and stays at least"}
                  </span>
                  <span className="relative w-28">
                    <input
                      className="field w-full pr-7 text-right tabular-nums"
                      inputMode="decimal"
                      aria-label={
                        effectiveKind === "above" ? "At most" : "At least"
                      }
                      value={shownFar}
                      onChange={(event) => {
                        setFar(event.target.value);
                      }}
                    />
                    {unit && (
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-y-0 right-2.5 grid place-items-center text-ink-muted"
                      >
                        {unit}
                      </span>
                    )}
                  </span>
                  <button
                    type="button"
                    className="link"
                    onClick={() => {
                      setRanged(false);
                      setFar("");
                    }}
                  >
                    Remove
                  </button>
                </label>
              ) : (
                <button
                  type="button"
                  className="link justify-self-start"
                  onClick={() => {
                    setRanged(true);
                  }}
                >
                  Add {effectiveKind === "above" ? "an upper" : "a lower"} bound
                </button>
              ))}
            {ranged && shownFar.trim() !== "" && when === null && (
              <p className="text-worse" role="alert">
                {effectiveKind === "above"
                  ? `Use a number above ${shownThreshold}.`
                  : `Use a number below ${shownThreshold}.`}
              </p>
            )}
          </fieldset>
          <fieldset
            className="grid gap-2"
            disabled={busy || subject.kind !== "new"}
          >
            <legend className="mb-2 font-semibold">Send to</legend>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {(subject.kind === "new" || subject.kind === "personal") && (
                <Recipient
                  name={`${group}-owner`}
                  value=""
                  checked={owner === ""}
                  disabled={subject.kind !== "new"}
                  onChange={() => {
                    setOwner("");
                  }}
                  mark={me.initials || "Me"}
                  title="Me"
                  note={me.name || "Only you"}
                />
              )}
              {(subject.kind === "team"
                ? [subject.team]
                : subject.kind === "new"
                  ? editable
                  : []
              ).map((each) => (
                <Recipient
                  key={each.role}
                  name={`${group}-owner`}
                  value={each.role}
                  checked={owner === each.role}
                  disabled={subject.kind !== "new"}
                  onChange={() => {
                    setOwner(each.role);
                  }}
                  mark={<Users size={14} aria-hidden="true" />}
                  title={sentence(each.role)}
                  note={`${String(each.member_count)} ${each.member_count === 1 ? "person" : "people"}`}
                />
              ))}
            </div>
            {team && (
              <p className="text-meta text-ink-secondary">
                Everyone in {sentence(team.role)} gets it the way they chose in{" "}
                <Link className="link" to="/settings/notifications">
                  Notification settings
                </Link>
                , and can mute it for themselves.
              </p>
            )}
          </fieldset>
          {!team && (
            <fieldset className="grid gap-2" disabled={busy}>
              <legend className="mb-2 font-semibold">By</legend>
              <div className="flex flex-wrap gap-2">
                {CHANNELS.filter(({ channel }) =>
                  delivery.available.includes(channel),
                ).map(({ channel, label: name, icon: Icon }) => {
                  const chosen = channels ?? (delivery.defaults as Channel[]);
                  const on = chosen.includes(channel);
                  return (
                    <button
                      key={channel}
                      type="button"
                      className={`chip ${on ? "on" : ""}`}
                      aria-pressed={on}
                      onClick={() => {
                        setChannels(
                          on
                            ? chosen.filter((each) => each !== channel)
                            : [...chosen, channel],
                        );
                      }}
                    >
                      <Icon size={15} aria-hidden="true" />
                      {name}
                    </button>
                  );
                })}
              </div>
              {channels !== null && channels.length === 0 && (
                <p className="text-meta text-ink-secondary">
                  With no way chosen, this alert is muted.
                </p>
              )}
            </fieldset>
          )}
          <fieldset className="grid gap-2" disabled={busy}>
            <legend className="sr-only">Limit messages</legend>
            <label className="flex items-center gap-2 justify-self-start">
              <input
                type="checkbox"
                role="switch"
                className="switch"
                checked={limited}
                onChange={() => {
                  setLimited(!limited);
                }}
              />
              Limit messages
            </label>
            {limited && (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-ink-secondary">At most</span>
                  <input
                    className="field w-16 text-right tabular-nums"
                    aria-label="Number of messages"
                    inputMode="numeric"
                    maxLength={3}
                    value={messages}
                    aria-invalid={!messagesValid}
                    aria-describedby={`${group}-messages`}
                    onChange={(event) => {
                      setMessages(event.target.value);
                    }}
                  />
                  <span className="text-ink-secondary">a</span>
                  <Select
                    aria-label="Day, week or month"
                    value={per}
                    onChange={(event) => {
                      setPer(event.target.value as Grain);
                    }}
                  >
                    {(["day", "week", "month"] as const).map((each) => (
                      <option key={each} value={each}>
                        {each}
                      </option>
                    ))}
                  </Select>
                </div>
                {messagesValid ? (
                  <p
                    id={`${group}-messages`}
                    className="text-meta text-ink-secondary"
                  >
                    Counts emails and Slack messages separately
                    {team ? " for each person" : ""}. The last one says so.
                    Metrics Book still shows everything, and a daily digest
                    still comes.
                  </p>
                ) : (
                  <p
                    id={`${group}-messages`}
                    className="text-worse"
                    role="alert"
                  >
                    Use a whole number from 1 to 100.
                  </p>
                )}
              </>
            )}
          </fieldset>
          {subject.kind === "team" && (
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                role="switch"
                className="switch"
                checked={enabled}
                disabled={busy}
                onChange={() => {
                  setEnabled(!enabled);
                }}
              />
              On for everyone in {sentence(subject.team.role)}
            </label>
          )}
          {subject.kind === "team" && (
            <details>
              <summary className="cursor-pointer text-ink-secondary">
                History
              </summary>
              <div className="pt-2">
                <TeamHistory alert={subject.alert} />
              </div>
            </details>
          )}
          <AlertFailure error={save.error ?? remove.error} />
        </form>
        <aside
          aria-label="Preview"
          className="grid content-start gap-4 border-t border-border bg-sunken px-5 py-5 lg:border-t-0 lg:border-l"
        >
          <PreviewPane
            input={settled}
            rule={rule}
            facts={facts}
            filtersText={filtersText}
            waiting={waiting}
            audience={
              team
                ? sentence(team.role)
                : subject.kind === "team"
                  ? sentence(subject.team.role)
                  : "you"
            }
          />
        </aside>
      </div>
    </SideSheet>
  );
}
