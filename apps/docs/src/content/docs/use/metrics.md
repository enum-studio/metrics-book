---
title: Look up a metric
description: The catalog, a metric's page, its values and where it comes from.
screens: ["/catalog", "/catalog/*"]
order: 5
section: read
jobs: [{ title: Find a metric, line: Look it up in the catalog and see what it measures., section: Every metric has one entry in the catalog }]
---

## Every metric has one entry in the catalog

The [Catalog](app:/catalog) lists the metrics by area. Open "View all" on an area to see each of its metrics, or use [Search](app:/search) when you know the name.

## A metric's page opens with its number

The page is headed by the metric's short name, where it has one, with its full name below. The Overview tab reads from top to bottom:

- **What it measures**, beside the number, its change and a chart against last year;
- **The question it answers** and **What it helps decide**;
- **How it adds up**, or **How it is counted**, with what is left out;
- **Watch out** beside **When it moves, look at**;
- **Looking for another number?**, with the metrics for nearby questions and each one's number.

How it adds up draws the metric as an equation of other metrics. The amounts appear only when they add up to the number above. Each number on the page is one you are allowed to read.

Below are closed rows: Split it by, Used on, Built from, Related metrics, Freshness and tests, Name, owner and code, and Changes. A part nobody has written is left off the page. The Quality tab says how many sections are written and names the rest.

## See its values over any period

The Values tab shows the numbers for a date range you pick. Group them by a period, break them down by a dimension, and compare them with another period. The Download CSV icon gives you the rows.

Weeks are compared with the same week 52 weeks earlier, so weekdays line up. Against the previous period, a week meets the week a whole number of weeks back, and a month the month a whole number of months back: in the 90 days to 31 December, October meets July. Over 12 months by week, last year and the previous period are the same line. The change beside the number compares the exact days, such as 1 August to 29 October with the same dates last year, so the weeks or months of the comparison line need not add up to it.

## See where it comes from

The Built from fold shows the chain from the dataset back to the source the data came from. "Open full lineage" draws all of it.

## See how fresh a number is

"Data freshness", under Freshness and tests, says how old the data is. On a data app, select the small clock to list each source:

- **Loaded** is when new rows last came.
- **No new rows since 16 Dec. Checked 26 Dec, 06:35** means the source was asked on 26 December and had nothing new, so it is up to date.
- **Behind** means nothing shows that the data is recent. For 36 hours no new rows came and the source did not say that it has none, or a load failed and neither has happened since. The newest numbers may be missing.

## Follow it, save it or ask about it

- **Follow** sends you its alerts. See [Get alerts](/docs/use/alerts/).
- **Save** keeps it in your [Saved](/docs/use/saved/) list.
- **Ask the owner** in its Questions section. See [Ask a question](/docs/use/questions/).

If a metric's page says "This metric does not exist, or you do not have access to it", read [Why a number is hidden](/docs/use/hidden-values/).
