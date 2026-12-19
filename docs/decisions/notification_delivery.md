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
  not change. Beside the new objects, the migration only extends
  `delivery_reconcile`.
- **A later check compares sets, not numbers.** An alert that finds the same
  values over the limit, with other numbers, sends nothing. A value that was
  not over it before is one reply in the Slack thread. On email it is one more
  message with the same subject, the new values first, at most one per person,
  rule and local day, counted on the day it is due. A unique index keeps that
  limit. A value that went back within its limit and returns the same period
  sends nothing: the inbox adds no row for it either.
- **A thread is one metric and one severity.** An alert edited from warning to
  critical, or to another metric, starts a new first message when a value is new
  to the inbox. It never replies under the old headline. The inbox groups its
  entries the same way. Values told at the old severity or metric do not count
  as told at the new one.
- **A thread is one Slack account.** Before each reply the lane looks the
  sign-in address up again, one more request. If the address now finds another
  account, the reply is not sent and the event ends as `slack_user_changed`.
  Its value is in the inbox, and the next new value starts a new first message
  that lists every value over the limit. If the address finds nobody, the
  thread is kept for when it does.
  A thread from before the account was stored takes no more replies, and a lane
  older than the database sends no reply.
- **The api renders, the lane checks.** The api holds the formats, the value
  names and the decision about what this person may see. The lane holds the
  credential. The lane accepts a closed list of block forms and tags, so a
  mistake in the renderer is a message not sent, never markup from data.
- **Every send is a new decision.** The snapshot says which values the
  recipient's own evaluation found. Whether they may still see them is decided
  and audited when the message is sent. A personal or team alert is refused,
  not shortened, when that decision is no or a newer catalog overtook it
  ([team alerts](team_alerts.md)). A project alert then says only that it
  fired, with a link to the metric and without the alert's name.
- **The numbers are the alert's.** The message formats each value with the
  metric's own format and computes none. Its link opens the alert on the same
  period.
- **An uncertain send is never repeated, an unsent one is.** The values of an
  event the database released to the lane count as told, whatever the provider
  answered. A message sent without its numbers told nobody a value, so the
  values follow once the person may see them. An event that ended before its
  release told nobody, also when the api could not decide it: the next check
  queues its values again, and it uses up no day's email. An alert with more than 500 values over its limit is the
  exception: only 500 are stored, so a later message also needs a new inbox
  row.
- **A failed message is shown where the alert is.** The inbox answer carries the
  newest send of each entry and channel when it failed, with a closed reason and
  a sentence from the api. It says "not confirmed" when the answer left it open
  whether the message arrived. The inbox shows it, and the alert's page beside
  the numbers. A send that the person's own choice ended, such as a mute or a
  channel they turned off, is no failure and is not shown. Three gaps stay. A person who
  left the inbox out of the alert's channels sees nothing. A later message that
  arrives hides an earlier one that did not. And two reasons that mostly stand for
  the person's own choice can have another cause, which is then not shown either:
  `recipient_unavailable` a newer catalog or an access change, and
  `channel_disabled` a channel the project turned off.
- **The inbox decides what is new.** A first message needs a new inbox row, so a
  person who adds a channel, leaves the digest or is upgraded to this queue is
  not sent the alerts they had. A value the older queue carries on the same
  channel, such as in a digest, counts as told. One that failed there does not,
  so a digest whose answer timed out can be followed by a message with the same
  value.
- **One extra email a day follows the day it is due.** A change to quiet hours
  moves an email that waits to another day. Around that moment two can leave on
  one day, or a later one can wait a day longer.
- **Content has an end.** The rendered text is kept only while its send is under
  way; a constraint refuses it on any other event. The message and the values it
  showed are deleted 90 days after the message was created. A period is a day, a
  week or a month, so no check still compares with them by then. The api does
  this every ten seconds with the rest of reconciliation, because a project that
  turned its last channel off runs no lane. The same pass ends what waits on a
  channel the project turned off.
- **A check during a send waits for the next check.** While a first message is
  being sent, a check that finds another value queues nothing. The value goes
  out with the check after it, usually the next data run. If no later check looks
  at that period, the channel never gets it.
- **The two queues take turns.** Each child of the lane sends one thing and
  picks at random which queue it asks first, so a long line of alerts holds up
  no question or digest.
- **A channel gets what every viewer may see, or nothing.** A project alert can
  name a Slack channel of `stack.yml`. Who reads it is Slack's to decide, so the
  alert is read for a principal of its own kind, `channel`, with the role
  `viewer` and no attribute. Cerbos must let it describe and query every dataset
  of the metric and none may have a row rule. It unmasks no policy tag, also
  when the project lets `viewer` do so, and an answer with a masked field is
  refused whole. A total or count that a tag shows to everyone
  (`aggregates: allowed` or `count_only`) is no masked field, and goes out. A
  refusal sends
  nothing, not the line without numbers that a person gets, because the line
  tells that a limit was crossed. `mb check` refuses what it can see in the
  files, and the api decides again at every read. The kind is its own so that a
  policy can refuse channels and the audit tells them apart.
- **The channel is chosen in git.** Project alerts alone name one, and
  `notifications.slack_channels` lists which are allowed, by Slack id. A person
  reviews both. There is no screen, so nobody can point numbers at a channel
  without a pull request. The reviewer answers for guests.
- **A channel has a queue of its own.** `alert_channel_event` is keyed by
  channel name, rule and period, and has no person in it. Nothing in it is
  withheld: an event goes out whole or not at all. Its state says what was told,
  as in the queue for people, so a later value is one reply in the thread.
