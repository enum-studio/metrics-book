import { z } from "zod";
import type { AlertMaxMessages } from "../access/page-catalog.js";

/** A failure in words. After an `uncertain` one nobody knows whether the message arrived. */
export type DeliveryFailure = { message: string; uncertain?: true };
type Failure = {
  uncertain?: true;
  /** To an admin, of an alert's Slack channel: what happened and what to do. */
  channel?: string;
  /** To a person, of the email or direct message meant for them. */
  person?: string;
  /** To everyone who may read the alert. Without one, they read NOT_POSTED. */
  reader?: string;
};

const NOT_ALLOWED =
  "A channel gets only what the role viewer sees, because anyone in it can read the message, with or without an account. Notify people or roles instead, or use a metric that is open to everyone.";
const NOT_SENT =
  "Nothing was sent. The next check tries again if it looks at the same period.";
const NOT_SENT_AGAIN =
  "Nothing was sent, also not after trying again for a while. The next check tries again if it looks at the same period.";
const NOT_CONFIRMED =
  "Nothing confirmed that the message arrived, and it is not sent again.";
const NOT_POSTED =
  "The message could not be posted. Your admin has been told why.";
const NOT_OPEN =
  "Nothing is posted there, because not everyone in the channel may see these numbers.";
const UNCONFIRMED = {
  uncertain: true,
  channel:
    "It is not known whether the message arrived, and it is not sent again. Look in the channel.",
  person: NOT_CONFIRMED,
  reader:
    "Slack did not confirm the message, and it is not sent again. Look in the channel.",
} as const satisfies Failure;
/**
 * Every reason a message of an alert did not arrive, once, with its words for
 * each who reads it. An admin is told a channel's reason at most once a
 * calendar week. The first five are decided when the alert is checked, before
 * any number is compared; the rest is what the sender or the service answered
 * (stack/runner, notify_lane.py). What a person's own choice ended, such as a
 * channel they turned off or a mute, has no words for a person and is not shown.
 */
