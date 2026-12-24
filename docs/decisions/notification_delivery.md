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
- **A channel's state is shown on the alert.** An admin's notice comes once a week
  and only to admins, so everyone else would take a quiet channel for a good number.
  `GET /api/v1/me/notification-settings` lists the project alerts a person may read.
  Each carries `slack_channels`: the last check's refusal while it stands, otherwise
  the newest message, in words without a value, a group or a setting. It is left out
  like the alert itself for who may not read it. A message exists only where a limit
  was passed. That tells a reader nothing new, because a channel never gets a number
  behind a policy tag, but on rows of their own only a refusal is shown. The admins'
  notice links to the alert. Every reason has its words in one table,
  `channel-failures.ts`, and "not confirmed" is never called "not delivered".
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
- **A channel gets what the role `viewer` sees, or nothing.** A project alert can
  name a Slack channel of `stack.yml`. Anyone in the channel can read it, with or
  without an account, and posted numbers stay in Slack after access closes or more
  people join. So the alert is read for a principal of its own kind, `channel`, with the role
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
  without a pull request. The reviewer answers for guests of the workspace, who can
  come from other companies. So `/alerts/` has an owner in a new project's
  `CODEOWNERS`, and `mb check` warns when an alert names a channel and the folder
  has none.
- **A check that met a failure that can pass is tried again.** A short outage
  would otherwise lose a day's message without a word. `alert_check` keeps the
  tries and the time of the next one, so a restart does too: at most three more,
  after about 1, 5 and 15 minutes. It repeats the whole check, for people and
  channels alike. The period stays that of `requested_at`, and the inbox and the
  queues know what they told, so nothing is said twice. A check that waits takes no
  place among the twenty of a pass. Saving an alert, or a new data run, starts with
  all tries. An alert with more than 1,000 groups is not tried again, because no
  later read can hold them. A follow-up that could not be opened is not either.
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
  an admin, and the same reason comes at most once a calendar week. An alert that
  no try could read is told too, and so is one with too many groups: nobody knows
  whether it would have fired. A message that the api did not decide in time is
  told when no try is left, because a daily alert's next check looks at another
  day. One that another catalog overtook is told at once, because a catalog job
  alone or a deploy asks for no check. `alert_channel_refusal` keeps the last
  check's reason until a check can read the alert again.
  `docs/security/threat_model.md` lists the cases that have no notice.
- **An alert is checked when it is saved, and then after each data refresh.**
  Saving a personal or team alert asks for a check at once, also while a data
  run works. A data run asks for its check when it publishes, and the api
  starts it when that run has written its catalog. Checked before, the message
  named a generation that the same run replaced moments later, and a channel
  never got it. A run that ended without a catalog, or whose runner is gone,
  holds up no check. The runner's lock on its run tells which one is gone, so
  there is no time limit to choose. After a deploy, every check waits for the
  catalog of the new version, that of a saved or resumed alert too: before it, the
  api finds no metric, and the check would pass without having looked at anything.
- **A reset makes an alert start over for its current period.** The owner of a
  personal alert, or an editor of a team's, asks for it. `alert_rule_reset`
  asks for its check as saving does, and the values told for the current period
  count as untold, so everyone who gets the alert is told once more if it still
  fires for the latest period. Inbox entries of the current period are
  removed, and messages not sent yet are dropped. Slack messages and emails
  already sent stay, and a new message is sent. Older periods, the rule, its
  revision and a team's history stay: nothing was edited. The audit names who
  asked for each reset and how many entries and messages it deleted. The answer
  does not, because the number tells how many members the alert told.
- **The current period of a reset is two dates.** They are the first day of the
  last complete period and of the one after it, for a check that ran past
  midnight before the reset did. Everything from that day on would be too much:
  a daily alert changed to monthly would lose two months of everyone's daily
  entries, and one monthly check writes none of them again.
- **A reset leaves the entries of members who muted the alert.** The check it
  asks for skips them, so what it deleted would never come back.
- **An alert is reset at most once in 10 minutes.** Each reset messages everyone
  who gets the alert. `reset_at` on the rule says when the last one was. A failed
  check is no exception, as it was before checks were tried again. The tries come
  by themselves 1, 5 and 15 minutes apart, so a person who sees the failure has a
  way on, and an alert out of tries is past the 10 minutes. Only a check that no
  later try can mend ends sooner, and a reset would not mend it either. The
  exception also let a team be messaged as often as a check failed for one of its
  members. Stop this when a limit on messages per alert makes it pointless.
