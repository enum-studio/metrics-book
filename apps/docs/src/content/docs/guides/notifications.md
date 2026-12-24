---
title: Alerts and notifications
description: Watch a metric, publish a shared alert, and choose when and where notifications arrive.
---

Use a personal alert to watch a metric for yourself. To alert a team or the metric's business owner, add a shared rule to the project repository. Both evaluate the last complete day, week or month, after each data refresh. A personal or team alert is also evaluated as soon as it is saved. Right after an update of Metrics Book, that waits for the first data refresh of the new version. Weeks follow the project's week start.

## Watch a metric yourself

Sign in and choose **Set up an alert** on a metric, Page or report. From a Page or report, choose which metric to watch. You can also start from **Settings > Alert rules**. Select **Personal alert**, choose a threshold or percentage change, and create the alert. It is active for your account as soon as you save it. Return to **Settings > Alert rules** to see or remove it.

In a project with the ecommerce template, try the CLI with the qualified sales metric. The dry run shows the request locally. Remove `--dry-run` and run it with your own CLI sign-in to create the alert. The CLI uses `week`, `warning` and `prior_period` by default in this example.

```bash
mb alerts create ecommerce_sales.total_net_sales_excl_vat \
  --label "Weekly net sales drop" --change=-10% --dry-run --json
```

Use `mb alerts list --json` to find an alert's ID and `mb alerts remove ALERT_ID --json` to stop it. Use **Inbox** or `mb inbox --unread --json` to read new alerts. An MCP client needs your optional `alerts:write` consent to create or remove one. [API and MCP reference](/docs/reference/api-and-mcp/)

## Publish a shared rule

Open **Settings > Alert rules**, choose **Shared rule** and set the metric, trigger, period, severity and recipients. Choose **Download YAML** and save it to `alerts/<rule_name>.yml` in your project. You can also write the file directly or draft it with the `draft_alert_rule` MCP tool.

The ecommerce template ships `alerts/net_sales_down.yml`. It checks for a drop of at least 10% from the previous complete week and routes it to the person assigned as the sales metric's business owner.

```yaml
metric: total_net_sales_excl_vat
when: { change: "-10%", against: prior_period }
grain: week
severity: warning
notify: [owner]
```

Keep the template marker when working with the shipped file. For a new rule, use a lowercase name with underscores and a qualified `dataset.metric` key. Run `mb check` from the project root and deploy the reviewed Git change to activate it. For the example's recipient, assign an active person to `ecommerce_sales.total_net_sales_excl_vat`. [Metric ownership and catalog](/docs/guides/catalog/)

