import { formatValue } from "@metrics-book/charts";
import { CircleHelp } from "lucide-react";
import { FollowUp } from "./follow-up";
import { BellRing, CheckCheck, SlidersHorizontal } from "lucide-react";
import { useMemo } from "react";
import { type PageAction, PageActions } from "../shell/page-actions";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { api, read } from "../api/client";
import type { operations } from "../api/schema";
import { metricQuery } from "../catalog/values/queries";
import { brandQuery } from "../shell/brand";
import { calendarDate, dayHeading, localDay } from "../shell/dates";
import { EmptyState, Loading } from "../shell/states";
import { BlockFailure } from "../pages/blocks/state";
import { choiceWords, readable, sentence } from "../shell/text";
import { AnswerLink } from "../shell/ui";
import { inboxQuery, type Undelivered } from "./data";
import { NotDelivered } from "./not-delivered";
import { useWaiting, Waiting } from "./waiting";
import { useNameOf } from "../pages/value-names";

type Notification =
  operations["list_notifications"]["responses"][200]["content"]["application/json"]["notifications"][number];
type Alert = Extract<Notification, { kind: "alert" }>;
type QuestionEvent = Extract<Notification, { kind: "question" }>;
type DeliveryNotice = Extract<Notification, { kind: "delivery" }>;
type AccessNotice = Extract<Notification, { kind: "access" }>;

/** What happened to a question, as the inbox says it. */
export function questionHeadline(item: QuestionEvent): string {
  if (item.withheld || item.title === null)
    return "A question you can no longer see";
  if (item.event === "asked")
    return `Asked about ${item.resource_label ?? "a resource"}: ${item.title}`;
  return `${item.event === "answered" ? "Answered" : "Verified"}: ${item.title}`;
}

function QuestionCells({ item }: { item: QuestionEvent }) {
  return (
    <>
      <AnswerLink
        href={item.link}
        data-inbox-question={item.event}
        className={`col-start-1 row-start-1 flex min-w-0 items-center gap-2 ${item.link === null ? "" : "underline "}${item.read_at === null ? "font-medium text-ink" : "text-ink-secondary"}`}
      >
        <CircleHelp size={16} aria-hidden="true" className="shrink-0" />
        <span className="min-w-0 truncate">{questionHeadline(item)}</span>
      </AnswerLink>
      <p className="col-start-1 row-start-2 min-w-0 text-meta text-ink-secondary lg:col-start-2 lg:row-start-1">
        Question
        {item.withheld || item.resource_label === null
          ? ""
          : ` · ${item.resource_label}`}
      </p>
    </>
  );
}

/** An admin's notice: an alert did not reach its Slack channel, and why. */
function UndeliveredCells({ item }: { item: DeliveryNotice }) {
  return (
    <>
      <AnswerLink
        href={item.link}
        title={item.metric}
        data-inbox-undelivered={item.reason}
        className={`col-start-1 row-start-1 min-w-0 ${item.link === null ? "" : "underline "}${item.read_at === null ? "font-medium text-ink" : "text-ink-secondary"}`}
      >
        {readable(item.alert)}
      </AnswerLink>
      <div className="col-start-1 row-start-2 min-w-0 space-y-1 text-ui lg:col-start-2 lg:row-start-1">
        <p className="text-meta text-ink-secondary">
          Slack channel {item.channel}: not{" "}
          {item.uncertain ? "confirmed" : "delivered"}
        </p>
        <p>{item.message}</p>
      </div>
    </>
  );
}

/** An app owner's notice: people gained a sensitive permission of the app. */
function AccessCells({ item }: { item: AccessNotice }) {
  return (
    <>
      <p
        data-inbox-access={item.app}
        className={`col-start-1 row-start-1 min-w-0 ${item.read_at === null ? "font-medium text-ink" : "text-ink-secondary"}`}
      >
        {item.app_label}: {item.permission_label}
      </p>
      <p className="col-start-1 row-start-2 min-w-0 text-ui lg:col-start-2 lg:row-start-1">
        {item.message}
      </p>
    </>
  );
}

/** The breakdown values of a row as a reader says them, "(blank)" when empty. */
function useGroupNames() {
  const nameOf = useNameOf();
  return (item: Alert) =>
    Object.entries(item.group)
      .map(([key, value]) =>
        value === null ? "(blank)" : nameOf(String(value), key),
      )
      .join(", ");
}

