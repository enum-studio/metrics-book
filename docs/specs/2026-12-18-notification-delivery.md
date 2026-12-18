# Notification delivery: Slack, email and webhooks

Reviewed 18 December 2026 and changed after a security review of the design.
The look follows pictures the owner is still reading; his comments go into the
step that builds each screen.

The owner wants an admin to set up Slack, see that it works and send a test
message. People carry a Slack identity so a message can name them. Each team
has its own channels. A person can be told directly. A team keeps lists of its
people. A webhook is declared in the project and adjusted per alert.

This adds to [alerts for business users](2026-12-16-alerts-for-business-users.md),
whose steps 5 and 6 it carries out, and to [team alerts](2026-11-30-team-alerts.md).
Their access rules hold. Scheduled reports and weekly digests will use the same
destinations later, so a destination is its own thing and not a part of an
alert.

## What a person does

**An admin** opens Delivery in the workspace settings.

- **Delivery** shows Slack, email and webhooks as three cards: the state in one
  word, when it last sent, and how many failed this week. Anything broken is
  listed first, each with one button that repairs it or opens it.
- **Slack, not set up** is three steps: create the Slack app from a ready
  manifest, hand over its token, send yourself a test. A step turns green when
  the stack detects it, never by a tick.
- **Slack, connected** names the workspace and the bot, and lists what the
  connection can do in words: send direct messages, find your people, post in
  channels it was added to, see the private channels it is in. Each line is
  working or names the permission to add in Slack. Below: sent and failed this
  week, by reason.
- **People** lists each person with their Slack account and how it was found:
  matched by email, set by hand, or not found. The admin picks an account for a
  person who was not found. It counts once that person says it is theirs.
- **Email** shows the sender address, whether its domain is verified, the last
  send and what the provider refused.
- **Webhooks** lists the ones the project declares. One webhook shows its
  deliveries: status, duration, tries, the body that was sent, and Send again
  on a failed one.

**A team** has a Destinations tab on its page.

- **Groups** are named lists of the team's people, such as Finance leads. The
  team's alert editors keep them.
- **Slack channels, shared mailboxes and webhooks** are linked by an admin.
  Each says who would read it: "9 people read it. 2 are not in Finance", with
  the names for the admin.

**An alert editor** chooses in the alert builder.

- **Send to** is who: me, the team, or one of the team's groups.
- **By** is how. For me: in the app, email, Slack. For a team or a group, each
  person is reached the way they chose, and the editor may also send to the
  team's channels, mailboxes and webhooks.
- One sentence under a chosen channel says who reads it. A destination that
  would receive nothing for this alert says so, with the reason, and cannot be
  chosen.
- A webhook opens a few options, and the preview shows the exact body.

**A person** sees under Notifications where they are reached: the email
address, the Slack account found for them and how, and a button that sends a
test. When an admin picked an account for them, it asks "Is this you?".
Nothing else there changes.

**The message** is one per alert and period. In Slack it lists the values over
the limit with their numbers. Later changes arrive as replies under it. Email
shows the same as a table. Its numbers are the metric's own, and its link
opens the alert where each reads the same.

## Decisions

### D1. Two kinds of destination

A **personal** destination is a person's inbox, their email and a Slack direct
message. The message is evaluated as that person, as today. Nothing changes in
its access rules.

A **shared** destination is a Slack channel, a mailbox address or a webhook. It
has no rights of its own. An admin links it to exactly one team. It is
evaluated as the team's role alone: a principal `destination:<id>` of its own
`principal_kind`, `destination`, that holds that one role and no personal
attribute. Policy tests prove that this kind can only read. The request goes
through the same service layer as any other, Cerbos decides it, and
`audit_event` records it as `alert_check_destination` before anything is sent
(rule 5).

A shared destination gets the whole alert or nothing. Nothing is sent when:

- the role is refused the dataset, the metric, a filter field or the breakdown
  field;
- the metric, a filter field or the breakdown field is masked for the
  destination. **A destination never unmasks**, whatever its role may. So a
  field that carries a policy tag with a mask is masked for it, and a `deny`
  tag refuses it;
- the dataset has any row rule. A row rule binds to a person's attributes
  (`docs/decisions/row_permissions.md`). The destination has none and is
  refused.

There is no message "without numbers". A notice that says only that the limit
was crossed is a threshold oracle: an editor could lower the limit one edit at
a time and read a hidden value from whether the notice arrives
(`docs/decisions/team_alerts.md`).

No masked value leaves through a shared destination, hashed ones included. A
stable `h_` hash that leaves the stack is a pseudonymous identifier in a place
whose readers nobody decided on.

When nothing would be sent, the builder says "This destination will receive
nothing" with the reason, and refuses to save the choice. If a policy changes
later, the alert's row tells its editors the same. Both state facts about the
policy in git, never about data.

Clear tagged values are not built here. If a receiving system ever needs them,
the only door is in git: `unmask: [<tag>]` on the connection's `alerts:` block,
checked by `mb check` as `sync.unmask_*` is, with Cerbos deciding `policy_tag`,
`unmask` for the destination principal. A channel and a mailbox never get one.

