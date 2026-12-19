import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Check } from "lucide-react";
import { useState } from "react";
import { Refused } from "../admin/ui";
import { api, ApiError, read } from "../api/client";
import { followUpQuery } from "../inbox/follow-up";
import { alertNotificationsQuery } from "../inbox/data";
import { NotDelivered } from "../inbox/not-delivered";
import { SideSheet } from "../shell/side-sheet";
import { ErrorState, RequestFailure } from "../shell/states";
import { meQuery } from "../shell/theme";
import { valueText } from "../shell/text";
import type { AlertPreviewInput, PreviewGroup } from "./alert-preview-data";
import {
  PreviewNow,
  SHOWN_GROUPS,
  useGroupName,
  usePreview,
} from "./alert-preview-pane";
import {
  LastChecked,
  ResetButton,
  useReset,
  useSavedAlert,
} from "./alert-reset";
import type { RuleShape } from "./alert-row";
import { ChannelStates } from "./channel-states";
import type { ChannelState } from "./notification-data";
import {
  counted,
  namedPeriod,
  useMetricFacts,
  useNumbers,
} from "./alert-words";

/** A saved rule as the open sheet reads it. */
export type OpenRule = {
  title: string;
  /** The rule's name, as its notifications carry it. */
  name: string;
  shape: RuleShape;
  /** Its preview, the same read its row made. */
  input: AlertPreviewInput | null;
  /** What it is limited to, in words. */
  filtersText?: string;
  /** How many messages it may send, in words; absent means no limit. */
  messageLimit?: string;
  onEdit?: () => void;
  /** What became of the message to each Slack channel it names. */
  channels?: readonly ChannelState[];
  /** Opened from a notification's link on the period it was sent for. */
  period?: string;
};

type Notification = Extract<
  Awaited<
    ReturnType<
      NonNullable<ReturnType<typeof alertNotificationsQuery>["queryFn"]>
    >
  >["notifications"][number],
  { kind: "alert" }
>;

/** A group key both a preview and a notification can be matched on. */
const groupKey = (by: Record<string, string | boolean | null>) =>
  JSON.stringify(Object.entries(by).sort(([a], [b]) => a.localeCompare(b)));

/** Where a follow-up stands, and closing it with what happened. */
function FollowUpState({ notification }: { notification: Notification }) {
  const type = notification.follow_up_type ?? "";
  const id = notification.follow_up ?? "";
  const action = notification.follow_up_action;
  const history = useQuery(followUpQuery(type, id));
  const me = useQuery(meQuery).data;
  const client = useQueryClient();
  const [writing, setWriting] = useState(false);
  const [text, setText] = useState("");
  const close = useMutation({
    mutationFn: async (name: string) => {
      const result = await read(
        api.POST("/api/v1/actions/{name}", {
          params: { path: { name } },
          body: { record_id: id, fields: { text: text.trim() } },
        }),
      );
      if (result.status !== "done")
        throw new Error("The action did not close the follow-up.");
    },
    onSuccess: async () => {
      setWriting(false);
      await Promise.all([
        client.invalidateQueries({
          queryKey: followUpQuery(type, id).queryKey,
        }),
        client.invalidateQueries({ queryKey: ["notifications"] }),
      ]);
    },
  });
  const latest = history.data?.records.at(-1);
  if (history.isPending)
    return <span className="text-meta text-ink-muted">Reading</span>;
  if (!latest) return <RequestFailure error={history.error} />;
  const done = valueText(latest.fields.status) === "done";
  if (done)
    return (
      <span className="inline-flex items-center gap-1 text-meta font-semibold text-better">
        <Check size={14} aria-hidden="true" />
        Handled
      </span>
    );
  const mine =
    action !== undefined &&
    me?.kind === "person" &&
    latest.fields.assignee === me.id &&
    !latest.hidden;
  if (!mine) return <span className="text-meta text-ink-secondary">Open</span>;
  if (!writing)
    return (
      <button
        type="button"
        className="mb-button"
        onClick={() => {
          setWriting(true);
        }}
      >
        Mark handled
      </button>
    );
  return (
    <form
      className="grid w-full gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (text.trim() && !close.isPending) close.mutate(action.name);
      }}
    >
      <label className="grid gap-1">
        <span className="text-meta text-ink-secondary">
          What happened? It shows on the metric's trend.
        </span>
        <textarea
          className="field w-full py-1.5"
          rows={2}
          value={text}
          required
          onChange={(event) => {
            setText(event.currentTarget.value);
          }}
        />
      </label>
      <span className="flex gap-2">
        <button
          type="submit"
          className="mb-button primary"
          disabled={!text.trim() || close.isPending}
        >
          {close.isPending ? "Saving…" : action.label}
        </button>
        <button
          type="button"
          className="mb-button"
          onClick={() => {
            setWriting(false);
          }}
        >
          Cancel
        </button>
      </span>
      <Refused error={close.error} />
    </form>
  );
}