function NumberValue({ item, lead }: { item: Alert; lead?: boolean }) {
  const metric = useQuery(metricQuery(item.metric));
  const brand = useQuery(brandQuery);
  const nameOf = useNameOf();
  const error = metric.error ?? brand.error;
  if (error) return <BlockFailure error={error} />;
  if (!metric.data || !brand.data) return <Loading what="the metric format" />;
  const entries = Object.entries(item.group);
  const number = (
    <>
      {formatValue(item.value, metric.data.format, brand.data)}
      {item.change === null
        ? ""
        : ` (${Number(item.change) > 0 ? "+" : ""}${formatValue(item.change, "0.00%", brand.data)})`}
    </>
  );
  // Inside a group the value's name leads: the headline names the breakdown.
  if (lead)
    return (
      <span className="look-numbers tabular-nums">
        <span data-inbox-value-name>
          {entries
            .map(([key, value]) => {
              const name =
                value === null ? "(blank)" : nameOf(String(value), key);
              return entries.length > 1 ? `${readable(key)}: ${name}` : name;
            })
            .join(", ")}
        </span>{" "}
        {number}
      </span>
    );
  return (
    <span className="look-numbers tabular-nums">
      {number}
      {entries.map(([key, value]) => (
        <span key={key}>
          {" "}
          {readable(key)}:{" "}
          {value === null ? "(blank)" : nameOf(String(value), key)}
        </span>
      ))}
    </span>
  );
}

/**
 * The alert's name. A personal or team rule is named by a generated id, so
 * when the api holds its label back, the row says whose alert it is instead.
 */
function alertName(item: { label?: string; rule: string }) {
  if (item.label !== undefined) return item.label;
  if (item.rule.startsWith("team_")) return "Team alert";
  if (item.rule.startsWith("personal_")) return "Your alert";
  return readable(item.rule);
}

const ROW_GRID =
  "grid grid-cols-[minmax(0,1fr)_6rem] items-start gap-x-3 gap-y-1 lg:grid-cols-[minmax(12rem,1fr)_minmax(0,2fr)_6rem] lg:items-center";

function MarkRead({
  item,
  pending,
  onRead,
  label,
}: {
  item: Notification;
  pending: boolean;
  onRead: (id: string) => void;
  /** What the button clears, when "Mark read" alone would not say. */
  label?: string;
}) {
  return (
    <div
      data-notification-action
      className="col-start-2 row-span-2 row-start-1 self-center lg:col-start-3 lg:row-span-1"
    >
      {item.read_at === null && (
        <button
          type="button"
          className="mb-button w-full"
          disabled={pending}
          aria-label={label}
          onClick={() => {
            onRead(item.id);
          }}
        >
          Mark read
        </button>
      )}
    </div>
  );
}

function AlertMeta({ item }: { item: Alert }) {
  return (
    <p className="text-meta text-ink-secondary">
      <span data-inbox-severity={item.severity}>
        {item.severity === "info" ? "For information" : sentence(item.severity)}
      </span>{" "}
      ·{" "}
      {item.team && (
        <span title={item.team}>{sentence(item.team)} team · </span>
      )}
      <span>{alertName(item)}</span> ·{" "}
      <time dateTime={item.period}>{calendarDate(item.period)}</time>
    </p>
  );
}

function AlertNumber({ item, lead }: { item: Alert; lead?: boolean }) {
  return item.withheld ? (
    <p className="text-ink-secondary">
      Number not shown here. Open the metric to see it, or to ask for access.
    </p>
  ) : (
    <NumberValue item={item} lead={lead} />
  );
}

function FollowUpOf({ item }: { item: Alert }) {
  return item.follow_up && item.follow_up_type ? (
    <FollowUp
      id={item.follow_up}
      type={item.follow_up_type}
      action={item.follow_up_action}
    />
  ) : null;
}

/** One row that stands alone: a single alert or a question event. */
function Row({
  item,
  undelivered,
  pending,
  onRead,
}: {
  item: Notification;
  undelivered: readonly Undelivered[];
  pending: boolean;
  onRead: (id: string) => void;
}) {
  return (
    <li
      data-notification={item.id}
      data-withheld={("withheld" in item && item.withheld) || undefined}
      className={`${ROW_GRID} border-b border-border py-4 ${item.read_at === null ? "text-ink" : "text-ink-secondary"}`}
    >
      {item.kind === "question" ? (
        <QuestionCells item={item} />
      ) : item.kind === "delivery" ? (
        <UndeliveredCells item={item} />
      ) : item.kind === "access" ? (
        <AccessCells item={item} />
      ) : (
        <>
          <AnswerLink
            href={item.link}
            title={item.metric}
            className={`col-start-1 row-start-1 min-w-0 ${item.link === null ? "" : "underline "}${item.read_at === null ? "font-medium text-ink" : "text-ink-secondary"}`}
          >
            {readable(item.metric.split(".").slice(1).join("."))}
          </AnswerLink>
          <div className="col-start-1 row-start-2 min-w-0 space-y-1 text-ui lg:col-start-2 lg:row-start-1">
            <AlertMeta item={item} />
            <AlertNumber item={item} />
            <NotDelivered messages={undelivered} />
            <FollowUpOf item={item} />
          </div>
        </>
      )}
      <MarkRead item={item} pending={pending} onRead={onRead} />
    </li>
  );
}