Reason: a channel's members are Slack's to decide. The stack cannot know who
reads a channel tomorrow, so it sends only what every holder of the role may
see with nothing hidden, and says who reads it where it is chosen.

### D2. Groups, not email groups

A group is a named list of people in one team. It is not tied to email. Each
member gets their own message, evaluated with their own rights, the way they
chose. Recipients are the group's members who hold the team's role when the
alert is checked, so a person who leaves the team stops receiving at once.

Reason: "the whole team" plus "chosen people" on each alert covers the same
ground only by repeating the list on every alert. A named list is edited in one
place, keeps the builder at three choices, and serves reports and digests
later. A group opens nothing: it only narrows who is told. So alert editors
keep groups with their own sign-in, like team alerts. The builder gets no
person picker.

### D3. One Slack connection, owned by admins

One workspace per deployment. The bot token is `NOTIFY__SLACK__TOKEN`, as
today. The api never calls Slack and never holds the token. Everything the
screen shows about Slack was written by the notification lane.

The Slack app is created from a manifest the core ships. It asks for
`chat:write`, `users:read`, `users:read.email`, `channels:read` and
`groups:read`. It declares no interactivity, no events, no slash command and
no request URL. So nothing in Slack calls the stack, and the public-paths list
does not change (rule 1).

It does not ask for `chat:write.public`, `channels:join` or any `history`
scope. A person adds the app to a channel in Slack. That keeps joining a
visible act in the channel.

### D4. The directory is kept by the notification lane

The lane reads the workspace, its members and its channels each night and on
request.

- **Workspace:** team id and name, bot user and name, the scopes the token
  holds, how many members it has, when it was last checked.
- **Members:** member id, handle, display name, whether deleted, a bot or a
  guest. No email address of a Slack member is stored. The lane hands each
  page to a database function that matches on the sign-in email and keeps only
  the match.
- **Channels:** id, name, private or not, shared with another organisation or
  not, whether the bot is in it, archived or not, member count. Members are
  read only for a channel that is linked or is being inspected in the link
  dialog. An inspected list is deleted after 15 minutes.

One Slack account belongs to at most one person.

**An account set by hand counts only after the person confirms it.** An admin
who could set it alone could route another person's direct messages, evaluated
with that person's rights, to an account the admin controls.

- The picker shows the member id and the handle beside the display name.
- The person gets an inbox notice whenever their account is set or cleared.
- Under their own Notifications the person reads "Is this you?", sends a test
  to that account and answers yes or no. Until yes, the account addresses
  nothing: no direct message and no mention.
- Matching never changes a row set by hand.

Without `users:read` the People tab names the permission to add. Direct
messages then keep today's lookup by email at send time.

### D5. Where a mention is used, and what data may do in a message

- A direct message never mentions anyone.
- A channel message mentions only the person responsible for a value over the
  limit, at most five in one message. Until responsible people exist (step 7
  of the alerts spec), a channel message mentions nobody.
- A message never mentions a channel, everyone present or a user group.
- A person who was not found, or has not confirmed, is written as a plain
  name.

Text that comes from data never becomes formatting: breakdown values, names,
explanations. Escaping `&`, `<` and `>` alone does not stop a link or bold
text in Slack's `mrkdwn`. So data goes into `plain_text` objects, or into
`mrkdwn` with `verbatim: true` after escaping. A mention is the only live
element, and the core builds it from a member id that fits the pattern. A
security test sends a value that holds a URL, `*x*` and `<!channel>` and
proves it arrives inert.

### D6. Requests the lane carries out

A test message, a connection check, a directory refresh, a channel inspection
and a webhook replay are requests. The api decides the request through Cerbos,
writes the audit row and the request in one transaction, and notifies the
lane. The lane takes it, does it and reports back. The screen polls the
request.

This is a new table and not `job_request`: only the notification child holds
the notification secrets, and it has no access to the jobs lane's tables.

- A request names its target by a row: a destination, a person, a delivery or
  a channel the directory holds. It never carries a Slack id or an address
  from the caller.
- A test message is fixed text from the core, with the name of the person who
  asked. It holds no data, so it is not a data request.
- One open request per kind and target. A person sends at most 10 tests in 10
  minutes. Both limits are database constraints.
- Impersonation is refused on every request and on every other write here.
- Waiting: the button shows "Sending". After 30 seconds the screen says the
  lane has not answered and links to Ops. After 60 seconds the request fails
  with `lane_unavailable`.
- A failure is shown in words with the one thing to do about it.

### D7. A channel is linked to one team, with its readers counted in full

An admin links a channel the bot is in to one team. A channel is linked to at
most one team. In the browser the link needs a fresh sign-in.

The dialog counts who would read it and who of them is outside the team:

- Every channel member who is not matched to a person holding the team's role
  is outside. That includes a member the directory does not know.