const FAILURES = {
  dataset_closed: {
    channel: `The metric's data is not open to everyone. ${NOT_ALLOWED}`,
    reader: NOT_OPEN,
  },
  row_rule: {
    channel: `The metric's data shows each person their own rows. ${NOT_ALLOWED}`,
    reader: NOT_OPEN,
  },
  policy_tag: {
    channel: `A policy tag hides the number or its breakdown from some people. ${NOT_ALLOWED}`,
    reader: NOT_OPEN,
  },
  unavailable: {
    channel:
      "The numbers could not be read, also not after trying again for a while. Nobody knows whether the alert would have fired. It is checked again after the next data refresh.",
    reader:
      "The numbers could not be read at the last check, so nobody knows whether this alert should have fired.",
  },
  too_many_groups: {
    channel:
      "The alert has more than 1,000 groups, so it cannot be checked. Choose a breakdown with fewer groups, or watch the total.",
    reader:
      "The alert has more than 1,000 groups, so it cannot be checked and never fires.",
  },
  no_longer_allowed: {
    channel: `The access rules changed before the message went out. ${NOT_ALLOWED}`,
    person:
      "The access rules or the data changed just before it was sent, so nothing was sent.",
  },
  not_reviewed: {
    channel: `Metrics Book could not finish the check it makes just before a message goes out, for example because new data came in meanwhile. ${NOT_SENT}`,
    person:
      "Metrics Book could not finish its last check in time, so nothing was sent.",
  },
  slack_channel_unlisted: {
    channel:
      "stack.yml lists no such channel under notifications.slack_channels, or the alert no longer names it.",
  },
  slack_channel_missing: {
    channel:
      "Slack finds no such channel for the app. If it is private, add the app to it in Slack. Otherwise check its ID in stack.yml.",
  },
  slack_channel_not_member: {
    channel:
      "The app is not in the channel. In Slack, write /invite @Metrics Book in the channel, with the name your app has.",
  },
  slack_channel_archived: {
    channel:
      "The channel is archived in Slack. Unarchive it, or list another channel in stack.yml.",
  },
  slack_channel_shared: {
    channel:
      "The channel is shared with another organisation, so no numbers go to it. Use a channel that only your own organisation can join.",
  },
  slack_channel_unchecked: {
    channel: `Slack did not say whether the channel can take the message. ${NOT_SENT_AGAIN}`,
  },
  slack_rights_missing: {
    channel:
      "The Slack app may not do this. It needs the rights chat:write, channels:read and groups:read. Add them and install the app again.",
  },
  slack_token_refused: {
    channel:
      "Slack refused the app's token. Store a new one with mb secrets set and deploy.",
  },
  slack_refused: { channel: `Slack refused the message. ${NOT_SENT}` },
  slack_busy: {
    channel: `Slack had too many messages to take this one. ${NOT_SENT_AGAIN}`,
  },
  slack_user_not_found: {
    person: "Slack has no account with the address you sign in with here.",
  },
  slack_user_changed: {
    person:
      "Another Slack account has the address you sign in with now. The next message goes there.",
  },
  provider_refused: {
    person: "The message was refused, and it is not sent again.",
  },
  channel_disabled: {
    channel: "Slack messages are turned off in stack.yml.",
    reader: "Messages to Slack are turned off, so nothing is posted there.",
  },
  // The alert's own limit. Who may read the alert gets limitReached() instead.
  message_limit: {
    channel:
      "The alert reached its own limit on messages, and nothing confirmed that the channel was told so. Look in the channel. The alert and its metric show the numbers.",
    reader:
      "This alert reached its limit on messages, so nothing more is posted for now.",
  },
  expired: {
    channel:
      "Nothing took the message for two days, so it was not sent. Check that the jobs service runs and that stack.yml lists the channel.",
    person: "It waited for two days, so it was dropped.",
  },
  too_large: {
    channel: "The message was too large for Slack.",
    person: "The message was too large.",
  },
  invalid: {
    channel: `The message did not fit what may be sent. ${NOT_SENT}`,
    person: "The message could not be sent as it was. Tell an admin.",
  },
  // The sender refused the address the service's name resolved to, so the message
  // never left. A name that does not resolve ends as `network`.
  address: {
    channel: `Slack could not be reached. ${NOT_SENT_AGAIN}`,
    person: "The message service could not be reached, so nothing was sent.",
  },
  network: UNCONFIRMED,
  timeout: UNCONFIRMED,
  redirect: UNCONFIRMED,
  http: UNCONFIRMED,
  callback: {
    ...UNCONFIRMED,
    person: `${NOT_CONFIRMED} If this repeats, an admin can check the access token.`,
  },
  sender_failed: UNCONFIRMED,
} as const satisfies Record<string, Failure>;

/** A reason an alert's Slack channel can have. */
export type ChannelFailure = {
  [K in keyof typeof FAILURES]: (typeof FAILURES)[K] extends { channel: string }
    ? K
    : never;
}[keyof typeof FAILURES];

const said = (reader: "channel" | "person") =>
  Object.fromEntries(
    Object.entries<Failure>(FAILURES).flatMap(([reason, failure]) => {
      const message = failure[reader];
      return message === undefined
        ? []
        : [
            [
              reason,
              {
                message,
                ...(failure.uncertain && { uncertain: true as const }),
              },
            ],
          ];
    }),
  );
export const CHANNEL_FAILURES = said("channel") as Readonly<
  Record<ChannelFailure, DeliveryFailure>
>;
export const PERSON_FAILURES: Readonly<
  Partial<Record<string, DeliveryFailure>>
> = said("person");
export const channelFailure = z.enum(
  Object.keys(CHANNEL_FAILURES) as [ChannelFailure, ...ChannelFailure[]],
);

/** The same for someone who reads the alert: no setting, command or number. */
export function readerFailure(reason: ChannelFailure): DeliveryFailure {
  const failure: Failure = FAILURES[reason];
  return {
    message: failure.reader ?? NOT_POSTED,
    ...(failure.uncertain && { uncertain: true as const }),
  };
}

/**
 * Why a message was held back that its alert's own limit allowed no more of. It
 * names no day, so it stays true when it is read in a later week.
 */
export const limitReached = ({ count, per }: AlertMaxMessages) =>
  `This alert reached its limit of ${String(count)} ${count === 1 ? "message" : "messages"} a ${per}.`;
