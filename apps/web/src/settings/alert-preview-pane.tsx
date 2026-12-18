import { useQuery } from "@tanstack/react-query";
import { Bell } from "lucide-react";
import { ApiError } from "../api/client";
import { useNameOf } from "../pages/value-names";
import { RequestFailure } from "../shell/states";
import { Backtest, LimitBars, LimitLine } from "./alert-charts";
import {
  alertPreviewQuery,
  type AlertPreview,
  type AlertPreviewInput,
  type PreviewGroup,
} from "./alert-preview-data";
import type { RuleShape } from "./alert-row";
import {
  counted,
  inPeriod,
  latestFigure,
  latestName,
  namedPeriod,
  limitText,
  type MetricFacts,
  useNumbers,
  isPercent,
} from "./alert-words";

/** Shown values of a breakdown at most, the rest counted. */
/** How many values a preview draws as bars; the rest are counted. */
export const SHOWN_GROUPS = 8;

/** A group's name: its breakdown value as pages name it. */
export function useGroupName() {
  const nameOf = useNameOf();
  return (group: PreviewGroup) => {
    const entries = Object.entries(group.by);
    if (entries.length === 0) return "Total";
    return entries
      .map(([field, value]) =>
        value === null
          ? "No value"
          : typeof value === "boolean"
            ? value
              ? "Yes"
              : "No"
            : nameOf(value, field),
      )
      .join(", ");
  };
}

/** Over, under or past the limit, as the rule's condition reads. */
export const pastWord = (when: RuleShape["when"]) =>
  "below" in when ? "under" : "change" in when ? "past" : "over";

/**
 * The headline, chart and message of a preview: what is over the limit now,
 * as the person looking may see it.
 */
export function PreviewNow({
  preview,
  rule,
  facts,
  filtersText,
  past = false,
}: {
  preview: AlertPreview;
  rule: RuleShape;
  facts: MetricFacts | undefined;
  /** What the rule is limited to, in words: "jackets and shoes". */
  filtersText?: string;
  /** The preview reads a period a notification named, not the latest. */
  past?: boolean;
}) {
  const format = useNumbers(preview.format ?? facts?.format);
  const groupName = useGroupName();
  const by = preview.rule.by;
  const noun = by ? (facts?.fieldName(by) ?? "value") : "value";
  const latest = preview.periods.at(-1);
  const period = latest ? namedPeriod(rule.grain, latest.start, past) : "";
  const limit = limitText(rule.when, format.value);
  const metric = facts?.label ?? preview.rule.metric;
  const figure = latestFigure(preview, rule.when, noun, format);
  const groupText = (group: PreviewGroup) =>
    "change" in rule.when
      ? group.change === null
        ? "No comparison"
        : format.change(group.change)
      : group.value === null
        ? "No value"
        : format.value(group.value);
  const changes = "change" in rule.when;
  const tickText = changes ? format.changeTick : format.tick;
  const countable =
    !changes && !isPercent(preview.format ?? facts?.format ?? null);
  if (by !== null) {
    const over = latest?.over ?? 0;
    const groups = preview.latest.groups.slice(0, SHOWN_GROUPS);
    const rest = (preview.latest.groups_total ?? 0) - groups.length;
    return (
      <div className="grid gap-4">
        <div>
          <p className="text-xl font-semibold">
            <span className={over > 0 ? "text-worse" : ""}>
              {over === 0 ? `No ${noun}` : counted(over, noun)}
            </span>{" "}
            {past ? (over > 1 ? "were" : "was") : over > 1 ? "are" : "is"}{" "}
            {pastWord(rule.when)} {limit}
            {past ? "" : " now"}
          </p>
          <p className="text-ink-secondary">
            {metric} {inPeriod(period)}
            {filtersText ? `, ${filtersText}` : ""}
          </p>
        </div>
        {groups.length > 0 ? (
          <LimitBars
            groups={groups}
            when={rule.when}
            name={groupName}
            text={groupText}
            limitText={limit}
            tickText={tickText}
            countable={countable}
            label={`${metric} for each ${noun} ${inPeriod(period)}, against the limit of ${limit}`}
          />
        ) : (
          <p className="text-ink-secondary">No values {inPeriod(period)}.</p>
        )}
        {rest > 0 && (
          <p className="text-meta text-ink-secondary">
            And {counted(rest, noun)} more
          </p>
        )}
      </div>
    );
  }
  return (
    <div className="grid gap-4">
      <div>
        <p className="text-xl font-semibold">
          <span className={figure?.over ? "text-worse" : ""}>
            {figure?.text ?? "No value"}
          </span>{" "}
          {"change" in rule.when
            ? rule.when.against === "prior_year"
              ? `on the same ${rule.grain} last year`
              : `on the ${rule.grain} before`
            : ""}
        </p>
        <p className="text-ink-secondary">
          {`${metric} ${inPeriod(period)}, ${figure?.over ? pastWord(rule.when) : "within"} your limit of ${limit}`}
        </p>
      </div>
      <LimitLine
        preview={preview}
        when={rule.when}
        grain={rule.grain}
        limitText={limit}
        tickText={tickText}
        countable={countable}
        label={`${metric} in each of the last ${String(preview.periods.length)} periods, against the limit of ${limit}`}
      />
    </div>
  );
}