- Guests are counted and named as guests. A channel shared with another
  organisation says so.
- A public channel is read by the whole workspace, so its readers are the
  workspace's members, not the channel's.
- A list that could not be read to the end is unknown, and the link is
  refused (`delivery.readers_unknown`).

When anyone is outside, the admin confirms one sentence: "Everyone in
#leadership may read Finance's alerts". The count they confirmed is stored.

Only the team's alert editors choose a linked channel on an alert. The builder
and the team page repeat who reads it, with the count, and with names only for
an admin.

A destination is **receiving** or **broken**, and a broken one sends nothing.
Broken has one reason:

- the bot is not in the channel, the channel is archived or gone, a permission
  is missing, or the token is refused;
- **the readers grew** (`outside_grew`): more people outside the team than the
  admin confirmed, or the channel turned public or shared. It stays broken
  until an admin confirms again;
- the mailbox was refused, or the webhook failed its last deliveries;
- the reviewed project no longer allows it (D11).

A broken destination shows on Delivery, on the team's page and on every alert
that uses it. Admins and the team's alert editors get one inbox notice when a
destination breaks and one when it works again, never one per failed message.

### D8. One message per alert and period, and one set of numbers

**A message never has numbers of its own.** Each number is the governed
metric's, read through the service layer with the rule's filters, breakdown
and period, and formatted as the metric is everywhere else. Each message links
to the alert, where the same period and filters show the same numbers. A
webhook body carries the same values and the same link. Nothing is computed
for a message alone, so nobody argues over two versions of a number.

The first time a rule fires in a period, each target gets one message. A
target is a person's channel or a shared destination.

- **Slack:** later changes in the same period are replies in the message's
  thread: a new value over the limit, a value back within it, a value handled.
  The first message is updated in place so it always lists the current state.
- **Email:** one email. A new value over the limit sends one more with the
  same subject, at most one a day per rule. Other changes are not emailed.
- **Inbox:** one entry that lists the values. Each value stays its own row, so
  each can be read and handled.
- **Webhook:** one request, or one per value when the alert says so. A later
  change is a new event with the same `id` and a higher `sequence`.

**Every reply and every update is a new evaluation**, decided by Cerbos and
audited like the first. A message is never kept current from stored numbers.

