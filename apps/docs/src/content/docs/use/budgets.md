---
title: Set a target
description: For a target owner, setting a metric's target by day, month, quarter or year.
screens: []
order: 8
section: plan
---

## A target owner sets it on the metric's page

A metric that takes a target has a Targets tab on its page. Its target owners and the admins can set it. Everyone else reads it.

## Pick the year, the grain and the split

- **Year** starts on the current year.
- **Grain** sets the target by day, month, quarter or year, as the metric allows.
- **By** sets one total, or a target for each value of a dimension, such as each market.

Each period shows the Target, the Actual so far and the Variance between them. "Not yet" marks a period with no numbers so far, as one that has not started. A year or month that is all ahead shows the targets alone.

A period that is over has a Variance only when its data is all in. "Through 28 Dec" in its place means a source last loaded, or was last checked, on that day, so the Actual may be a part. It goes away when the source has loaded past the period, or was checked after it and had no new rows, or when the metric has actuals from after it, up to today. In a split, each value needs its own: one market's January does not clear another's December. "Load time unknown" means a source has no load on record. A source that is a frozen copy never holds a Variance back. The tab checks the sources whose load dates it can show you, so a source you may not see is not checked.

## Set a campaign by day

Choose Day and the month. If the month has one target, "Set Jun 2027 by day" shares it over the days. Change the campaign's days, or fill a run of days with one value. The sum shows beside the target it replaces.

A month has one target or a target for every day, never both. Every day needs a number; type 0 for a day with no expected sales. "Use one target" on the month view puts the days back together.

## A rate takes a level

A rate, an average or a price is not added up. Its target for June holds on every day of June. Type a percentage as you read it: 62 is 62%. Its variance is in points.

## Review your changes before you save

Type the numbers with digits and a point, such as 120000.25. What the days add up to stays in view at the bottom while you type. "Review changes" checks them and counts what changes. "Save" writes them.

> **A closed period cannot change.** A period that starts before the current month is closed. If the page says only target owners and admins can set it, you need that role. Ask an admin.

## The target becomes the plan

Where the metric has a plan, the target is in [Goals](/docs/use/goals/), in data apps and for your agent about two minutes after saving. If a run is going when you save, the target follows when that run ends. After a run that failed, only loaded data or was rolled back, the target waits for the next good run, and the page says so when you save. A stack on a warehouse other than DuckDB shows it after the next run.
