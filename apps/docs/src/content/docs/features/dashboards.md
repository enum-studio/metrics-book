---
title: Pages
description: A page is a data app made of blocks, in one YAML file that names its metrics. Readers pick the period, filter, save and open other pages from it.
---

## Build a data app from a file

A page names its metrics and blocks, such as tiles, trends, tables and maps, and holds no SQL of its own. For a tool the built-in blocks do not cover, write a custom block in JavaScript. Your agent edits the page, `mb check` tests it, and it goes live when you merge. Every page exports by default, and a block can opt out.

## Let readers act on it

- A row or a button can save a note or a decision, through an [action you declare](/docs/guides/pages/#let-a-reader-act-on-a-row).
- A row, a point on a map or a custom block can open the page of one customer, product or order.
- Readers can set an alert, save a view with their filters, and add a block to their own space.

## Decide who sees it

- A page's `audience` decides who may open it, and it defaults to everyone.
- Dataset and row permissions still apply to every number on the page and to every export.
- Admins can pin pages to a team's home in the app.

## Learn more

- [Data apps on metricsbook.io](https://metricsbook.io/read/data-apps/)
- [Choose between a page and an HTML file](/docs/features/data-apps/): when to use a page, and when an HTML file
- [Build Pages and team navigation](/docs/guides/pages/)
