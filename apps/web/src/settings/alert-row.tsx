import { useQuery } from "@tanstack/react-query";
import { Bell, Hash, Mail } from "lucide-react";
import type { ReactNode } from "react";
import { ApiError } from "../api/client";
import { Hint } from "../shell/hint";
import { sentence } from "../shell/text";
import { RuleSpark, limitOf } from "./alert-charts";
import {
  alertPreviewQuery,
  type AlertCondition,
  type AlertFilter,
  type AlertPreviewInput,
} from "./alert-preview-data";
import { useNameOf } from "../pages/value-names";
import {
  inPeriod,
  latestFigure,
  latestName,
  limitText,
  ruleSentence,
  useMetricFacts,
  useNumbers,
  type Grain,
} from "./alert-words";
import "./alert-rules.css";

const CHANNELS: Partial<Record<string, { icon: typeof Bell; label: string }>> =
  {
    inbox: { icon: Bell, label: "In app" },
    email: { icon: Mail, label: "Email" },
    slack: { icon: Hash, label: "Slack" },
  };

/** How an alert reaches the reader: one icon a channel, or that it is muted. */
function Channels({ channels }: { channels: readonly string[] }) {
  if (channels.length === 0)
    return <span className="text-meta text-ink-muted">Muted</span>;
  return (
    <span className="inline-flex gap-2 text-ink-muted">
      {channels.map((channel) => {
        const known = CHANNELS[channel];
        const label = known?.label ?? sentence(channel);
        const Icon = known?.icon ?? Bell;
        return (
          <span key={channel} title={label}>
            <Icon size={13} strokeWidth={1.8} aria-hidden="true" />
            <span className="sr-only">{label}</span>
          </span>
        );
      })}
    </span>
  );
}

/** A group of alerts with one owner: the reader, a team or the project. */
export function AlertGroup({
  title,
  label = title,
  hint,
  children,
}: {
  title: string;
  /** The section's name, when it is not the title. */
  label?: string;
  /** Who gets these and who can change them. */
  hint?: string;
  children: ReactNode;
}) {
  return (
    <section aria-label={label} className="grid min-w-0 gap-2">
      <div className="flex items-center gap-1.5 px-1">
        <h2 className="section-title text-ink-secondary">{title}</h2>
        {hint !== undefined && <Hint about={title}>{hint}</Hint>}
      </div>
      <ul className="alert-list min-w-0 divide-y divide-border overflow-hidden rounded-card border border-border bg-surface">
        {children}
      </ul>
    </section>
  );
}

/** What a saved rule is, for its sentence and its numbers. */
export type RuleShape = {
  metric: string;
  when: AlertCondition | { outside: "expected" };
  grain: Grain;
};

/** A rule in one plain sentence, in the metric's own names and units. */
export function RuleSentence({
  rule,
}: {
  rule: RuleShape & { filters?: readonly AlertFilter[]; by?: string | null };
}) {
  const facts = useMetricFacts(rule.metric);
  const format = useNumbers(facts?.format);
  const nameOf = useNameOf();
  return <>{ruleSentence(rule, facts, format.value, nameOf)}</>;
}

/**
 * A rule's trend and its latest number, read as the person looking. A rule
 * the reader may not see the number of shows no number.
 */
