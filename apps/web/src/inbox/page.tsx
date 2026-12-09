import { formatValue } from "@metrics-book/charts";
import { CircleHelp } from "lucide-react";
import { FollowUp } from "./follow-up";
import { BellRing, CheckCheck, SlidersHorizontal } from "lucide-react";
import { useMemo } from "react";
import { type PageAction, PageActions } from "../shell/page-actions";
import { HELP_BUTTON, HelpLink } from "../guides/help-link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { api, read } from "../api/client";
import type { operations } from "../api/schema";
import { metricQuery } from "../catalog/values/queries";
import { brandQuery } from "../shell/brand";
import { calendarDate, dayHeading, localDay } from "../shell/dates";
import { EmptyState, Loading } from "../shell/states";
import { BlockFailure } from "../pages/blocks/state";
import { readable, sentence } from "../shell/text";
import { AnswerLink } from "../shell/ui";
import { inboxQuery } from "./data";

type Notification =
  operations["list_notifications"]["responses"][200]["content"]["application/json"]["notifications"][number];
type Alert = Extract<Notification, { kind: "alert" }>;
type QuestionEvent = Extract<Notification, { kind: "question" }>;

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

function NumberValue({ item }: { item: Alert }) {
  const metric = useQuery(metricQuery(item.metric));
  const brand = useQuery(brandQuery);
  const error = metric.error ?? brand.error;
  if (error) return <BlockFailure error={error} />;
  if (!metric.data || !brand.data) return <Loading what="the metric format" />;
  return (
    <span className="look-numbers tabular-nums">
      {formatValue(item.value, metric.data.format, brand.data)}
      {item.change === null
        ? ""
        : ` (${Number(item.change) > 0 ? "+" : ""}${formatValue(item.change, "0.00%", brand.data)})`}
      {Object.entries(item.group).map(([key, value]) => (
        <span key={key}>
          {" "}
          {readable(key)}:{" "}
          {value === null ? "(blank)" : readable(String(value))}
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

/** Alerts: only what fired, newest first. Rules and delivery live in Settings. */
export default function Alerts() {
  const { cursor } = getRouteApi("/shell/notree/inbox").useSearch();
  const client = useQueryClient();
  const query = useQuery(inboxQuery(cursor));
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
  const days = new Map<string, Notification[]>();
  for (const item of data?.notifications ?? []) {
    const key = localDay(item.created_at);
    const entries = days.get(key);
    if (entries) entries.push(item);
    else days.set(key, [item]);
  }
  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="page-title">Alerts</h1>
          <p className="page-note">
            What fired for you, newest first. Your rules and how alerts reach
            you are in Settings.
          </p>
        </div>
        <PageActions
          actions={actions}
          trailing={<HelpLink className={HELP_BUTTON} size={15} />}
        />
      </div>
      {query.error && <BlockFailure error={query.error} />}
      {mark.error && <BlockFailure error={mark.error} />}
      {query.isPending && <Loading what="alerts" />}
      {data?.notifications.length === 0 && (
        <EmptyState title="No alerts yet">
          Alerts and questions sent to you appear here.{" "}
          <Link to="/settings/alerts" className="link">
            Set up alert rules
          </Link>
        </EmptyState>
      )}
      {[...days].map(([day, items]) => {
        const first = items[0];
        if (!first) throw new Error("Empty inbox day");
        return (
          <section key={day} data-inbox-day={day} className="mt-6">
            <h2 className="section-title">{dayHeading(first.created_at)}</h2>
            <ul className="mt-2">
              {items.map((item) => (
                <li
                  key={item.id}
                  data-notification={item.id}
                  data-withheld={item.withheld || undefined}
                  className={`grid grid-cols-[minmax(0,1fr)_6rem] items-start gap-x-3 gap-y-1 border-b border-border py-4 lg:grid-cols-[minmax(12rem,1fr)_minmax(0,2fr)_6rem] lg:items-center ${item.read_at === null ? "text-ink" : "text-ink-secondary"}`}
                >
                  {item.kind === "question" ? (
                    <QuestionCells item={item} />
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
                        <p className="text-meta text-ink-secondary">
                          <span data-inbox-severity={item.severity}>
                            {item.severity === "info"
                              ? "For information"
                              : sentence(item.severity)}
                          </span>{" "}
                          ·{" "}
                          {item.team && (
                            <span title={item.team}>
                              {sentence(item.team)} team ·{" "}
                            </span>
                          )}
                          <span>{alertName(item)}</span> ·{" "}
                          <time dateTime={item.period}>
                            {calendarDate(item.period)}
                          </time>
                        </p>
                        {item.withheld ? (
                          <p className="text-ink-secondary">
                            Number not shown here. Open the metric to see it, or
                            to ask for access.
                          </p>
                        ) : (
                          <NumberValue item={item} />
                        )}
                        {item.follow_up && item.follow_up_type && (
                          <FollowUp
                            id={item.follow_up}
                            type={item.follow_up_type}
                            action={item.follow_up_action}
                          />
                        )}
                      </div>
                    </>
                  )}
                  <div
                    data-notification-action
                    className="col-start-2 row-span-2 row-start-1 self-center lg:col-start-3 lg:row-span-1"
                  >
                    {item.read_at === null && (
                      <button
                        type="button"
                        className="mb-button w-full"
                        disabled={mark.isPending}
                        onClick={() => {
                          mark.mutate(item.id);
                        }}
                      >
                        Mark read
                      </button>
                    )}
                  </div>
                </li>
              ))}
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