- **Only a check that passed counts as one.** "Checked 08:12" beside a check that
  failed would say that the number is fine. So the two lists say `check_failed`
  until the alert's next check passes, and a data run counts only when every
  alert it checked passed, and only when it was asked for after the last save,
  resume or reset. A check that found nobody to evaluate the alert for passes
  too, but looked at no number, so the lists name no time then. A check that waits for another try is not `checking`:
  nothing happens for up to 15 minutes. It reads as `check_failed`, also when a
  data run passed meanwhile, with `check_retries` beside it, and the screen says
  that it is tried again. A reset replaces it, and the new check starts at once.
- **A reset never deletes a message that is being sent.** The sender's answer
  would be lost, and nobody would know whether the message arrived. So the reset
  is refused until it ends. It takes the locks of both claims before it looks,
  so no message starts being sent between the look and the delete. A paused
  alert and one whose own check is due or runs are refused too. A dry run asks the same
  function and rolls it back, so it is refused for the same reasons.
- **A refused message is tried again, an unanswered one is not.** Slack's refusal
  means that nothing was posted, so those values count as untold and the next
  check of the same period queues them again. Some causes pass by themselves: Slack
  limits the rate, cannot be reached or does not answer about the channel, or the
  api restarts before it decided. Such a message waits and goes again without
  another check, at most three times, after about 1, 5 and 15 minutes. Each try is a
  new claim that the api decides afresh, so the sender of an old one can send
  nothing. A changed catalog is final, because the stored numbers are of the old one. A timeout counts as told, and so does one of Slack's
  own server errors, which can follow a message that was posted.
- **An alert may have a limit on its messages.** `max_messages` is a count from
  1 to 100 per day, week or month, or null for none, on a personal, team or
  project alert. It counts for each person and channel, and for each Slack
  channel. What was sent or may have been sent counts, replies included. What
  was surely refused does not. For a channel, `alert_channel_unsent` is the one
  list of those reasons, for the count and for what counts as told. A message
  that was too large counts although it was never sent, because not every path
  to that reason is proven to come before the post. The inbox has no limit.
- **The claim counts, not the check.** `alert_message_take` and
  `alert_channel_take` count under the lock that every claim takes, so two
  checks cannot both pass the limit. They count at the moment the message would
  leave, because quiet hours can move it to another day. So a message over the
  limit is queued first and then ends as `message_limit`, before any api or
  provider sees it. An alert with a limit has one message at a time on its way
  to a person and channel. Otherwise two could both call themselves the last.
- **A message that was held back told nobody.** It ends before its release, so
  the next check of the same period queues its values again, and in a new window
  they go out. There is no timer: if no check looks at that period again, as for
  most daily alerts, the inbox alone has them. So the claim that holds one back
  also shows its inbox rows, unread, to a person who left the inbox out of the
  alert. Otherwise it would be visible nowhere. Only the newest held-back event of
  a message is kept, or an hourly check would add one each hour.
- **The windows are calendar windows.** A day, week or month starts at midnight
  in the person's timezone, as quiet hours do, and in UTC for a Slack channel.
  The week starts on the project's `week_starts`. The database does not know
  that day, so the api puts it in the event's state with the limit. For a
  personal or team alert the queue takes the rule's own limit instead.
  Where clocks go back at midnight, as in Havana, that day starts at the second
  midnight, so for one repeated hour a year the limit holds nothing back.
- **The last message says that it is the last.** The claim tells the lane which
  window is used up, and the lane adds one fixed line for that place: email, a
  direct message or a channel, where the window is UTC's. The api does not write
  it, so a message without its numbers has the line as well. A channel's last
  message is broadcast when it is a reply, because the line is the only sign the
  channel itself gets and a thread hides it.
- **Nobody goes quiet without that line.** The event keeps in `last_line` that it
  carried it. A limit set below what was sent already, or a last message without
  an answer from the provider, would end in silence. So over the limit, when the
  newest message of the window did not carry the line or was not confirmed, one
  `extra` message goes out with it, and never two in a row. A line counts only for a limit
  of the same kind: "the last today" does not say that the week is used up, so a
  limit changed from a day to a week says it again. So does one that was raised,
  sent more and was lowered again. If that one is not confirmed either, the
  admins get the channel's notice with the reason `message_limit`; a person has
  the inbox.