- **The lane asks Slack about the channel before each message.** One request to
  `conversations.info`, which needs `channels:read` and `groups:read`. The app
  must be in the channel, it must be open, and no other organisation may share
  it. No answer means no message. The database holds the channel's name only;
  its id comes from `stack.yml` in the image, and the alert's own file there
  must still name the channel. So no stored value can point a number at a channel
  the project did not choose for that alert. Without `chat:write.public`, Slack
  itself refuses a channel the app is not in. Slack could still change the channel in the moment
  between the question and the post.
- **The admins hear why a channel got nothing.** A refusal of the policy or a
  send that failed puts a notice in the inbox of every admin: the alert, the
  channel and a closed reason, never a value, a group or Slack's own words. It
  can tell an admin that the alert fired. It is shown only while its reader is
  an admin, and the same reason comes at most once a calendar week. A message
  that the api did not decide in time is told too, because a daily alert's next
  check looks at another day. So is one that another catalog overtook, because
  a catalog job alone or a deploy asks for no check.
  `docs/security/threat_model.md` lists the cases that have no notice.
- **An alert is checked when it is saved, and then after each data refresh.**
  Saving a personal or team alert asks for a check at once, also while a data
  run works. A data run asks for its check when it publishes, and the api
  starts it when that run has written its catalog. Checked before, the message
  named a generation that the same run replaced moments later, and a channel
  never got it. A run that ended without a catalog, or whose runner is gone,
  holds up no check. The runner's lock on its run tells which one is gone, so
  there is no time limit to choose. When a deploy stopped the run, the check
  waits for the catalog of the new version: before it, the api finds no metric
  and nobody would hear anything.
- **A reset makes an alert start over for its current period.** The owner of a
  personal alert, or an editor of a team's, asks for it. `alert_rule_reset`
  deletes what the alert told for its last complete period and later, the inbox
  rows and the messages alike, and asks for its check as saving does. The same
  values then count as untold, so everyone who gets the alert is told once more
  if it is still over its limit. Older periods, the rule, its revision and a
  team's history stay: nothing was edited. `reset_at` on the rule keeps when.
  There is no cap on resets. The audit names who asked for each.
- **A reset never deletes a message that is being sent.** The sender's answer
  would be lost, and nobody would know whether the message arrived. So the reset
  is refused until it ends. It takes the locks of both claims before it looks,
  so no message starts being sent between the look and the delete. A paused
  alert and one whose own check waits are refused too.
- **A refused message is tried again, an unanswered one is not.** Slack's refusal
  means that nothing was posted, so those values count as untold and the next
  check of the same period queues them again. A timeout counts as told, and so does one of Slack's
  own server errors, which can follow a message that was posted.
- **An alert may have a limit on its messages.** `max_messages` is a count from
  1 to 100 per day, week or month, or null for none, on a personal, team or
  project alert. It counts for each person and channel, and for each Slack
  channel. What was sent or may have been sent counts, replies included. What
  was surely refused does not. The inbox has no limit.
- **The claim counts, not the check.** `alert_message_take` and
  `alert_channel_take` count under the lock that every claim takes, so two
  checks cannot both pass the limit. They count at the moment the message would
  leave, because quiet hours can move it to another day. So a message over the
  limit is queued first and then ends as `message_limit`, before any api or
  provider sees it. An alert with a limit has one message at a time on its way
  to a person and channel. Otherwise two could both call themselves the last.
- **A message that was held back told nobody.** It ends before its release, so
  the next check of the same period queues its values again, and in a new window
  they go out. There is no timer: if no check looks at that period again, the
  inbox alone has them. Only the newest held-back event of a message is kept, or
  an hourly check would add one each hour.
- **The windows are calendar windows.** A day, week or month starts at midnight
  in the person's timezone, as quiet hours do, and in UTC for a Slack channel.
  The week starts on the project's `week_starts`. The database does not know
  that day, so the api puts it in the event's state with the limit. For a
  personal or team alert the queue refuses a limit that is not the rule's own.
- **The last message says that it is the last.** The claim tells the lane which
  window is used up, and the lane adds one fixed line. The api does not write
  it, so a message without its numbers has the line as well. The inbox and the
  opened alert say "not sent" with the limit, not "not delivered": nothing
  failed, and no admin hears of it. For a Slack channel the last line is the
  only sign.
- **A digest is outside the limit.** A daily digest is one message about every
  alert, at most one a day. No single alert's limit holds it back, and it uses
  up none of one. A person who asked for a digest already limited their messages.
- **A changed limit holds at once, and a reset starts the count over.** The
  count goes by the rule's name, so an edit of a team or project alert keeps
  what was sent. A reset counts from `reset_at`, also for messages about older
  periods. A personal alert has no edit of its own: the screen makes a new
  alert in its place, and that one starts at zero.
- **At most 20 values are listed.** The rest is counted in one line. A name is
  cut at 120 characters and a payload at 24,000 bytes, below the sender's cap.

## Not built yet

- The first Slack message is not updated in place and not rewritten when its
  reader loses access. Both need `chat.update`, a new outbound operation with
  its own security review. Until then `withdrawn_at` only closes a message: a
  change that is refused sets it, and nothing more goes to that message. The
  function that rewrites one comes with `chat.update`.
- A value back within its limit sends nothing.
- A daily digest is still a count from the old queue, not a list of values.

## When the old queue goes

`notification_delivery` goes when digests and question events are rendered by
the api on the message queue. Until then both exist.

## Rolling back

An api from before this queue does not review it. A lane of this version then
ends each waiting message as a failed send after eight seconds, and the older
api does not send it again. A lane from before the limit on messages does not
know the claim of a last message, so it sends every message but that one. Roll back the jobs image with the api, or expect
the alerts waiting at that moment in the inbox only.

## Stops being right when

- a message needs something outside the closed list of forms, such as a button;
- Slack or the email provider offers an idempotency key that makes a retry
  safe;
- a person wants every new value by email the same day.
