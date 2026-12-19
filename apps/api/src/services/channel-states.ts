import { z } from "zod";
import type {
  AlertMaxMessages,
  CatalogAlertRule,
} from "../access/page-catalog.js";
import {
  channelFailure,
  limitReached,
  readerFailure,
} from "./channel-failures.js";
import type { Queryable } from "./freshness.js";

/** The newest state of one Slack channel a project alert names. */
export const channelState = z.object({
  channel: z.string(),
  /**
   * `waiting` goes out or is tried again by itself. `not_confirmed` may have
   * arrived. Nobody knows more, so it is never called not sent. `limited` was
   * held back by the alert's own limit, which is no failure.
   */
  state: z.enum(["sent", "waiting", "limited", "not_sent", "not_confirmed"]),
  /** In words for anyone who may read the alert, null once it is sent. */
  message: z.string().nullable(),
  /** When that was, null where no message was tried. */
  at: z.string().nullable(),
});
export type ChannelState = z.infer<typeof channelState>;

type Row = {
  rule: string;
  channel: string;
  status: string;
  reason: string | null;
  limit: AlertMaxMessages | null;
  tries: number;
  at: Date;
};

/**
 * What became of each channel of the alerts a reader may read: the last
 * check's refusal while it stands, else its newest message. The caller decides
 * who may read an alert. A message exists only where a limit was passed, which
 * is as much as the number to someone who sees rows of their own, so
 * `messages` leaves those alerts out. Nobody else learns more than they may
 * read: a channel never gets a number behind a policy tag. A message about
 * another metric the alert had before is left out too.
 */
export async function channelStates(
  db: Queryable,
  alerts: readonly { rule: CatalogAlertRule; messages: boolean }[],
  slack: boolean,
): Promise<Map<string, ChannelState[]>> {
  const named = alerts.flatMap(({ rule, messages }) =>
    [...new Set(rule.notify)]
      .filter((to) => to.startsWith("channel:"))
      .map((to) => ({
        rule: rule.name,
        channel: to.slice("channel:".length),
        metric: `${rule.metric.dataset}.${rule.metric.metric}`,
        messages,
      })),
  );
  const states = new Map<string, ChannelState[]>();
  if (named.length === 0) return states;
  const add = (rule: string, state: ChannelState) =>
    states.set(rule, [...(states.get(rule) ?? []), state]);
  if (!slack) {
    for (const { rule, channel } of named)
      add(rule, {
        channel,
        state: "not_sent",
        message: readerFailure("channel_disabled").message,
        at: null,
      });
    return states;
  }
  const { rows } = await db.query<Row>(
    `select a.rule,a.channel,s.status,s.reason,s."limit",s.tries,s.at
      from unnest($1::text[],$2::text[],$3::text[],$4::boolean[]) with ordinality a(rule,channel,metric,messages,position)
      cross join lateral (
        select 'failed' as status,r.reason,null::jsonb as "limit",0 as tries,r.checked_at as at,0 as place,0 as sequence
          from alert_channel_refusal r where (r.channel,r.rule)=(a.channel,a.rule)
        union all
        (select e.status,e.reason,nullif(e.state->'message_limit','null'::jsonb),e.tries,coalesce(e.attempted_at,e.created_at),1,e.sequence
          from alert_channel_event e
          where a.messages and (e.channel,e.rule)=(a.channel,a.rule) and e.state->>'metric'=a.metric
            and e.reason is distinct from 'superseded'
          order by e.created_at desc,e.sequence desc limit 1)
        order by place limit 1
      ) s order by a.position`,
    [
      named.map(({ rule }) => rule),
      named.map(({ channel }) => channel),
      named.map(({ metric }) => metric),
      named.map(({ messages }) => messages),
    ],
  );
  for (const { rule, channel, status, reason, limit, tries, at } of rows) {
    const base = { channel, at: at.toISOString() };
    if (status === "done") add(rule, { ...base, state: "sent", message: null });
    else if (status !== "failed")
      add(rule, {
        ...base,
        state: "waiting",
        message:
          tries > 0
            ? "The message could not be posted yet. It is tried again."
            : "The message is on its way.",
      });
    else if (reason === "message_limit" && limit)
      add(rule, {
        ...base,
        state: "limited",
        message: limitReached(limit),
      });
    else {
      const { message, uncertain } = readerFailure(
        channelFailure.parse(reason),
      );
      add(rule, {
        ...base,
        state: uncertain ? "not_confirmed" : "not_sent",
        message,
      });
    }
  }
  return states;
}