function plural(word: string) {
  if (/[^aeiou]y$/.test(word)) return `${word.slice(0, -1)}ies`;
  return /(s|x|ch|sh)$/.test(word) ? `${word}es` : `${word}s`;
}

/**
 * How many values an entry lists, named by the breakdown when every row shows
 * its group and splits by the same single field, else just "values".
 */
export function valuesHeadline(
  rows: readonly Alert[],
  partial = false,
): string {
  const keys = new Set(
    rows.map((row) => Object.keys(row.group).join("\u0000")),
  );
  const [only] =
    keys.size === 1 && !rows.some((row) => row.withheld) ? keys : [];
  const name =
    only !== undefined && only !== "" && !only.includes("\u0000")
      ? plural(choiceWords(only))
      : "values";
  return `${String(rows.length)} ${name}${partial ? " on this page" : ""}`;
}

/**
 * The rows of one alert and period: one headline, then each value on its own.
 * The entry stands under the day of its newest row, so a row of an earlier day
 * says its own.
 */
function GroupedEntry({
  rows,
  undelivered,
  partial,
  pending,
  onRead,
}: {
  rows: Alert[];
  undelivered: readonly Undelivered[];
  /** The breakdown may continue on another page, so the count is not a total. */
  partial: boolean;
  pending: boolean;
  onRead: (id: string) => void;
}) {
  const names = useGroupNames();
  const [first] = rows;
  if (!first) return null;
  const unread = rows.some((row) => row.read_at === null);
  return (
    <li
      data-inbox-message={`${first.rule}:${first.period}`}
      className={`border-b border-border py-4 ${unread ? "text-ink" : "text-ink-secondary"}`}
    >
      <div className={ROW_GRID}>
        <AnswerLink
          href={first.link}
          title={first.metric}
          className={`col-start-1 row-start-1 min-w-0 ${first.link === null ? "" : "underline "}${unread ? "font-medium text-ink" : "text-ink-secondary"}`}
        >
          {readable(first.metric.split(".").slice(1).join("."))}
        </AnswerLink>
        <div className="col-start-1 row-start-2 min-w-0 space-y-1 text-ui lg:col-start-2 lg:row-start-1">
          <AlertMeta item={first} />
          <p data-inbox-count-values>{valuesHeadline(rows, partial)}</p>
          <NotDelivered messages={undelivered} />
        </div>
      </div>
      <ul className="mt-2 divide-y divide-border">
        {rows.map((row, index) => (
          <li
            key={row.id}
            data-notification={row.id}
            data-withheld={row.withheld || undefined}
            className={`${ROW_GRID} py-2 ${row.read_at === null ? "text-ink" : "text-ink-secondary"}`}
          >
            <div className="col-start-1 row-start-1 min-w-0 space-y-1 self-center text-ui lg:col-start-2">
              <AlertNumber item={row} lead />
              {localDay(row.created_at) !== localDay(first.created_at) && (
                <p className="text-meta text-ink-secondary">
                  Fired{" "}
                  <time dateTime={row.created_at} data-inbox-fired>
                    {dayHeading(row.created_at).replace(/^Y/, "y")}
                  </time>
                </p>
              )}
              <FollowUpOf item={row} />
            </div>
            <MarkRead
              item={row}
              pending={pending}
              onRead={onRead}
              label={`Mark ${row.withheld || names(row) === "" ? `value ${String(index + 1)}` : names(row)} read`}
            />
          </li>
        ))}
      </ul>
    </li>
  );
}

/**
 * What waits in the apps, then the alerts that fired, newest first. Rules and
 * delivery live in Settings.
 */
