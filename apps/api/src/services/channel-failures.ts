import { z } from "zod";

/**
 * Why an alert did not reach its Slack channel, as an admin reads it: what
 * happened and what to do. Each is said once a week at most. The first four
 * are decided before anything is sent; the rest is what the sender or Slack
 * answered (stack/runner, notify_lane.py).
 */
const NOT_ALLOWED =
  "A channel gets only what every signed-in person may see. Notify people or roles instead, or use a metric that is open to everyone.";
const UNCONFIRMED =
  "It is not known whether the message arrived, and it is not sent again. Look in the channel.";
const NOT_SENT = "Nothing was sent. The next check tries again.";
export const CHANNEL_FAILURES = {
  dataset_closed: `The metric's data is not open to everyone. ${NOT_ALLOWED}`,
  row_rule: `The metric's data shows each person their own rows. ${NOT_ALLOWED}`,
  policy_tag: `A policy tag hides the number or its breakdown from some people. ${NOT_ALLOWED}`,
  no_longer_allowed: `The access rules changed before the message went out. ${NOT_ALLOWED}`,
  slack_channel_unlisted:
    "stack.yml lists no such channel under notifications.slack_channels, or the alert no longer names it.",
  slack_channel_missing:
    "Slack finds no such channel for the app. If it is private, add the app to it in Slack. Otherwise check its ID in stack.yml.",
  slack_channel_not_member:
    "The app is not in the channel. Add it in Slack, under the channel's integrations.",
  slack_channel_archived:
    "The channel is archived in Slack. Unarchive it, or list another channel in stack.yml.",
  slack_channel_shared:
    "The channel is shared with another organisation, so no numbers go to it. Use a channel that only your own organisation can join.",
  slack_channel_unchecked: `Slack did not say whether the channel can take the message. ${NOT_SENT}`,
  slack_rights_missing:
    "The Slack app may not do this. It needs the rights chat:write, channels:read and groups:read. Add them and install the app again.",
  slack_token_refused:
    "Slack refused the app's token. Store a new one with mb secrets set and deploy.",
  slack_refused: `Slack refused the message. ${NOT_SENT}`,
  channel_disabled: "Slack messages are turned off in stack.yml.",
  expired:
    "Nothing took the message for two days, so it was not sent. Check that the jobs service runs and that stack.yml lists the channel.",
  too_large: "The message was too large for Slack.",
  invalid: `The message did not fit what may be sent. ${NOT_SENT}`,
  address: UNCONFIRMED,
  network: UNCONFIRMED,
  timeout: UNCONFIRMED,
  redirect: UNCONFIRMED,
  http: UNCONFIRMED,
  callback: UNCONFIRMED,
  sender_failed: UNCONFIRMED,
} as const;
export const channelFailure = z.enum(
  Object.keys(CHANNEL_FAILURES) as [
    keyof typeof CHANNEL_FAILURES,
    ...(keyof typeof CHANNEL_FAILURES)[],
  ],
);

const NOT_REPEATED =
  "The send was not confirmed, so the message may still have arrived. It is not sent again.";
/**
 * Why a person's own message of an alert did not arrive, as they read it. The
 * alert itself is in the inbox. A reason the person chose, such as a mute, is
 * not here and is not shown.
 */
export const PERSON_FAILURES: Readonly<Record<string, string>> = {
  slack_user_not_found:
    "Slack has no account with the address you sign in with here.",
  slack_user_changed:
    "Another Slack account has the address you sign in with now. The next message goes there.",
  callback:
    "The send was not confirmed, so the message may still have arrived. It is not sent again. An admin can check the access token.",
  provider_refused: "The message was refused, and it is not sent again.",
  channel_disabled: "The project has turned this off.",
  no_longer_allowed: "Your access to the number changed before it was sent.",
  too_large: "The message was too large.",
  invalid: "The message did not fit what may be sent.",
  address: NOT_REPEATED,
  network: NOT_REPEATED,
  timeout: NOT_REPEATED,
  redirect: NOT_REPEATED,
  http: NOT_REPEATED,
  sender_failed: NOT_REPEATED,
};