/** How many follow-ups of the period are done, once all are read. */
function useHandled(notifications: readonly Notification[]) {
  return useQueries({
    queries: notifications.map((each) =>
      followUpQuery(each.follow_up_type ?? "", each.follow_up ?? ""),
    ),
    combine: (results) =>
      results.every((result) => result.isSuccess)
        ? results.filter(
            (result) =>
              valueText(result.data.records.at(-1)?.fields.status) === "done",
          ).length
        : undefined,
  });
}

/**
 * One alert, opened: what is past the limit now, each group that is, and
 * where its follow-ups stand. Every number is the preview the row read, as
 * the person looking may see it.
 */
export function AlertView({
  rule,
  opener,
  onClose,
}: {
  rule: OpenRule;
  opener: HTMLElement | null;
  onClose: () => void;
}) {
  const preview = usePreview(rule.input);
  const { alert: saved, slow } = useSavedAlert(rule.name);
  const reset = useReset();
  const facts = useMetricFacts(rule.shape.metric);
  const format = useNumbers(preview.data?.format ?? facts?.format);
  const groupName = useGroupName();
  const latest = preview.data?.periods.at(-1);
  const sent = useQuery({
    ...alertNotificationsQuery(rule.name, latest?.start ?? ""),
    enabled: latest !== undefined,
  });
  const notifications = (sent.data?.notifications ?? []).filter(
    (each): each is Notification =>
      each.kind === "alert" &&
      !each.withheld &&
      each.follow_up !== null &&
      each.follow_up_type !== null,
  );
  const handled = useHandled(notifications);
  const byGroup = new Map(
    notifications.map((each) => [groupKey(each.group), each]),
  );
  const [dataset, metric] = rule.shape.metric.split(".");
  const data = preview.data;
  const over = data?.latest.groups.filter((group) => group.triggered) ?? [];
  // The bars already show each value past the limit they draw, in colour and
  // with its number. The list repeats them only when there are more past the
  // limit than bars; otherwise it lists only the follow-ups the bars lack.
  const drawn = new Set(
    (data?.latest.groups ?? [])
      .slice(0, SHOWN_GROUPS)
      .map((group) => groupKey(group.by)),
  );
  const overCount = latest?.over ?? over.length;
  const allDrawn =
    overCount === over.length &&
    over.every((group) => drawn.has(groupKey(group.by)));
  const listed = allDrawn
    ? over.filter((group) => byGroup.has(groupKey(group.by)))
    : over;
  const groupText = (group: PreviewGroup) =>
    "change" in rule.shape.when
      ? group.change === null
        ? "No comparison"
        : format.change(group.change)
      : group.value === null
        ? "No value"
        : format.value(group.value);
  // Under the numbers, or on their own where there are none to show.
  const checks = (
    <>
      {rule.messageLimit && (
        <p className="text-meta text-ink-secondary">{rule.messageLimit}</p>
      )}
      <LastChecked alert={saved} slow={slow} />
      <Refused error={reset.error} />
    </>
  );
  const period = latest
    ? namedPeriod(rule.shape.grain, latest.start, rule.period !== undefined)
    : "";
  return (
    <SideSheet
      label={rule.title}
      heading={<span className="font-semibold text-ink">{rule.title}</span>}
      opener={opener}
      onClose={onClose}
      width="sm:max-w-[min(40rem,100%)]"
      footer={
        <>
          {dataset && metric && (
            <Link
              className="mb-button mr-auto"
              to="/catalog/metrics/$dataset/$metric"
              params={{ dataset, metric }}
            >
              See the numbers
            </Link>
          )}
          <ResetButton alert={saved} reset={reset} />
          {rule.onEdit && (
            <button
              type="button"
              className="mb-button primary"
              onClick={rule.onEdit}
            >
              Edit alert
            </button>
          )}
        </>
      }
    >
      <div className="grid gap-5">
        <ChannelStates channels={rule.channels ?? []} />
        {rule.input === null ? (
          <p className="text-ink-secondary">
            This alert watches whether its metric leaves the expected range,
            which the preview cannot draw yet.
          </p>
        ) : preview.isPending ? (
          <span
            className="block h-48 animate-pulse rounded bg-sunken"
            aria-label="Reading the last periods"
          />
        ) : preview.isError ? (
          preview.error instanceof ApiError && preview.error.status === 404 ? (
            <p className="text-ink-secondary">
              The numbers of this alert are hidden from you.
            </p>
          ) : preview.error instanceof ApiError &&
            preview.error.kind === "alerts.invalid_period" ? (
            // A rule's grain can change after its notification went out.
            <p className="text-ink-secondary">
              This link names a period the alert does not check.
            </p>
          ) : (
            <RequestFailure error={preview.error} />
          )
        ) : preview.data.masked ? (
          <p className="text-ink-secondary">
            The numbers of this alert are hidden from you.
          </p>
        ) : (
          <>
            <PreviewNow
              preview={preview.data}
              rule={rule.shape}
              facts={facts}
              filtersText={rule.filtersText}
              past={rule.period !== undefined}
            />
            {checks}
            {sent.isError && (
              // Not the same as none: the follow-ups could not be read.
              <ErrorState
                error={sent.error}
                retry={() => void sent.refetch()}
              />
            )}
            <NotDelivered messages={sent.data?.undelivered ?? []} />
            {notifications.length > 0 && handled !== undefined && (
              <p className="text-ink-secondary">
                {period.charAt(0).toUpperCase() + period.slice(1)}.{" "}
                {String(handled)} handled,{" "}
                {String(notifications.length - handled)} to go
              </p>
            )}
            {listed.length > 0 && preview.data.rule.by !== null && (
              <section
                aria-label={allDrawn ? "Follow-ups" : "Over the limit"}
                className="grid gap-2"
              >
                <h3 className="section-title text-ink-secondary">
                  {allDrawn ? (
                    "Follow-ups"
                  ) : (
                    <>
                      {counted(
                        overCount,
                        facts?.fieldName(preview.data.rule.by) ?? "value",
                      )}{" "}
                      past the limit
                    </>
                  )}
                </h3>
                <ul className="divide-y divide-border rounded-card border border-border">
                  {listed.map((group) => {
                    const notification = byGroup.get(groupKey(group.by));
                    return (
                      <li
                        key={groupKey(group.by)}
                        className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3 py-2.5"
                      >
                        <span className="grid">
                          <span className="font-semibold">
                            {groupName(group)}
                          </span>
                          <span className="text-meta text-worse tabular-nums">
                            {groupText(group)}
                          </span>
                        </span>
                        {notification && (
                          <FollowUpState notification={notification} />
                        )}
                      </li>
                    );
                  })}
                </ul>
                {!allDrawn && overCount > over.length && (
                  <p className="text-meta text-ink-secondary">
                    And{" "}
                    {counted(
                      overCount - over.length,
                      facts?.fieldName(preview.data.rule.by) ?? "value",
                    )}{" "}
                    more
                  </p>
                )}
              </section>
            )}
            {preview.data.rule.by === null &&
              notifications[0] !== undefined && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-card border border-border px-3 py-2.5">
                  <span className="font-semibold">Follow-up</span>
                  <FollowUpState notification={notifications[0]} />
                </div>
              )}
          </>
        )}
        {(!data || data.masked) && checks}
      </div>
    </SideSheet>
  );
}
