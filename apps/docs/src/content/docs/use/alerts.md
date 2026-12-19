---
title: Get alerts when a number moves
description: Follow a metric, read your alerts, and choose how and when they reach you.
screens: ["/inbox"]
order: 12
section: follow
jobs: [{ title: Set an alert, line: Follow a metric to hear when it moves., section: Follow a metric to hear when it moves }]
---

## Follow a metric to hear when it moves

Press Follow on a metric's page. Its alerts then reach you. Settings, under Following, lists everything you follow, each with Unfollow.

"Set up alert" on a metric or a data app asks when a number should tell you.

## Set up an alert

In Settings, under Alert rules, press New alert. Name it, choose the metric to watch, and narrow it to the values you care about with Filter. Check the total, or each value of a field such as each country. Then say when it should tell you: when it goes over or under a limit, or when it drops, rises or changes by a share of the period before.

While you type, the right side shows the latest number against your limit, how often the alert would have told you over the last six periods, and the message you would get. Every number is one you may see. A team's alert editors can make the alert for the whole team instead of only for themselves.

The alert is checked as soon as you save it, so you hear at once if the number is already past your limit. After that it is checked each time the data has been refreshed.

Each alert in the list shows its recent trend against the limit and its latest number, in red when it is over. Open one to see which values are over now, and change it with Edit alert.

An opened alert says when it was last checked, or that its last check failed. A failed check is tried again by itself after a few minutes. Press Reset to start it over: it is checked again now, and everyone who gets it is told again if the alert still fires for the latest period. Inbox entries of the current period are removed, and messages not sent yet are dropped. Slack messages and emails already sent stay, and a new message is sent. You can reset your own alerts, and a team's alert if you are one of its editors, once in 10 minutes.

## Read your alerts newest first

The bell in the left column opens [Alerts](app:/inbox): what fired for you, newest first. "Mark read" clears one, and "Mark all read" clears them all. An alert that fired for several values, such as one per country, shows as one entry for its period, with each value listed underneath and its own "Mark read". "Older alerts" loads more.

> **"Number not shown here"** means the alert is about a number you may not see. Open the metric to see it, or to ask for access.

## Choose how alerts reach you

In Settings, under Notifications, pick your default channels: the inbox, email or Slack. Each alert rule can use your defaults, or be muted.

The delivery schedule sends each alert as it fires, or one daily digest at the hour you choose. Quiet hours hold them back at night.

Without the digest, an alert that watches several values, such as each country, sends you one message for the period, not one for each value. When another value goes over later, Slack replies under the first message. Email sends at most one more that day, with the new values first. A message lists up to 20 values and counts the rest.

## Limit how often an alert writes to you

In the alert's form, switch on Limit messages and choose a number a day, week or month, such as 3 a week. It counts emails and Slack messages separately, and each person on their own. In a team's alert the limit is set by its editors.

The last message says that it is the last. Alerts shows what the limit held back as unread, with "Slack: not sent" or "Email: not sent" beside it, also when In app is off for the alert.

If the alert still applies to the same day, week or month when the new day, week or month starts, the next check sends it. A daily alert has usually moved on to a newer day by then, so what was held back stays in Alerts only. A daily digest comes whatever the limit.

You can change the limit at any time. It holds at once, and what was sent before counts. If the new limit is used up already, one more message comes to say so.

## Turn an alert off for yourself

Settings, under Alert rules, lists the alerts you made, your teams' alerts and your company's. A company alert reaches you only if it names you. Each has a switch. Turning it off stops that alert from reaching you, and nobody else.

Turn it on again later and it uses your default channels. If you had chosen others for that alert, choose them again under Notifications.