/** The notification a recipient would get for the latest period, as it reads. */
export function PreviewMessage({
  preview,
  rule,
  facts,
}: {
  preview: AlertPreview;
  rule: RuleShape;
  facts: MetricFacts | undefined;
}) {
  const format = useNumbers(preview.format ?? facts?.format);
  const groupName = useGroupName();
  const latest = preview.periods.at(-1);
  const period = latest ? latestName(rule.grain, latest.start) : "";
  const limit = limitText(rule.when, format.value);
  const metric = facts?.label ?? preview.rule.metric;
  const by = preview.rule.by;
  const noun = by ? (facts?.fieldName(by) ?? "value") : "value";
  const fired = latest?.fired === true;
  let title: string;
  let body: string;
  if (!fired) {
    const count = preview.periods.slice(-6).filter((each) => each.fired).length;
    title = `Nothing to send for ${period}`;
    body =
      count === 0
        ? `It stayed within ${limit} in each of the last ${String(Math.min(6, preview.periods.length))} periods.`
        : `It would have alerted you in ${String(count)} of the last ${String(Math.min(6, preview.periods.length))} periods.`;
  } else if (by !== null) {
    const over = preview.latest.groups.filter((group) => group.triggered);
    title = `${counted(over.length, noun)} ${pastWord(rule.when)} ${limit}`;
    const named = over
      .slice(0, 5)
      .map(
        (group) =>
          `${groupName(group)} ${"change" in rule.when ? (group.change === null ? "" : format.change(group.change)) : group.value === null ? "" : format.value(group.value)}`,
      );
    body =
      named.join(", ") +
      (over.length > 5 ? `, and ${String(over.length - 5)} more` : "");
  } else {
    const figure = latestFigure(preview, rule.when, noun, format);
    title =
      "change" in rule.when
        ? `${metric} ${figure?.text ?? ""} ${"against" in rule.when && rule.when.against === "prior_year" ? "on the same period last year" : "on the period before"}`
        : `${metric} is ${figure?.text ?? ""}`;
    body = `${pastWord(rule.when).charAt(0).toUpperCase()}${pastWord(rule.when).slice(1)} ${limit} ${inPeriod(period)}`;
  }
  return (
    <div className="flex items-start gap-3">
      <span
        aria-hidden="true"
        className={`grid size-9 shrink-0 place-items-center rounded-full ${fired ? "bg-worse-soft text-worse" : "bg-sunken text-ink-muted"}`}
      >
        <Bell size={16} />
      </span>
      <div className="min-w-0">
        <p className="font-semibold">{title}</p>
        <p className="text-ink-secondary">{body}</p>
      </div>
    </div>
  );
}

/** The answer, or why there is none, of one preview read. */
export function usePreview(input: AlertPreviewInput | null) {
  return useQuery({
    ...alertPreviewQuery(input ?? { rule: "" }),
    enabled: input !== null,
  });
}

/** The right side of the alert sheet: the live preview of a draft. */
export function PreviewPane({
  input,
  rule,
  facts,
  filtersText,
  waiting,
  audience = "you",
}: {
  input: AlertPreviewInput | null;
  rule: RuleShape | null;
  facts: MetricFacts | undefined;
  filtersText?: string;
  /** Why nothing is read yet, in words. */
  waiting: string;
  /** Who the alert tells: the person, or a team's members. */
  audience?: string;
}) {
  const preview = usePreview(input);
  const card = "grid gap-3 rounded-card border border-border bg-surface p-4";
  if (input === null || rule === null)
    return (
      <div className={card}>
        <p className="text-ink-secondary">{waiting}</p>
      </div>
    );
  if (preview.isPending)
    return (
      <div className={card} aria-busy="true">
        <p className="text-ink-secondary" role="status">
          Reading the last periods
        </p>
        <span className="block h-32 animate-pulse rounded bg-sunken" />
      </div>
    );
  if (preview.isError)
    return (
      <div className={card}>
        {preview.error instanceof ApiError && preview.error.status === 404 ? (
          <p className="text-ink-secondary">
            You can't see the numbers of this metric with these filters, so
            there is nothing to preview.
          </p>
        ) : (
          <RequestFailure error={preview.error} />
        )}
      </div>
    );
  const data = preview.data;
  // The rule the numbers were read for, not the form's newer one: while a
  // change waits for its own answer, the old answer keeps its own words.
  const drawn: RuleShape = {
    metric: data.rule.metric,
    when: data.rule.when as RuleShape["when"],
    grain: data.rule.grain,
  };
  if (data.masked)
    return (
      <div className={card}>
        <p className="text-ink-secondary">
          This metric's numbers are hidden from you, so the preview shows none.
        </p>
      </div>
    );
  const shown = Math.min(6, data.periods.length);
  const fired = data.periods.slice(-6).filter((each) => each.fired).length;
  const grainWord = { day: "days", week: "weeks", month: "months" }[
    drawn.grain
  ];
  return (
    <div className="grid gap-4">
      <section className={card} aria-label="Now">
        <PreviewNow
          preview={data}
          rule={drawn}
          facts={facts}
          filtersText={filtersText}
        />
      </section>
      <section className={card} aria-label="The last periods">
        <p className="font-semibold">
          Would have alerted {audience} in {String(fired)} of {String(shown)}{" "}
          {grainWord}
        </p>
        <Backtest preview={data} grain={drawn.grain} />
      </section>
      <section className={card} aria-label="What you get">
        <p className="text-meta text-ink-secondary">What you get</p>
        <PreviewMessage preview={data} rule={drawn} facts={facts} />
      </section>
    </div>
  );
}
