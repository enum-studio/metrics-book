# One message per alert and period

A breakdown alert used to send one email and one Slack message per value over
its limit. A person now gets one message per alert and period on each channel,
and it lists the values. Spec:
[notification delivery, D5 and D8](../specs/2026-12-18-notification-delivery.md).

## Decision

- **A queue per message, beside the old one.** `alert_message` is one row per
  person, channel, rule and period, with the state last sent and the
  provider's reference. `alert_message_event` is one row per send. The older
  `notification_delivery` queue keeps daily digests and question events and did
  not change, so the migration only creates objects.
- **A later check compares sets, not numbers.** An alert that finds the same
  values over the limit, with other numbers, sends nothing. A value that was
  not over it before is one reply in the Slack thread. On email it is one more
  message with the same subject and the full list, at most one per person, rule
  and local day. A unique index keeps that limit.
- **The api renders, the lane checks.** The api holds the formats, the value
  names and the decision about what this person may see. The lane holds the
  credential. The lane accepts a closed list of block forms and tags, so a
  mistake in the renderer is a message not sent, never markup from data.
- **Every send is a new decision.** The snapshot says which values the
  recipient's own evaluation found. Whether they may still see them is decided
  and audited when the message is sent.
- **The numbers are the alert's.** The message formats each value with the
  metric's own format and computes none. Its link opens the alert on the same
  period.
- **An uncertain send is never repeated.** The same values do not queue a
  first message again after a failure. A new value does. A failed extra email
  uses up that day's email.
- **At most 20 values are listed.** The rest is counted in one line. A name is
  cut at 120 characters and a payload at 24,000 bytes, below the sender's cap.

## Not built yet

- The first Slack message is not updated in place and not rewritten when its
  reader loses access. Both need `chat.update`, a new outbound operation with
  its own security review. The tables and `alert_message_withdraw` already hold
  what it needs.
- A value back within its limit sends nothing.
- A daily digest is still a count from the old queue, not a list of values.

## When the old queue goes

`notification_delivery` goes when digests and question events are rendered by
the api on the message queue. Until then both exist, and the lane takes from
the message queue first.

## Stops being right when

- a message needs something outside the closed list of forms, such as a button;
- Slack or the email provider offers an idempotency key that makes a retry
  safe;
- a person wants every new value by email the same day.
