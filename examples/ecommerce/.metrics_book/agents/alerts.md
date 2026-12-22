# Alert checks and the inbox

mb writes this file and `mb upgrade` rewrites it, so never edit it by hand.
Read it before you read your inbox, create or change an alert, or set notifications.

### Alert checks and the inbox

Read your inbox with `mb inbox --unread --json`. For an admin it also holds
`delivery` notices: an alert did not reach its Slack channel, and why. An entry
of `messages` has `undelivered` when your own email or Slack message did not
arrive. `uncertain` means that nobody knows, so never say it was not delivered.
Use `next_cursor` with `mb inbox --cursor <cursor> --json` for another page.
Narrow to one alert with `--rule <name>`, `--period <YYYY-MM-DD>` or both.
Mark one of your notifications read with `mb inbox read <id> --json`.
Mark every unread notification read with `mb inbox read-all --json`.
These commands use your own sign-in and the same visibility as the screen.

An alert's `when` is `{above: N}`, `{below: N}`, `{change: "-10%", against:
prior_period}` or `{outside: expected}`. `above` and `below` exclude N. A
range adds an inclusive far bound: `{above: 50, at_most: 100}` or
`{below: 50, at_least: 10}`. Two severities of one metric are two alerts with
adjacent ranges, such as critical `{above: 100}` and warning `{above: 50,
at_most: 100}`, which meet at 100 with no gap and no overlap. Never make a
second metric that goes empty above a bound just to feed an alert. `mb check`,
the CLI, the API and the database refuse `at_most` not above `above`,
`at_least` not below `below`, a far bound without its near one, and `above`
with `below`. Personal and team alerts take `--at-most` and `--at-least` on
`mb alerts create` and `mb alerts set`. A condition given to `mb alerts set`
replaces the whole old one, so repeat `--at-most` or `--at-least` to keep a
range. A value that moves past the far bound
(80 to 120) is not in that rule's range, so it raises nothing there and the
other rule picks it up. A project alert with `by:` may say `skip_empty: true`
to leave out a group whose `by` values are all empty, so a rating with no
partner names nobody; the default is false. It leaves nothing out when a `by`
field is masked for the reader, because a masked value reads as empty.

`max_messages: {count: 3, per: week}` limits how many emails and how many Slack
messages an alert sends each person, and each Slack channel, in a calendar day,
week or month. `count` is 1 to 100 and leaving the field out means no limit.
Personal and team alerts take `--max-messages 3/week` or `--max-messages none`
on `mb alerts create` and `mb alerts set`. `mb alerts set --id ID --max-messages
3/week` changes your own alert and nothing else of it. The last message says that
it is the last. The inbox shows a person what was held back, unread, also when
they turned the inbox off for the alert. For a Slack channel, the alert and its
metric show the numbers. A new window sends what was held back only if a check
still finds it for the same period, which a daily alert has usually left by then.
A daily digest is outside the limit.

`mb alerts test RULE --dry-run --json` asks the API to evaluate now as the
rule's recipients. It requires admin permission and writes only audit rows.
Use `--as EMAIL` to show one recipient's preview. A withheld item contains no
number, change or group values.
`mb alerts preview RULE|ID [--team] --json` shows how a rule would have
fired over its last `--periods` (default 6, at most 12). It shows each
period's value or how many groups crossed the threshold. For the latest
period it ranks the groups and counts notification items before delivery
preferences apply. `--period` takes the first day a notification names, and
reads the periods ending with that one. If the rule fires, it includes one example notification.
Give `--metric` and a condition to preview a draft. The request is audited
and uses your row rules and masking. A masked metric shows no numbers.
A personal or team alert is checked when it is saved. After that, every alert
is checked once a data run has published and written its catalog, and the API
fills each person's inbox. A follow-up record type must attach to the metric and declare
`status` with choices `open` and `done`. Its policy must allow the core
`alerts` principal to write it. To explain and close a follow-up, use the
action declared with `target.explanation` and run
`mb actions run ACTION --record-id ID --field text=EXPLANATION --json`.
The action saves the explanation on the follow-up's metric and date and
closes the follow-up in one write.

`mb alerts list --json` has `slack_channels` on a project alert that names one: what
became of its newest message there, for everyone who may read the alert. Read it
before you call a quiet channel good news.
`mb alerts list --json` lists personal, team and project alerts with scope,
edit permission and mute status. Personal alerts belong to you; project alerts
change in git. Only appointed alert editors who are team members can create,
change, pause or remove a team alert with `mb alerts set --team ROLE` and
`mb alerts remove ID --team ROLE --expect-revision REVISION`. `mb alerts reset ID`
checks your own alert again now and tells you again if it still fires for the
latest period. Run `mb alerts reset ID --team ROLE` only when a person asks: it
messages the whole team. Inbox entries of the current period are removed, and
messages not sent yet are dropped. Slack messages and emails already sent stay,
and a new message is sent. A reset works once in 10 minutes, and its `--dry-run`
asks the api. `last_checked_at`, `checking`, `check_failed` and `check_retries` in
the list say how each was last checked. With `check_retries` the failed check is
tried again by itself within about 15 minutes: wait for it. Members can mute one
for themselves with `mb alerts mute ID`. Admins replace a team's editors with
`mb curation alert-editors set ROLE --people EMAIL --expect-revision N`,
or `--clear` to remove all editors. This curation write needs the person's
instruction and `mb login --scopes access:write`. Settings > Alert rules groups
all three scopes; Settings > Notifications controls delivery.

Choose your own delivery settings with `mb notifications settings --json` and
`mb notifications set --channel inbox --channel email --quiet 22:00-07:00
--timezone Europe/Copenhagen --digest daily --json`. Repeat `--channel` to
set defaults for alerts. To choose channels for one alert, use
`--rule net_sales_down=email,slack`. Use `--rule net_sales_down=none` to mute
that alert and `--rule net_sales_down=default` to follow your defaults again. The three question events are rules
with these names: `question:asked`, `question:answered` and `question:verified`
(for example `--rule question:answered=email`). `--dry-run` shows
before and after without saving. Email and Slack require project opt-in in
`stack.yml` notifications and jobs-only secret names in `secrets.yml`.

Read the active warehouse's profiling limits and reserved usage with
`mb warehouse resources --json`. An administrator can apply a reviewed policy with
`mb warehouse set-resources --from policy.json --expect-revision N` or restore project defaults with
`mb warehouse reset-resources --expect-revision N`. Use the revision returned by the read. Both changes support `--dry-run` and require a
person's `access:write` grant when applied.