- **The line is true for emails that another rule keeps back.** After the first
  email of a period, a person gets at most one more a day from an alert. What
  that keeps out of the emails of an alert with a limit shows in the inbox too,
  because its last email said that Metrics Book has the rest.
- **A message that was held back is no failure.** The inbox and the opened alert
  say "not sent" with the limit, and an alert's Slack channel reads "held back by
  the message limit" (`limited`), not "not delivered".
- **A digest is outside the limit.** A daily digest is one message about every
  alert, at most one a day. No single alert's limit holds it back, and it uses
  up none of one. A person who asked for a digest already limited their messages.
- **A changed limit holds at once, and a reset starts the count over.** The
  count goes by the rule's name, so an edit of a team or project alert keeps
  what was sent. A reset counts from `reset_at`, also for messages about older
  periods. A personal alert has one edit of its own, its limit.
  `alert_personal_limit` changes it in place and moves the messages that wait to
  the new one. It makes no new revision and asks for no check, so limiting a
  noisy alert does not send it once more. A check at work may have read the old
  limit, so the queue takes the rule's own, under the rule's lock, and not what
  the check says. The change is in the audit with the new limit, and needs the
  person's own live session, as a reset does. For any other change the screen makes
  a new alert in its place, and that one starts at zero.
- **Only a message that may have arrived counts.** `invalid` means that nothing
  was posted, such as without a token, so a week in which the sender was set up
  wrong uses up nobody's limit. Once a message has left, an answer that does not
  fit reads `callback`, and that one counts.
- **At most 20 values are listed.** The rest is counted in one line. A name is
  cut at 120 characters and a payload at 24,000 bytes, below the sender's cap.

- **Work in an app uses the older queue.** A new piece is a `notification` of kind
  `work` that is never visible in the inbox, because the work itself is listed there, worked out
  when a person looks. It holds no title: the title and date are read when it leaves, so an update
  reaches a message that waits. It differs from an alert in one way. When the person may not see it any
  more, nothing is sent, where a project alert says that it fired. A line that something waits
  would tell a person who left that it does. In a digest it leaves the count too, and a piece
  past the sixteen that the api looks at waits for the next digest.
- **An app's owner reads of a sensitive permission in the inbox alone.** A `notification` of
  kind `access` says who gained it and who made the change. It holds ids, and the names are read
  when the inbox is. Nothing is queued for email or Slack ([apps](apps.md)).
- **The limit on an app's messages is counted when a piece is set.** The count is a row of
  `query_rate` for the person and app, on the UTC day, and not a count of messages, which go
  30 days after their piece ended. With quiet hours or a digest, the messages of one day can leave on the next.

## Not built yet

- The first Slack message is not updated in place and not rewritten when its
  reader loses access. Both need `chat.update`, a new outbound operation with
  its own security review. Until then `withdrawn_at` only closes a message: a
  change that is refused sets it, and nothing more goes to that message. The
  function that rewrites one comes with `chat.update`.
- A value back within its limit sends nothing.
- A daily digest is still a count from the old queue, not a list of values.

## When the old queue goes

`notification_delivery` goes when digests, question events and work in apps are
rendered by the api on the message queue. Until then both exist.

## Rolling back

An api from before this queue does not review it. A lane of this version then
ends each waiting message as a failed send after eight seconds, and the older
api does not send it again. A lane from before the limit on messages does not
know the claim of a last message, also during a deploy that starts the api first,
so it sends every message but that one, and the next check queues it again. Roll
back the jobs image with the api, or expect the alerts waiting at that moment in
the inbox only. A lane from before migration 0152 also reports `invalid` for a
message that left, when the provider's answer did not fit. With the newer
database that message does not count against a limit, so a person can get
more than it allows.

Run `down/0148` when the api goes back to a version without Slack channels. That
api reads an admin's notice about a channel as a question, and the inbox of every
admin who has one fails. The down migration deletes those notices. An alert check
that waits for another try holds nothing up: the older api takes it at once.

Run `down/0152` and then `down/0150` before it when the api goes back to a
version without a limit on messages, for two reasons. That api reads a team's
history strictly, and the list of a team's alerts fails on a change that holds
`max_messages`. And it has no words for an admin's notice that a limit held a
message back. The down migrations take both out. Every alert then sends all its
messages again.

## Stops being right when

- a message needs something outside the closed list of forms, such as a button;
- Slack or the email provider offers an idempotency key that makes a retry
  safe;
- a person wants every new value by email the same day.
