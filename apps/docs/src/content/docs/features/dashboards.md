---
title: Dashboards
description: A dashboard is a Page, a YAML file in your project that names its metrics and blocks. Readers pick the period and what to compare it with.
---

## Build a page from a file

A page names its metrics and blocks, such as tiles, trends and tables, and holds no SQL of its own. Your agent edits it, `mb check` tests it, and it goes live when you merge. Every page exports by default, and a block can opt out.

## Decide who sees it

- A page's `audience` decides who may open it, and it defaults to everyone.
- Dataset and row permissions still apply to every number on the page and to every export.
- Admins can pin pages to a team's home in the app.

## Learn more

- [Dashboards on metricsbook.io](https://metricsbook.io/read/dashboards/)
- [Build Pages and team navigation](/docs/guides/pages/)