export function RuleNumbers({
  input,
  rule,
  quiet,
}: {
  input: AlertPreviewInput | null;
  rule: RuleShape;
  quiet: boolean;
}) {
  const preview = useQuery({
    ...alertPreviewQuery(input ?? { rule: "" }),
    enabled: input !== null,
  });
  const facts = useMetricFacts(rule.metric);
  const format = useNumbers(preview.data?.format ?? facts?.format);
  if (input === null) return <div className="alert-trend" />;
  if (preview.isPending)
    return (
      <>
        <div className="alert-trend">
          <span className="block h-8 w-full animate-pulse rounded bg-sunken" />
        </div>
        <div className="alert-figure">
          <span className="sr-only">Checking the latest numbers</span>
        </div>
      </>
    );
  if (preview.isError || preview.data.masked) {
    const hidden =
      preview.data?.masked === true ||
      (preview.error instanceof ApiError && preview.error.status === 404);
    return (
      <>
        <div className="alert-trend" />
        <p className="alert-figure text-meta text-ink-muted">
          {hidden
            ? "The numbers are hidden from you"
            : "The numbers could not be read now"}
        </p>
      </>
    );
  }
  const data = preview.data;
  const by = data.rule.by;
  const noun = by
    ? (facts?.fieldName(by.split(", ")[0] ?? by) ?? "value")
    : "value";
  const figure = latestFigure(data, rule.when, noun, format);
  const latest = data.periods.at(-1);
  const period = latest ? latestName(rule.grain, latest.start) : "";
  const limit = limitText(rule.when, format.value);
  const caption =
    by !== null
      ? `${"below" in rule.when ? "under" : "change" in rule.when ? "past" : "over"} ${limit} ${inPeriod(period)}`
      : limitOf(rule.when) === null
        ? period
        : `${period}, limit ${limit}`;
  return (
    <>
      <div className="alert-trend">
        <RuleSpark
          preview={data}
          when={rule.when}
          quiet={quiet}
          label={
            by !== null
              ? `How many were over in each of the last ${String(data.periods.length)} periods`
              : `The last ${String(data.periods.length)} periods against the limit`
          }
        />
      </div>
      <div className="alert-figure min-w-0">
        {figure && (
          <p
            className={`text-lg leading-tight font-semibold tabular-nums ${quiet ? "text-ink-muted" : figure.over ? "text-worse" : "text-ink"}`}
          >
            {figure.text}
          </p>
        )}
        <p className="text-meta text-ink-secondary">{caption}</p>
      </div>
    </>
  );
}

/**
 * One alert: its name and what it watches in a sentence, its trend and
 * latest number, who it reaches and how, and whether the reader gets it.
 * The name opens it.
 */
export function AlertRow({
  title,
  titleName,
  detail,
  meta,
  numbers,
  marks,
  reaches,
  channels,
  notify,
  onOpen,
  quiet = false,
  children,
}: {
  title: ReactNode;
  /** The exact name, where the title reads it as words. */
  titleName?: string;
  detail?: ReactNode;
  meta?: ReactNode;
  /** The trend and the latest number: a RuleNumbers. */
  numbers?: ReactNode;
  /** The initials or icons of whoever it reaches. */
  marks: readonly ReactNode[];
  reaches: ReactNode;
  /** Left out where the screen cannot tell that it reaches the reader. */
  channels?: readonly string[];
  notify: {
    label: string;
    checked: boolean;
    disabled?: boolean;
    onChange: () => void;
  };
  /** Opens the alert; the button is where focus returns. */
  onOpen?: (opener: HTMLElement) => void;
  /** Paused or muted: drawn back, still readable. */
  quiet?: boolean;
  children?: ReactNode;
}) {
  const tone = quiet ? "text-ink-muted" : "text-ink";
  return (
    <li className="alert-row">
      <div className="alert-name min-w-0 wrap-anywhere">
        <h3 className={`font-semibold ${tone}`} title={titleName}>
          {onOpen ? (
            <button
              type="button"
              className="alert-open text-left hover:underline"
              onClick={(event) => {
                onOpen(event.currentTarget);
              }}
            >
              {title}
            </button>
          ) : (
            title
          )}
        </h3>
        {detail !== undefined && (
          <p className={quiet ? "text-ink-muted" : "text-ink-secondary"}>
            {detail}
          </p>
        )}
        {meta !== undefined && (
          <p className="text-meta text-ink-muted">{meta}</p>
        )}
      </div>
      {numbers ?? (
        <>
          <div className="alert-trend" />
          <div className="alert-figure" />
        </>
      )}
      <div className="alert-who flex min-w-0 items-center gap-2.5">
        <span className="flex shrink-0 -space-x-1.5" aria-hidden="true">
          {marks.map((mark, index) => (
            <span
              key={index}
              className={`grid size-7 place-items-center rounded-full border-2 border-surface bg-accent-soft text-meta font-semibold text-accent ${quiet ? "opacity-60" : ""}`}
            >
              {mark}
            </span>
          ))}
        </span>
        <span className="grid min-w-0">
          <span className={`truncate ${tone}`}>{reaches}</span>
          {channels && <Channels channels={channels} />}
        </span>
      </div>
      <div className="alert-switch">
        <input
          type="checkbox"
          role="switch"
          className="switch"
          aria-label={notify.label}
          checked={notify.checked}
          disabled={notify.disabled}
          onChange={notify.onChange}
        />
      </div>
      {children !== undefined && children !== false && (
        <div className="alert-more min-w-0">{children}</div>
      )}
    </li>
  );
}