| To change | Set |
| --- | --- |
| Trigger on a raw metric value | Use `when: { above: 1200 }` or `when: { below: 1200 }`. The threshold itself is excluded. |
| Trigger inside a range | Add `at_most` to `above`, or `at_least` to `below`: `when: { above: 50, at_most: 100 }`. The near value is excluded and the far value is included, so a warning `{ above: 50, at_most: 100 }` and a critical `{ above: 100 }` meet at 100 with no gap and no overlap. Two severities of one metric are two rules, never a second metric that goes empty above a bound. `at_most` must be greater than `above`, `at_least` less than `below`, and each needs its near value. A value that moves past the far bound, from 80 to 120, is no longer in the warning rule's range and raises nothing there; the critical rule picks it up, and a warning already sent stays as it was. Personal and team alerts take `--at-most` and `--at-least` with `mb alerts create` and `mb alerts set`. A condition given to `mb alerts set` replaces the whole old one, so repeat `--at-most` or `--at-least` to keep a range. |
| Compare periods | Use a signed percentage with `against: prior_period` or `against: prior_year`. Use `+` for an increase, `-` for a drop or `±` for either direction. |
| Alert outside an expected range | Use `when: { outside: expected }`. Set `expected.min` and `expected.max` for that qualified metric under `metrics` in `semantic/metric_values.yml`. Quote both decimals in the metric's raw units. The endpoints are included in the range. |
| Check each group | Use dimensions from the same dataset, for example `by: [fct_orders_base__orders.channel]` for the net sales rule. Omit `by` to check the total. Add `skip_empty: true` to leave out a group whose `by` values are all empty, so a rating with no partner raises no alert that names nobody. It leaves nothing out when a `by` field is masked for the reader, because a masked value reads as empty. It defaults to false and needs `by`; personal and team alerts have no `by`. |
| Change the period or severity | Use `grain: day`, `week` or `month` and `severity: info`, `warning` or `critical`. Both fields are required in YAML. |
| Limit its messages | Add `max_messages: { count: 3, per: week }`, with a count from 1 to 100 and `per: day`, `week` or `month`. Leave it out for no limit. [Limit an alert's messages](#limit-an-alerts-messages) |
| Route to people | Add `owner`, `followers`, project role names or `person:<id>` to `notify`. Use `mb alerts recipients --json` to look up active people and roles. The web draft form offers the business owner, yourself and named people. |
| Name a Slack channel | Add `channel:<name>` to `notify`, with the channel listed in `stack.yml`. The channel gets one message per period. [Send an alert to a Slack channel](#send-an-alert-to-a-slack-channel) |

Each check runs with the recipient's dataset permissions. Reassigning the business owner changes who receives future owner-routed alerts. A withheld notice leaves out the metric value, change and group values.

After deploying to a test instance, sign in as an administrator and preview the rule with the CLI. It evaluates the deployed definition for its recipients and writes audit rows only. Add `--as EMAIL` to see one recipient's preview. Check the reported failures as well as the triggered results.

```bash
mb alerts test net_sales_down --dry-run --json
```

To surface notices in a Page, add an `alerts` block and list the rule name under `rules`. The ecommerce Management overview uses this pattern for `net_sales_down` in **Needs attention**. Each signed-in reader sees their own available notices. [Build Pages and reports](/docs/guides/pages/)

A shared rule can also declare `follow_up: { records: sales_follow_up, assign: owner }` once your project defines that record type. The type must attach to the metric and have a choice field named `status` with `open` and `done` options. Grant the core `alerts` principal write access to that type. An action with `target.explanation` can save a dated explanation and close the follow-up in one write.

## Send an alert to a Slack channel

A project alert can post to Slack channels, private ones too. [Slack must be enabled on the deployment](#enable-email-or-slack-on-a-deployment) first.

1. Check that the Slack app has `channels:read` and `groups:read`. An app set up for direct messages only lacks them. [Add a permission later](#add-a-permission-later)
2. Add the app to the channel. In Slack, open the channel's details and choose **Integrations** > **Add an app**.
3. List the channel in `stack.yml` under a name of your own, with its Slack channel ID. The ID is at the bottom of the channel's details and starts with `C` or `G`. It stays the same when the channel is renamed.

```yaml
notifications:
  slack: true
  slack_channels:
    leadership: C0123ABCD
```

4. Add `channel:leadership` to the `notify` list of an alert in `alerts/`. Only project alerts can name a channel, so the choice is reviewed in a pull request like any other change.

The channel gets one message per alert and period, with the groups over the limit and their numbers. A group that passes the limit later in the same period arrives as a reply in that message's thread. Text from your data cannot mention anyone. The link opens the alert in Metrics Book, where each reader signs in and sees what they have access to. Quiet hours and the daily digest are settings of a person and do not apply to a channel.

A channel gets only what the role `viewer` sees, and otherwise nothing at all. Anyone in the Slack channel can read it, with or without a Metrics Book account. That includes guests of your Slack workspace, who can come from outside your company. A channel shared with another organisation through Slack Connect gets nothing.

Posted numbers stay in Slack. They stay when access to the metric closes later, and people who join the channel afterwards can read them. Whoever reviews the alert decides whether that is fine, so `/alerts/` needs an owner in the CODEOWNERS file GitHub reads. New projects have one, and `mb check` warns when an alert names a channel and the folder has none.

`mb check` refuses an alert that names a channel when:

- the metric is in a restricted domain, or the project's policies keep it from `viewer`;
- the dataset has row rules, so each person sees their own rows;
- a policy tag hides the number or its `by` dimension from some readers. A total or count that the tag shows to everyone is allowed;
- the channel is not listed in `stack.yml`.

If a policy of your own keeps some people out by an attribute, such as external consultants, it does not match a channel, which has no attributes. Add a rule that denies `principal_kind` `channel` for that data.

The same is decided again when the alert is checked and when the message is sent, so a policy changed later holds at once. The dry run lists each channel under `channels` with `would_send`, or the reason it gets nothing in `refused`.

### When a channel gets nothing

The alert itself says it, in **Settings > Alert rules**: "not delivered", "not confirmed" or "held back by the message limit" per channel, with the day and the reason in words. Everyone who may read the alert sees that, never a number they may not see. `mb alerts list --json` gives the same under `slack_channels`.

Project admins also get a notice in their Metrics Book inbox when a message to a channel was refused or failed. It opens the alert. It names the alert, the channel and the reason, with what to do, and never a number. The same reason is told at most once a calendar week. These are the usual ones:

| What happened | What to do |
|---|---|
| The app is not in the channel | In Slack, write `/invite @Metrics Book` in the channel, with the name your app has. |
| Slack finds no such channel | A private channel is hidden until the app is added to it. Otherwise correct the ID in `stack.yml`. |
| The channel is archived | Unarchive it, or list another channel. |
| The channel is shared with another organisation | Use a channel that only your own organisation can join. Metrics Book sends no numbers to a shared one. |
| The app lacks a permission | Add `chat:write`, `channels:read` and `groups:read`, and [install the app again](#add-a-permission-later). |
| Access changed, so the role `viewer` no longer sees the number | Notify people or roles instead. |
| The numbers could not be read | The alert is read again up to three times, after about 1, 5 and 15 minutes. The notice comes when that did not help, and the alert is checked again after the next data refresh. |
| The alert has more than 1,000 groups | Use a breakdown with fewer groups, or watch the total. |

A message that surely never left is sent again up to three times, after about 1, 5 and 15 minutes: Slack was too busy, could not be reached or did not say whether the channel can take it, or Metrics Book restarted. Any other message that Slack refused goes out at the next check, if that one looks at the same period. When Slack did not confirm a message, nobody knows whether it arrived, so it is not sent again and the notice says so.

To send an alert's current values again on purpose, reset the alert under **Settings > Alert rules**, or with `mb alerts reset ID`. Inbox entries of the current period are removed, and messages not sent yet are dropped. Slack messages and emails already sent stay, and a new message is sent if the alert still fires for the latest period. Members who muted a team's alert keep their entries and are not told. An alert can be reset once in 10 minutes. This works for a personal alert and for a team's alert. A project alert changes in git.

## Limit an alert's messages

An alert can send at most a number of messages a day, week or month. Personal, team and project alerts all take the limit:

```bash
mb alerts create shop.sales --label "Sales drop" --change=-10% --max-messages 3/week
mb alerts set --id ID --max-messages 1/day
mb alerts set --team finance --id ID --expect-revision REVISION --max-messages none
```

The second line changes your own alert, the third a team's. In `alerts/<rule_name>.yml` it is `max_messages: { count: 3, per: week }`.

The limit counts for each person, emails and Slack messages separately, and for each Slack channel. A reply in a thread counts as a message. One that was surely refused does not. Days, weeks and months are calendar ones, in the timezone of the person's notification settings and in UTC for a Slack channel. A week starts on the project's `week_starts`.

The last message that the limit allows says so: "This is the last email from this alert this week. If it fires again, you will see it in Metrics Book." In a Slack channel it is posted to the whole channel, also when it is a reply in a thread.

After that the inbox shows each person what was held back, as unread and with "Slack: not sent" beside it. That holds for someone who turned the inbox off for the alert too. A channel has no inbox. There, the opened alert says that the limit held the message back, and the alert and its metric show the numbers.

If the alert still fires for the same day, week or month when the new window starts, the next check sends it. A daily alert has usually moved on to a newer day by then, so what was held back stays in Metrics Book only.

A daily digest covers all alerts in one message, so it comes whatever the limit and uses up none of it. A reset starts the count over.

A changed limit holds at once, also for a message that still waits, and what was sent before it counts. If the new limit is used up already, one more message goes out to say so. That holds too when you change the limit from a day to a week, or raise it and lower it again. The same happens when nothing confirmed that the last message arrived. If that one is not confirmed either, the project admins get a notice for a Slack channel. Changing only the limit of a personal alert starts no new check. Any other change on the screen replaces it with a new alert, and its count starts over.

## Choose channels and delivery times

**Settings > Notifications** controls your default channels and overrides for individual personal and shared rules. Inbox is the default. Email and Slack appear when the deployment enables them. Use your own browser or CLI sign-in to change your preferences.

Defaults use UTC with quiet hours and daily digest off. Quiet hours defer email and Slack until the window ends. Daily digest groups external delivery at the chosen local hour, which defaults to 08:00. Inbox notices appear as they happen.

Without the digest, you get one message per alert and period on each channel. An alert that checks each group lists the groups over the limit with their numbers, furthest past the limit first. It lists up to 20 and counts the rest. A group that passes the limit later in the same period arrives as a reply in the Slack thread. On email it is one more message with the same subject, at most one a day per alert. A percentage-change alert shows the change next to each number. The link opens the alert on that period, so the numbers read the same there. Each message is checked against your access when it is sent.

If your newest email or Slack message about an alert could not be sent, the alert usually says so in your inbox and beside its numbers, such as "Slack: not delivered", with the reason. "Not confirmed" means that the service gave no clear answer. The message may have arrived, so it is not sent again. You do not see this if you left the inbox out of the alert's channels, or if the message stopped because you or the project turned the channel off.

An app of your project can set work that waits for you, such as an order to approve. It stands under **Waiting for you** at the top of [Alerts](/docs/use/alerts/) until it is done, and the app's entry in the navigation shows how many wait. You get one message when it is new, on the email and Slack channels you have on, if you may still see it when the message is sent. Each kind of work is a rule named `work:<app>/<work>`, listed under **Work in your apps** in **Settings > Notifications** when email or Slack is on, and by `mb notifications settings`, so `--rule work:purchasing/order_to_approve=none` stops its messages. One app sends you at most 20 a day unless the operator sets another number.

Use the following preview after deploying the ecommerce rule. It reads your settings and shows the proposed change before saving. Remove `--dry-run` to apply it.

```bash
mb notifications settings --json
mb notifications set --rule net_sales_down=inbox --quiet 22:00-07:00 \
  --timezone Europe/Copenhagen --digest daily --digest-hour 8 --dry-run --json
```

Repeat `--channel` to set the default channels, or use `--channel none` to clear them. Use `--rule net_sales_down=none` to mute that rule or `--rule net_sales_down=default` to inherit defaults again. Set `--quiet off` or `--digest off` to reset those settings.

## Enable email or Slack on a deployment

Email and Slack are off in a new project. In `stack.yml`, enable the channels you intend to offer. Email uses Resend and requires a sender address authorized by that account. Slack needs an app of your own in your workspace. [Set up the Slack app](#set-up-the-slack-app)

```yaml
notifications:
  email: true
  email_from: alerts@example.com
  slack: true
```

Add the declarations for the enabled channels to `secrets.yml`. A person supplies the values through the selected secrets provider. Use `mb secrets list --json` to confirm the jobs scope. [Choose and configure a secrets provider](/docs/deploy/#project-step-4)

```yaml
- name: NOTIFY__EMAIL__API_KEY
  used_by: [jobs]
  description: Resend API key for alert notifications
  required: true
  rotate_days: 90
- name: NOTIFY__SLACK__TOKEN
  used_by: [jobs]
  description: Slack token for alert notifications
  required: true
  rotate_days: 90
```

Set `PUBLIC_BASE_URL` for jobs to the deployment's HTTPS origin so links in delivered messages resolve.

For Compose with env or sops secrets, the operator previews role setup using the command below. Remove `--dry-run` to prepare the isolated sender login. Recreate Postgres with the generated override and your usual deployment configuration, then run the returned `activation_command` as the operator before restarting jobs. For a manually provisioned instance, the sender needs the `sync_grant_consumer` login via jobs' `SYNC_GRANT_DATABASE_URL`. [Delivery role setup](https://github.com/enum-studio/metrics-book/blob/main/docs/build/reverse_etl_roles.md#connection-actions-and-notifications)

```bash
mb secrets provision --host-env /etc/metrics-book/shop.env \
  --compose-override /etc/metrics-book/shop.override.yml \
  --enable-delivery --dry-run --json
```

On your test deployment, verify the channels appear under **Settings > Notifications**. Select one for a test account and use a known triggering rule to check actual delivery after publishing data. The alert dry run checks evaluation and permissions. Actual delivery verifies the provider and the recipient's address.

Configure infrastructure alerts, such as disk and warehouse budget alerts, through the deployment's monitoring receiver. [Operating a deployment](/docs/guides/operating/#monitor-and-recover)

### Set up the Slack app

Metrics Book sends through a Slack app that you create in your own workspace. Direct messages need three bot token scopes, which is Slack's name for permissions. Two more are for channels only:

| Permission | What Metrics Book does with it | Needed for |
|---|---|---|
| [`chat:write`](https://docs.slack.dev/reference/scopes/chat.write/) | Sends the message | Direct messages and channels |
| [`users:read.email`](https://docs.slack.dev/reference/scopes/users.read.email/) | Finds a person's Slack account by their Metrics Book sign-in email | Direct messages |
| [`users:read`](https://docs.slack.dev/reference/scopes/users.read/) | Nothing by itself. Slack requires it together with `users:read.email` | Direct messages |
| [`channels:read`](https://docs.slack.dev/reference/scopes/channels.read/) | Checks a public channel before each message: the app is in it, it is open, and no other organisation shares it | Public channels |
| [`groups:read`](https://docs.slack.dev/reference/scopes/groups.read/) | Checks a private channel in the same way | Private channels |

Give the app no more than you use, and none beyond these. It reads no messages, so it needs no `history` permission. Leave out `chat:write.public`: it would let the app post in public channels that nobody added it to.

1. Open [your Slack apps](https://api.slack.com/apps), choose **Create New App** and **From a manifest**, and pick your workspace.
2. Paste this manifest and create the app. It has the three permissions for direct messages. If alerts will post in channels, add `"channels:read"` and `"groups:read"` to the `bot` list first, or [add them later](#add-a-permission-later).

```json
{
  "display_information": { "name": "Metrics Book" },
  "features": {
    "bot_user": { "display_name": "Metrics Book", "always_online": false }
  },
  "oauth_config": {
    "scopes": {
      "bot": [
        "chat:write",
        "users:read",
        "users:read.email"
      ]
    }
  },
  "settings": {
    "org_deploy_enabled": false,
    "socket_mode_enabled": false,
    "token_rotation_enabled": false
  }
}
```

3. Under **Install App**, install it in the workspace. Your workspace may ask an admin to approve it.
4. Copy the **Bot User OAuth Token** from the same page and store it as `NOTIFY__SLACK__TOKEN`. It is a secret: enter it yourself with `mb secrets set NOTIFY__SLACK__TOKEN`, never in a file, a chat or a message to an agent.

Keep token rotation off. Metrics Book does not renew a token that expires.

### Add a permission later

A new permission works only after the app is installed again.

1. Open the app in [your Slack apps](https://api.slack.com/apps) and add the permission under **OAuth & Permissions**, in **Bot Token Scopes**.
2. Choose **reinstall your app** in the bar that Slack shows, and approve it.
3. If the bot token has changed, store the new one as `NOTIFY__SLACK__TOKEN` and restart jobs.
