import { z } from "zod";

/** A failure in words. After an `uncertain` one nobody knows whether the message arrived. */
export type DeliveryFailure = { message: string; uncertain?: true };

const UNCONFIRMED: DeliveryFailure = {
  message:
    "It is not known whether the message arrived, and it is not sent again. Look in the channel.",
  uncertain: true,
};
const NOT_ALLOWED =
  "A channel gets only what the role viewer sees, because anyone in it can read the message, with or without an account. Notify people or roles instead, or use a metric that is open to everyone.";
const NOT_SENT =
  "Nothing was sent. The next check tries again if it looks at the same period.";
const NOT_SENT_AGAIN =
  "Nothing was sent, also not after trying again for a while. The next check tries again if it looks at the same period.";
/**
 * Why an alert did not reach its Slack channel: what happened and what to do.
 * An admin is told each at most once a calendar week. The first five are
 * decided when the alert is checked, before any number is compared; the rest
 * is what the sender or Slack answered (stack/runner, notify_lane.py).
 */
const FAILURES = {
  dataset_closed: {
    message: `The metric's data is not open to everyone. ${NOT_ALLOWED}`,
  },
  row_rule: {
    message: `The metric's data shows each person their own rows. ${NOT_ALLOWED}`,
  },
  policy_tag: {
    message: `A policy tag hides the number or its breakdown from some people. ${NOT_ALLOWED}`,
  },
  unavailable: {
    message:
      "The numbers could not be read, also not after trying again for a while. Nobody knows whether the alert would have fired. It is checked again after the next data refresh.",
  },
  too_many_groups: {
    message:
      "The alert has more than 1,000 groups, so it cannot be checked. Choose a breakdown with fewer groups, or watch the total.",
  },
  no_longer_allowed: {
    message: `The access rules changed before the message went out. ${NOT_ALLOWED}`,
  },
  not_reviewed: {
    message: `Metrics Book could not finish the check it makes just before a message goes out, for example because new data came in meanwhile. ${NOT_SENT}`,
  },
  slack_channel_unlisted: {
    message:
      "stack.yml lists no such channel under notifications.slack_channels, or the alert no longer names it.",
  },
  slack_channel_missing: {
    message:
      "Slack finds no such channel for the app. If it is private, add the app to it in Slack. Otherwise check its ID in stack.yml.",
  },
  slack_channel_not_member: {
    message:
      "The app is not in the channel. In Slack, write /invite @Metrics Book in the channel, with the name your app has.",
  },
  slack_channel_archived: {
    message:
      "The channel is archived in Slack. Unarchive it, or list another channel in stack.yml.",
  },
  slack_channel_shared: {
    message:
      "The channel is shared with another organisation, so no numbers go to it. Use a channel that only your own organisation can join.",
  },
  slack_channel_unchecked: {
    message: `Slack did not say whether the channel can take the message. ${NOT_SENT_AGAIN}`,
  },
  slack_rights_missing: {
    message:
      "The Slack app may not do this. It needs the rights chat:write, channels:read and groups:read. Add them and install the app again.",
  },
  slack_token_refused: {
    message:
      "Slack refused the app's token. Store a new one with mb secrets set and deploy.",
  },
  slack_refused: { message: `Slack refused the message. ${NOT_SENT}` },
  slack_busy: {
    message: `Slack had too many messages to take this one. ${NOT_SENT_AGAIN}`,
  },
  channel_disabled: { message: "Slack messages are turned off in stack.yml." },
  expired: {
    message:
      "Nothing took the message for two days, so it was not sent. Check that the jobs service runs and that stack.yml lists the channel.",
  },
  too_large: { message: "The message was too large for Slack." },
  invalid: { message: `The message did not fit what may be sent. ${NOT_SENT}` },
  address: { message: `Slack could not be reached. ${NOT_SENT_AGAIN}` },
  network: UNCONFIRMED,
  timeout: UNCONFIRMED,
  redirect: UNCONFIRMED,
  http: UNCONFIRMED,
  callback: UNCONFIRMED,
  sender_failed: UNCONFIRMED,
} as const satisfies Record<string, DeliveryFailure>;
export type ChannelFailure = keyof typeof FAILURES;
export const CHANNEL_FAILURES: Readonly<
  Record<ChannelFailure, DeliveryFailure>
> = FAILURES;
export const channelFailure = z.enum(
  Object.keys(FAILURES) as [ChannelFailure, ...ChannelFailure[]],
);

const NOT_CONFIRMED =
  "Nothing confirmed that the message arrived, and it is not sent again.";
/**
 * Why a person's own message of an alert did not arrive, as they read it. After
 * an `uncertain` one nobody knows. What the person's own choice ended, such as a
 * channel they turned off or a mute, is not here and is not shown. The same
 * reason can follow a newer catalog or a channel the project turned off.
 */
export const PERSON_FAILURES: Readonly<
  Record<string, { message: string; uncertain?: true }>
> = {
  slack_user_not_found: {
    message: "Slack has no account with the address you sign in with here.",
  },
  slack_user_changed: {
    message:
      "Another Slack account has the address you sign in with now. The next message goes there.",
  },
  provider_refused: {
    message: "The message was refused, and it is not sent again.",
  },
  no_longer_allowed: {
    message:
      "The access rules or the data changed just before it was sent, so nothing was sent.",
  },
  not_reviewed: {
    message:
      "Metrics Book could not finish its last check in time, so nothing was sent.",
  },
  expired: { message: "It waited for two days, so it was dropped." },
  address: {
    message: "The message service could not be reached, so nothing was sent.",
  },
  too_large: { message: "The message was too large." },
  invalid: {
    message: "The message could not be sent as it was. Tell an admin.",
  },
  callback: {
    message: `${NOT_CONFIRMED} If this repeats, an admin can check the access token.`,
    uncertain: true,
  },
  network: { message: NOT_CONFIRMED, uncertain: true },
  timeout: { message: NOT_CONFIRMED, uncertain: true },
  redirect: { message: NOT_CONFIRMED, uncertain: true },
  http: { message: NOT_CONFIRMED, uncertain: true },
  sender_failed: { message: NOT_CONFIRMED, uncertain: true },
};