export default function Alerts() {
  const { cursor } = getRouteApi("/shell/notree/inbox").useSearch();
  const client = useQueryClient();
  const query = useQuery(inboxQuery(cursor));
  // Older alerts are a page of their own, without what waits.
  const waiting = useWaiting(cursor === undefined);
  const mark = useMutation({
    mutationFn: (id: string | null) =>
      id === null
        ? read(api.POST("/api/v1/me/notifications/read"))
        : read(
            api.POST("/api/v1/me/notifications/{id}/read", {
              params: { path: { id } },
            }),
          ),
    onSuccess: () => client.invalidateQueries({ queryKey: ["notifications"] }),
  });
  const data = query.data;
  const unread = (data?.unread_count ?? 0) > 0;
  const marking = mark.isPending;
  const markAll = mark.mutate;
  const actions = useMemo<PageAction[]>(
    () => [
      ...(unread
        ? [
            {
              label: "Mark all read",
              icon: CheckCheck,
              disabled: marking,
              onSelect: () => {
                markAll(null);
              },
            },
          ]
        : []),
      {
        kind: "link",
        label: "Alert rules",
        icon: BellRing,
        link: { to: "/settings/alerts" },
      },
      {
        kind: "link",
        label: "Delivery",
        icon: SlidersHorizontal,
        link: { to: "/settings/notifications" },
      },
    ],
    [unread, marking, markAll],
  );
  // The api groups the rows of this page into one entry per alert and period,
  // apart where the alert's metric or severity was changed in between.
  // A row no item lists, or an answer without `messages`, stands on its own.
  const all = data?.notifications ?? [];
  const byId = new Map(all.map((item) => [item.id, item]));
  const place = new Map(all.map((item, index) => [item.id, index]));
  const claimed = new Set<string>();
  const entries: Notification[][] = [];
  const undelivered = new Map<Notification[], readonly Undelivered[]>();
  for (const message of data?.messages ?? []) {
    const rows = message.ids.flatMap((id) => {
      const row = byId.get(id);
      if (!row || claimed.has(id)) return [];
      claimed.add(id);
      return [row];
    });
    if (rows.length > 0) entries.push(rows);
    undelivered.set(rows, message.undelivered ?? []);
  }
  for (const item of all) if (!claimed.has(item.id)) entries.push([item]);
  const at = (rows: Notification[]) => place.get(rows[0]?.id ?? "") ?? 0;
  entries.sort((a, b) => at(a) - at(b));
  const days = new Map<string, Notification[][]>();
  for (const rows of entries) {
    const first = rows[0];
    if (!first) continue;
    const key = localDay(first.created_at);
    const list = days.get(key);
    if (list) list.push(rows);
    else days.set(key, [rows]);
  }
  const partial = cursor !== undefined || Boolean(data?.next_cursor);
  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-80">
          <h1 className="page-title">Alerts</h1>
          <p className="page-note">
            {waiting.some
              ? "What waits for you, then what fired, newest first."
              : "What fired for you, newest first."}{" "}
            Your rules and how alerts reach you are in Settings.
          </p>
        </div>
        <PageActions actions={actions} />
      </div>
      {cursor === undefined && <Waiting {...waiting} />}
      {query.error && <BlockFailure error={query.error} />}
      {mark.error && <BlockFailure error={mark.error} />}
      {query.isPending && <Loading what="alerts" />}
      {data?.notifications.length === 0 && !waiting.some && (
        <EmptyState title="No alerts yet">
          Alerts and questions sent to you appear here.{" "}
          <Link to="/settings/alerts" className="link">
            Set up alert rules
          </Link>
        </EmptyState>
      )}
      {[...days].map(([day, items]) => {
        const first = items[0]?.[0];
        if (!first) throw new Error("Empty inbox day");
        return (
          <section key={day} data-inbox-day={day} className="mt-6">
            <h2 className="section-title">{dayHeading(first.created_at)}</h2>
            <ul className="mt-2">
              {items.map((rows) => {
                const [only, ...rest] = rows;
                if (!only) return null;
                if (rest.length === 0 || only.kind !== "alert")
                  return (
                    <Row
                      key={only.id}
                      item={only}
                      undelivered={undelivered.get(rows) ?? []}
                      pending={mark.isPending}
                      onRead={mark.mutate}
                    />
                  );
                const alerts = rows.filter(
                  (row): row is Alert => row.kind === "alert",
                );
                return (
                  <GroupedEntry
                    key={only.id}
                    rows={alerts}
                    undelivered={undelivered.get(rows) ?? []}
                    partial={partial}
                    pending={mark.isPending}
                    onRead={mark.mutate}
                  />
                );
              })}
            </ul>
          </section>
        );
      })}
      {data?.next_cursor && (
        <Link
          to="/inbox"
          search={{ cursor: data.next_cursor }}
          className="mb-button mt-4"
        >
          Older alerts
        </Link>
      )}
    </>
  );
}