- The target lost access since the first message: the first message is
  rewritten once to a fixed line with no number ("This alert is no longer
  shown here"), a webhook gets one `withdrawn` event with no values, and
  nothing more is sent for that period.
- A destination is unlinked: its pending deliveries and tries are cancelled,
  the open period's message is withdrawn the same way, and nothing more is
  sent.
- A rule is paused: pending deliveries and tries are cancelled. Earlier
  messages stay as they are and are not updated while it is paused.
- A role, a tag or a policy changes: the next evaluation decides, as above.

Buttons in Slack are links. Nothing in a message calls back into the api.

### D9. Email

A person's own email stays personal and is sent as today.

A shared mailbox is an address an admin adds to one team. It is allowed only on
a domain the project lists in `stack.yml` under
`notifications.shared_email_domains`. `mb check` refuses a public mail
provider in that list, such as gmail.com or outlook.com
(`delivery.mailbox_domain_public`). Without the list no screen offers to add a
mailbox. The screen says what the stack knows: "Read by everyone with access
to the mailbox. Metrics Book cannot see who that is."

The Email page shows the sender address from `stack.yml`, the last send and
what the provider refused at send time. Whether the domain is verified is read
from the provider when the key may read it. With a key that may only send, the
page says the domain status is not available with this key. That key remains
the recommended one.

Bounces and complaints reported after a send need a key that may read sent
emails. That is the last step of the order and may be left out.

### D10. Webhooks

A webhook destination is a connection in git that says it takes alerts:

```yaml
# connections/erp_alerts.yml
kind: http
origin: https://erp.example.com
secret_names: [CONNECTION__ERP_ALERTS__SIGNING_KEY]
auth:
  sign: {scheme: standard_webhooks, secret: CONNECTION__ERP_ALERTS__SIGNING_KEY}
allow:
  - {operation: alert, method: POST, path: /hooks/alerts}
alerts: {operation: alert}
```

`mb check` refuses an `alerts.operation` that is not a `POST` in `allow`
(`connections.alerts_operation`) and one whose path holds `{entity_key}`.

The address and the signing stay in git and change through review (rule 6). An
admin links the webhook to one team in the database, like a channel.

Per alert, an editor sets:

- `per`: one request for the rule and period, or one for each value;
- `parts`: the values over the limit and the link back, each on or off. The
  one-sentence summary is always sent;
- `fields`: at most five fixed pairs the receiver needs, such as a routing
  key. A key is lower-case letters, digits and underscores, at most 40
  characters. A value is text of at most 200 characters.

There is no template language. The api renders the body, the sender signs and
sends those bytes unchanged, and the builder's preview shows the same bytes.

**Which process sends it.** The notification child holds only `NOTIFY__*` and
never sends a webhook. A webhook is sent by the action lane's dispatcher, as a
connection call is today: in a child of its own that receives only the secrets
that one connection names in `secret_names`.

- An api-issued single-use grant binds each try to the body's SHA-256 and to a
  digest of the origin, method, path and credential names. A declaration that
  changed since consumes the grant and sends nothing.
- The child may call three definer functions and nothing else:
  `destination_delivery_take`, `destination_delivery_grant` and
  `destination_delivery_finish`.
- `destination_delivery_security_test.py` proves that the child's environment
  holds only that connection's names, that it cannot call a notification
  function, and that the notification child cannot call these three.

**What a receiver can rely on:**

- `schema` is `metrics_book.alert.v1`. Within `v1`, fields are only added.
- `id` is stable for a rule and period, or for a rule, period and value.
  `sequence` starts at 1 and rises with each change. `event` is `fired`,
  `changed`, `resolved`, `withdrawn` or `test`.
- `id` and `webhook-id` are opaque. A receiver compares them and never reads
  meaning from them.
- With `scheme: standard_webhooks` the request carries `webhook-id`,
  `webhook-timestamp` and `webhook-signature`. `webhook-id` is unique for one
  event and the same on every try of it. Each try is signed again with a new
  timestamp.
- A request is at most 32 KiB. A longer list of values is cut, with
  `values_truncated: true` and the full count.
- Any `2xx` is delivered. The answer's body is not read as data.
- Tries: at once, after 1 minute and after 10 minutes, for a network error, a
  timeout, `408`, `429` and `5xx`. Any other answer fails at once. A redirect
  is never followed.

**Tries are a named exception.** A connection never retries, and the
notification lane never retries an uncertain send. A webhook for an alert may
try three times, because a machine has no inbox to fall back on and the
`webhook-id` lets a receiver drop a copy. The step that builds it writes the
exception into `docs/decisions/connections.md` and
`docs/decisions/reverse_etl.md`. It holds on one condition:

**Every try and every Send again runs the whole delivery decision again**: the
dataset, the metric, each filter field, the breakdown field and their tags,
for the destination principal, with a new grant. A try the decision refuses is
not sent, and the delivery ends as `no_longer_allowed`. A delivery stores the
fields it read and the tags it shows in clear (`unmasked_tags`, empty in this
design), as deliveries do today.

A delivery keeps its status, duration, tries, body and the first 256
characters of a failed answer for 30 days. The answer passes through the
connection sender's secret removal and is shown as text. Send again sends the
stored body with the same `webhook-id` and is offered for 7 days.

Only an admin reads the log. A stored body is shown only to an admin who may
query the dataset themselves and may unmask every tag the delivery shows in
clear. Otherwise the body is withheld, and the status, timing and reason stay.

### D11. What lives where

| What | Where | Who changes it | Audit |
|---|---|---|---|
| Which kinds of destination are on, the sender address, mailbox domains | `stack.yml`, git | pull request | git |
| Names of credentials | `secrets.yml`, git | pull request | git |
| A webhook's address, signing and operation | `connections/`, git | pull request | git |
| Slack workspace, members, channels | database | the notification lane only | none: a report, not a decision |
| A person's Slack account set by hand | database | admin sets, the person confirms | `slack_identity_set`, `slack_identity_confirm`, `slack_identity_clear` |
| A destination and its team, and the readers confirmed | database | admin | `team_destination_link`, `team_destination_acknowledge`, `team_destination_unlink` |
| A team's groups | database | the team's alert editors, admin | `team_group_create`, `team_group_update`, `team_group_delete` |
| An alert's group, destinations and webhook options | database | the team's alert editors | as team alerts today |
| Requests to the lane | database | admin; a person for their own test | `delivery_request` with its kind |

Every database write and its audit row are one transaction.

Linking a destination lets people outside a team read what the team's role may
see. From the CLI it therefore needs an admin's one-hour `access:write` grant,
like People and curation, and so does setting a Slack account by hand. In the
browser a link needs a fresh sign-in. Requests to the lane need `ops:write`
from the CLI, except a person's own test. Groups and an alert's choices use
the person's own sign-in, as team alerts do. Agents run any of these only when
a person tells them to.

Reading Delivery is for admins only. `ops_reader` does not read it: it names
people, channels and what was sent.

**When the git side is withdrawn**, the database row stays and stops working.
A domain leaves `shared_email_domains`, `slack_team_channels` goes off, or a
connection loses `alerts:` or changes its declaration. The sender reads the
reviewed project at send time, as a connection call does today. The
destination goes broken with a fixed reason (`kind_off`, `domain_not_allowed`,
`connection_changed`) and sends nothing until git allows it again.

Project alerts in `alerts/*.yml` name no linked destination. They can name a
channel of `stack.yml`, see
[A project alert names a channel](#a-project-alert-names-a-channel).

### D12. New outbound operations

All are fixed-host operations of the notification lane, admitted by the
isolated Python sender like the four that exist: `resend_email`,
`slack_lookup`, `slack_message` and, since project alerts can name a channel,
`slack_channel` (`POST https://slack.com/api/conversations.info`). The api gains
none.

| Operation | Method and address | Used for |
|---|---|---|
| `slack_auth_test` | `POST https://slack.com/api/auth.test` | workspace, bot and the scopes held |
| `slack_users_list` | `POST https://slack.com/api/users.list` | the members, 100 a page |
| `slack_channels_list` | `POST https://slack.com/api/conversations.list` | the channels |
| `slack_channel_members` | `POST https://slack.com/api/conversations.members` | who reads a linked or inspected channel |
| `slack_message_update` | `POST https://slack.com/api/chat.update` | keeping the period's message current |
| `resend_domains` | `GET https://api.resend.com/domains` | whether the sender domain is verified |

`slack_message` (`chat.postMessage`) gains `blocks` and `thread_ts`.
`slack_lookup` stays for deployments without the directory.

- The scopes come from the `x-oauth-scopes` header of the `auth.test` answer.
  The sender passes that one header on for that one operation.
- The two list operations may read 1 MiB per answer. Every other limit of the
  sender stays.
- The directory reads at most `notifications.slack_directory_max_members`
  members: 5,000 by default, from 100 to 50,000.
- A webhook is sent through the connection's own declared operation, by the
  action lane (D10).

Not added: joining a channel, deleting a message, reading history, uploading a
file, and any request from Slack or the email provider into the stack.

### D13. Credentials arrive as environment variables only

A credential reaches a process only as an environment variable that a person
sets with `mb secrets set` (rule 12). That stays. No screen takes a token.

Step 2 of the Slack setup says the token goes to whoever runs the server, and
links to the guide. The step waits. When the lane starts with the token it
calls `auth.test`, and the step turns green with the workspace's name. The
admin can ask for the check again.

The guide says how the token reaches the server without being pasted into a
chat or an email:

- the person who runs the server is added as a collaborator on the Slack app,
  copies the token there and runs `mb secrets set --from-clipboard`; or
- the admin runs `mb secrets set` themselves.

**Considered and not built: typing the token into the app**, stored encrypted
in the database. It would spare the trip to the server. What it costs:

- **Two rules change.** Rule 7 stores credentials as digests or public keys
  only, with two named exceptions. Rule 12 lets secrets reach processes as
  environment variables only. Both would gain an exception, and the security
  tests that prove them would change.
- **The value crosses the browser and the api.** Today neither ever holds a
  secret. A script injected into the app, a browser extension or a request log
  could capture the token as it is typed.
- **A stolen admin session becomes a way to redirect data.** The attacker
  cannot read a stored token, but can replace it. An email key of their own
  sends every alert email through their provider account, where they read it.
  A Slack token of their own workspace receives direct messages there. Today
  that needs access to the server.
- **The database and its backups hold a credential that can be decrypted.**
  The safer form encrypts to a public key whose private half only the
  notification lane holds, so the api can write a credential and never read
  one. That costs one more key pair to create, back up and rotate.
- **Two sources of one secret** need an order of precedence, and the Secrets
  screen and `mb secrets status` must report both.

If it is ever built it is a step of its own, in the public-key form, with its
own design and security review. Step 2 of the setup is the only screen it
changes. Installing through Slack's "Add to Slack" button is not offered: it
needs a client secret and a public redirect path.

## Tables

The api owns every table and migration. Neither sending lane has a right on
any of them. Each writes through security-definer functions granted to its own
database role alone, as deliveries are taken and finished today. Each
constraint below is in the database (rule 3).

- **`slack_workspace`**: at most one row. Team id and name, bot user id and
  name, `scopes text[]`, `member_count`, `state` in `connected`,
  `token_missing`, `token_refused`, `unreachable`, and `checked_at`.
- **`slack_member`**: `member_id` primary key, matching `^[UW][A-Z0-9]{2,20}$`.
  Handle and display name of at most 80 characters, `is_bot`, `is_guest`,
  `deleted`, `seen_at`. No email column.
- **`slack_identity`**: `user_id` primary key, references the person.
  `member_id` references `slack_member` and is unique. `source` in `email`,
  `hand`. `set_by` is required for `hand` and null for `email`.
  `confirmed_at` is set only by the person, and a `hand` row without it
  addresses nothing. The matching function never changes a `hand` row.
- **`slack_channel`**: `channel_id` primary key, matching
  `^[CG][A-Z0-9]{2,20}$`. Name, `is_private`, `is_shared`, `is_member`,
  `is_archived`, `member_count`, `members_complete`, `seen_at`.
- **`slack_channel_member`**: `(channel_id, member_id)`, with no foreign key
  on the member, so an id the directory does not know still counts.
  `inspected_until` is set for a channel that is not linked, and such rows are
  deleted after it.
- **`team_group`**: id, `role`, `name` of 1 to 60 characters, unique per role
  without regard to case, `revision`. At most 20 groups a team.
  **`team_group_member`**: `(group_id, user_id)`, at most 50 a group. The
  write function refuses a person who does not hold the role.
- **`team_destination`**: id, `role`, `kind` in `slack_channel`, `mailbox`,
  `webhook`. Exactly one of `slack_channel_id`, `address`, `connection` is
  set, the one its kind names. Each is unique across all teams, so a
  destination has one team. `state` in `receiving`, `broken`, with a
  `state_reason` from a fixed list that is null when receiving.
  `outside_count`, `outside_acknowledged`, `linked_by`, `linked_at`,
  `revision`. A check keeps a destination with more outside than acknowledged
  from being `receiving`.
- **`team_alert_rule`** gains `group_id`, null for the whole team. A group an
  alert uses cannot be deleted.
- **`team_alert_destination`**: `(rule_id, destination_id)`. A composite
  foreign key holds the rule and the destination to the same role. `options`
  is null unless the destination is a webhook, and then has exactly `per`,
  `parts` and `fields` in the shapes of D10.
- **`alert_message`**: one row per rule, period and target. A target is a
  person and channel, or a destination, never both. It keeps the provider's
  reference (the Slack channel and timestamp, or the email id), the
  `sequence`, and `withdrawn_at`.
- **`destination_delivery`**: one row per event sent to a shared destination.
  The body of at most 32,768 bytes and its SHA-256, `fields_read text[]`,
  `unmasked_tags text[]`, `status` in `pending`, `sending`, `done`, `failed`,
  `cancelled`, `attempts` of at most 3, the last status code, duration and
  answer of at most 256 characters, and a `reason` from the fixed list
  `notification_delivery` uses, extended. Rows older than 30 days are deleted.
  **`destination_delivery_attempt`** keeps each try: when, status code,
  duration, reason.
- **`delivery_request`**: id, `kind` from a fixed list, and its target as
  foreign keys: `destination_id`, `user_id`, `delivery_id` or `channel_id`,
  exactly the one its kind names. `requested_by`, `status` in `pending`,
  `running`, `done`, `failed`, a `reason`, a `result` of at most 4 KiB. One
  open row per kind and target, and at most 10 test rows per person in 10
  minutes.
- **`audit_event`** takes `destination` as a `principal_kind`.

## Routes

All under `/api/v1`. Each checks its own credential (rule 2): a person's
session or device token. A service account and an OAuth app are refused on
every one of them, and so is an impersonated session on every write. Each is
decided by Cerbos before it reads or writes.

| Route | Does | Cerbos |
|---|---|---|
| `GET /admin/delivery` | the overview and what needs attention | `delivery`, `read` |
| `GET /admin/delivery/slack` | connection, abilities, this week | `delivery`, `read` |
| `GET /admin/delivery/slack/people` | each person's Slack account and state | `delivery`, `read` |
| `PUT /admin/delivery/slack/people/{user_id}` | set or clear an account by hand | `delivery`, `manage_identity` |
| `GET /admin/delivery/slack/channels` | channels and the team each is linked to | `delivery`, `read` |
| `GET /admin/delivery/email` | sender, domain state, refusals | `delivery`, `read` |
| `GET /admin/delivery/webhooks` | declared webhooks and their teams | `delivery`, `read` |
| `GET /admin/delivery/webhooks/{name}/deliveries` | the log, one delivery with its body | `delivery`, `read_deliveries` |
| `POST /admin/delivery/requests` | ask the lane: check, refresh, inspect, test, replay | `delivery`, `request` |
| `GET /admin/delivery/requests/{id}` | the request's state and result | `delivery`, `read` |
| `GET /teams/{role}/destinations` | groups and destinations, with counts | `team_destination`, `view` |
| `POST /teams/{role}/destinations` | link a destination; fresh sign-in | `team_destination`, `link` |
| `PUT /teams/{role}/destinations/{id}/acknowledge` | confirm the readers again; fresh sign-in | `team_destination`, `link` |
| `DELETE /teams/{role}/destinations/{id}` | unlink it | `team_destination`, `link` |
| `POST /teams/{role}/destinations/{id}/test` | a test message to it | `team_destination`, `test` |
| `POST`, `PUT`, `DELETE /teams/{role}/groups[/{id}]` | keep the team's groups | `team_group`, `create`, `update`, `delete` |
| `GET /me/delivery` | where I am reached and my Slack account | own sign-in |
| `POST /me/delivery/test` | a test to my own email or Slack | own sign-in |
| `PUT /me/delivery/slack` | say yes or no to an account set for me | own sign-in |

- Every `delivery` action is for admins. No other role holds one.
- `view` is for the team's members. Names of readers outside the team are in
  the answer only for an admin.
- `link` is for admins. `test` is for admins and the team's alert editors.
- Group writes are for the team's alert editors and admins.
- A stored body is in the answer only under the rule of D10.
- The team alert routes that exist take `group_id` and `destinations`. The
  preview route takes `render`: `inbox`, `email`, `slack` or a destination's
  id. For a destination that would receive nothing it answers that, with the
  reason, and no message.

MCP gains no tool.

## Commands

Every screen action has a command. Each takes `--json`. Each write takes
`--dry-run`, which shows the change and sends nothing.

```bash
mb delivery status                       # the overview and what needs attention
mb delivery slack status                 # connection, abilities, failures by reason
mb delivery slack manifest               # the Slack app manifest
mb delivery slack people [--not-found]
mb delivery slack identity set ADDRESS MEMBER_ID
mb delivery slack identity clear ADDRESS
mb delivery slack channels
mb delivery slack refresh                # members and channels, through the lane
mb delivery email status
mb delivery webhooks list
mb delivery webhooks deliveries NAME [--failed]
mb delivery webhooks replay DELIVERY_ID
mb delivery test --me --channel slack|email
mb delivery test --destination ID
mb curation destinations list ROLE
mb curation destinations link ROLE --slack-channel NAME --acknowledge-outside N
mb curation destinations link ROLE --mailbox ADDRESS
mb curation destinations link ROLE --webhook NAME
mb curation destinations acknowledge ROLE ID --outside N --expect-revision N
mb curation destinations unlink ROLE ID --expect-revision N
mb curation groups list ROLE
mb curation groups set ROLE NAME --people ADDRESS... [--expect-revision N]
mb curation groups remove ROLE NAME --expect-revision N
mb alerts set --team ROLE [--group NAME] [--also DESTINATION_ID]...
              [--webhook-per period|value] [--webhook-field KEY=VALUE]...
mb notifications where                   # where I am reached
mb notifications slack confirm|reject    # an account an admin set for me
```

A command that waits on the lane prints the request id first and takes
`--wait SECONDS`.

Refusals carry `code`, `field`, `value`, `rule` and `suggestion`:

| Code | When | Suggestion |
|---|---|---|
| `delivery.slack_not_connected` | no workspace is connected | the setup guide |
| `delivery.missing_scope` | the token lacks a scope; `value` names it | add it in Slack and reinstall the app |
| `delivery.channel_not_visible` | the bot is not in the channel | add the app to the channel in Slack, then refresh |
| `delivery.channel_taken` | the channel is linked to another team; `value` names it | unlink it there first |
| `delivery.readers_unknown` | the channel's members could not be read to the end | refresh, then link again |
| `delivery.outside_not_acknowledged` | readers outside the team; `value` is the count | repeat with `--acknowledge-outside` and that count |
| `delivery.destination_receives_nothing` | the role is refused or masked on a field, or the dataset has a row rule; `field` names it | send to the people instead |
| `delivery.mailbox_domain_not_allowed` | the domain is not listed in `stack.yml` | the allowed domains |
| `delivery.mailbox_domain_public` | `mb check`: a public mail provider is listed | remove it |
| `delivery.webhook_not_declared` | no connection of that name takes alerts | the declared names |
| `delivery.webhook_fields_invalid` | a field's key or value breaks its shape | the shape |
| `delivery.identity_not_in_directory` | no such Slack member | `mb delivery slack refresh` |
| `delivery.identity_taken` | that Slack account belongs to another person | clear it there first |
| `delivery.request_pending` | the same request is still open; `value` is its id | wait for it |
| `delivery.too_many_tests` | more than 10 tests in 10 minutes | when the next one is allowed |
| `delivery.replay_expired` | the delivery is older than 7 days | none |
| `delivery.no_longer_allowed` | the delivery decision now refuses; `field` names what | none |
| `groups.member_not_in_team` | a person does not hold the role | the address |
| `groups.name_taken` | the team has a group of that name | another name |
| `groups.in_use` | an alert sends to the group; `value` names it | change the alert first |

## Threat model changes

Each of these goes into `docs/security/threat_model.md` with the pull request
that moves the boundary.

- **A new data exit: shared destinations.** What a team's role may see with
  nothing hidden leaves the stack to readers the stack cannot name. The
  controls: the role-only principal that never unmasks and is refused under
  any row rule, all or nothing with no notice without numbers, the one-team
  link with a fresh sign-in, readers counted in full and confirmed, a
  destination that breaks when its readers grow, mailbox domains and webhook
  origins in git. The accepted rest: between two refreshes, a person who
  joins a channel reads it before the destination breaks.
- **A new principal kind** that only reads, with policy tests that prove it.
- **The notification lane's outbound set grows** by six fixed operations, one
  of them its first `GET`. None takes a host, a path or a method from the
  database or from a caller.
- **The action lane sends alert webhooks**, with one connection's secrets per
  child and a single-use grant per try. The two lanes cannot call each other's
  functions.
- **Tries and Send again** repeat the whole delivery decision, so a stored
  body never outlives the right to send it.
- **Updates and replies** are new evaluations. A message is withdrawn when its
  target loses access.
- **Slack's answers are untrusted input.** Member and channel names are stored
  with length and pattern limits and are shown as text.
- **Data inside a Slack message is inert**, proved by a security test.
- **An admin sets a Slack account by hand.** Without the person's own yes, an
  admin could read another person's direct messages. The person's
  confirmation, the notice to them and the member id in the picker are the
  controls. A stolen admin session alone cannot complete it.
- **The directory can be forged by whoever holds the lane's database role.**
  That role already holds the token that sends the messages, so a forged row
  gains it nothing. The api treats the directory as addressing data, never as
  proof of who a person is.
- **A stolen admin session** can link a channel to a team only with a fresh
  sign-in. The count, the audit row and the notice to the team's alert editors
  make it visible. It cannot change a webhook's address or a mailbox's domain,
  which stay in git.
- **Webhook bodies are stored for 30 days** and shown only to an admin whose
  own rights cover them. They stay out of the public demo.
- **Requests to the lane** name rows, never addresses, and are rate-limited in
  the database, so the test button is not a way to reach an address or flood a
  channel.

## What an existing project must do

Nothing. A project that changes no file behaves as before: the inbox, email
and Slack direct messages, with today's lookup by email.

- New tables arrive with migrations that apply themselves.
- One message per alert and period changes how a breakdown alert looks in
  email and Slack. It changes no setting and no access.
- The Slack directory starts when the token holds `users:read`. Until then the
  People tab names what to add.
- Each kind of shared destination is off until the project turns it on in
  `stack.yml`: `notifications.slack_team_channels: true`,
  `notifications.shared_email_domains: [example.com]`, and `alerts:` on a
  connection.
- The new Cerbos policies ship with the core's project files. A project that
  turns a shared kind on runs `mb access policies sync`. `mb check` asks for
  them only then (`delivery.policies_outdated`).

So this is a minor version with no `mb upgrade` migration (rule 16).

## Order

Each step is one reviewed pull request. Each visual step comes with pictures
at 1920, 1280, 768 and 375, light and dark, and one through a running stack.
Each step writes the guide and the project `AGENTS.md` text for what it
builds.

1. One message per alert and period for the inbox, email and Slack direct
   messages, with thread replies and the in-place update, each a new
   evaluation. Security review and threat model: a new outbound operation.
   It lands as three pull requests: the inbox entry, then one message with
   thread replies, then the in-place update with the new operation. Daily
   digests and question events stay on the older queue, and the pull request
   that moves them removes it.
2. Requests to the lane, and "where it reaches you" with a test to myself.
   Security review: lane isolation and a new database role function.
3. The Slack connection and directory: the Delivery overview, the Slack page,
   People, and the account set by hand with the person's confirmation.
   Security review and threat model: four new outbound operations.
4. Groups: table, routes, `mb curation groups`, and the group as a "Send to"
   choice. Security review: it changes who an alert is sent to.
5. Slack channels as shared destinations: the destination principal, the link
   dialog with readers counted in full, "also send to" in the builder, broken
   states. Security review and threat model: a new data exit and a new
   principal kind.
6. Webhooks: `alerts:` on a connection, the body, the options, the action
   lane's delivery child, the delivery log, tries as a named exception and
   Send again. Security review and threat model.
7. Shared mailboxes and the Email page. Security review.
8. Optional: bounces and complaints after a send. Security review: one more
   outbound operation and a key that may read.

## Decisions taken

- Credentials arrive as environment variables only (D13).
- A shared destination is evaluated as the team's role alone, never unmasks,
  and gets the whole alert or nothing (D1).
- Groups in place of email groups (D2).
- A Slack account set by hand needs the person's own yes (D4).
- A destination breaks when its readers grow (D7).
- Three tries for alert webhooks, as a named exception, with the whole
  decision repeated on each (D10).
- Mailbox domains are listed in git, and never a public mail provider (D9).

## Stops being right when

- A deployment needs more than one Slack workspace. The directory and the
  connection are then per workspace.
- A hosted offering runs the stack for people with no server of their own.
  Typed credentials, in the public-key form, are then the only setup.
- A receiver needs a body shape the fixed options cannot give. That is a
  preset the core ships and a connection names, never a template a person
  types.
- A team wants a channel to carry a metric its role sees masked or under a
  row rule. That needs the stack to know the channel's readers and to prove
  each one's rights at every send, which Slack's membership does not allow.
- A receiving system needs tagged values in clear. That is `unmask` on the
  connection in git (D1), designed and reviewed on its own.
- Project alerts in git need to name a channel. This has happened: see
  "A project alert names a channel" below.

### A project alert names a channel

Added on 18 December 2026, ahead of the linked destinations of D7. A project
alert may name `channel:<name>` in `notify`. `stack.yml` lists the allowed
channels as `notifications.slack_channels: {<name>: <Slack channel id>}`. Both
change in a pull request, so there is no link, no screen and no table for them.
Their readers are not counted: the channel gets only what the role `viewer` may
see, otherwise nothing at all, and the reviewer answers for guests. The rule is
in [the decision](../decisions/notification_delivery.md). A team's linked
channel (D7) stays as designed, with its own switch, `slack_team_channels`.
